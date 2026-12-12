import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile, readdir} from 'node:fs/promises';
import {test} from 'node:test';
import {setTimeout as pause} from 'node:timers/promises';
import pg from 'pg';
import {flaineCriteria, flaineTrip} from '../src/acceptance.js';
import {Core} from '../src/core.js';
import {pooledDatabase, type Database} from '../src/database.js';
import {runOneLiveJob} from '../src/live-search.js';

function deferred<T>() {
  let resolve!: (value:T)=>void;
  const promise = new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}

test('pooled PostgreSQL recovers expired runs while an account reorders both trips', {
  skip:!process.env.TEST_POSTGRES_URL, timeout:30_000,
}, async () => {
  const url = new URL(process.env.TEST_POSTGRES_URL!);
  assert.ok(['localhost','127.0.0.1','[::1]'].includes(url.hostname));
  assert.equal(url.search,'');
  const schema = 'test_'+randomUUID().replaceAll('-','');
  const admin = new pg.Pool({connectionString:url.href,max:1});
  let db: Database|undefined;
  try {
    await admin.query(`create schema ${schema}`);
    const database = db = pooledDatabase(new pg.Pool({connectionString:url.href,max:4,options:`-c search_path=${schema}`,statement_timeout:10_000}));
    const migrations = new URL('../migrations/',import.meta.url);
    for (const file of (await readdir(migrations)).filter(file => /^\d{3}_.*\.sql$/.test(file)&&!file.startsWith('002_')).sort()) {
      await database.execute(await readFile(new URL(file,migrations),'utf8'));
    }

    const owner = randomUUID(), core = new Core(database,false);
    const lowTrip = '00000000-0000-4000-8000-000000000001', highTrip = '00000000-0000-4000-8000-000000000002';
    // Invert decision and trip IDs so the old recovery sort deadlocks in this overlap.
    const lowDecision = '00000000-0000-4000-8000-000000000003', highDecision = '00000000-0000-4000-8000-000000000004';
    const running = randomUUID(), queued = randomUUID();
    await database.query(`insert into trips(id,owner_id,payload,created_at)
      values($1,$3,$4,now()-interval '1 second'),($2,$3,$4,now())`,[lowTrip,highTrip,owner,JSON.stringify(flaineTrip)]);
    await database.query("insert into decisions(id,trip_id,title) values($1,$2,'Fixture'),($3,$4,'Fixture')",[lowDecision,highTrip,highDecision,lowTrip]);
    await database.query('insert into criteria_versions(decision_id,version,payload) values($1,1,$3),($2,1,$3)',[lowDecision,highDecision,JSON.stringify(flaineCriteria)]);
    await database.query(`insert into search_runs(id,decision_id,criteria_version,provider,status,created_at,lease_until,reserved_requests)
      values($1,$2,1,'serpapi','running',now()-interval '2 hours',now()-interval '1 minute',3),
            ($3,$4,1,'serpapi','queued',now()-interval '2 hours',null,3)`,[running,lowDecision,queued,highDecision]);
    await database.query("insert into provider_attempts(run_id,attempt,stage,status) values($1,1,'outbound','reserved')",[running]);

    const recoveryLocked = deferred<number>();
    const resumeRecovery = deferred<void>();
    const moveStarted = deferred<number>();
    let firstTripLocked = false;
    const recoveryDb: Database = {...database,transaction:(fn,options)=>database.transaction(tx=>fn({...tx,async query(sql,params){
      const result = await tx.query(sql,params);
      if (!firstTripLocked&&sql==='select * from trips where id=$1 for update') {
        firstTripLocked = true;
        recoveryLocked.resolve((await tx.query('select pg_backend_pid() as pid')).rows[0]!.pid);
        await resumeRecovery.promise;
      }
      return result as any;
    }}),options)};
    const moveDb: Database = {...database,transaction:(fn,options)=>database.transaction(tx=>fn({...tx,async query(sql,params){
      if (sql.includes('for key share of t')) moveStarted.resolve((await tx.query('select pg_backend_pid() as pid')).rows[0]!.pid);
      return tx.query(sql,params);
    }}),options)};

    const unexpectedDispatch = () => {throw Error('Expired search recovery must never contact a provider or save offers');};
    const recovery = runOneLiveJob(recoveryDb,{search:unexpectedDispatch},unexpectedDispatch);
    let move: ReturnType<Core['callFromWeb']>|undefined;
    try {
      const recoveryPid = await Promise.race([recoveryLocked.promise,recovery.then(()=>assert.fail('Recovery completed before taking its first trip lock'))]);
      move = new Core(moveDb,false).callFromWeb('move_trip',{
        movedTripId:highTrip,anchorTripId:lowTrip,placement:'before',expectedOrderRevision:0,idempotencyKey:randomUUID(),
      },owner);
      const movePid = await Promise.race([moveStarted.promise,move.then(()=>assert.fail('Move completed before taking its trip locks'))]);
      const deadline = Date.now()+5_000;
      let waiting = false;
      while (Date.now()<deadline) {
        waiting = (await database.query('select $1::int = any(pg_blocking_pids($2)) as waiting',[recoveryPid,movePid])).rows[0]!.waiting;
        if (waiting) break;
        await pause(20);
      }
      assert.ok(waiting,'PostgreSQL must observe the move blocked by live recovery');
    } finally {
      resumeRecovery.resolve();
    }

    assert.deepEqual(await Promise.all([recovery,move]),[false,{orderRevision:1}]);
    const list = await core.callFromWeb('list_trips',{},owner);
    assert.deepEqual(list.trips.map((row:{id:string})=>row.id),[highTrip,lowTrip]);
    assert.deepEqual((await database.query('select status,error_code from search_runs order by decision_id')).rows,[
      {status:'outcome_unknown',error_code:'WORKER_INTERRUPTED'}, {status:'failed',error_code:'QUEUE_EXPIRED'},
    ]);
    assert.equal((await database.query('select status from provider_attempts where run_id=$1',[running])).rows[0]!.status,'outcome_unknown');
    assert.equal((await database.query("select count(*)::int n from mutation_requests where operation='move_trip'")).rows[0]!.n,1);
  } finally {
    await db?.close();
    await admin.query(`drop schema if exists ${schema} cascade`);
    await admin.end();
  }
});
