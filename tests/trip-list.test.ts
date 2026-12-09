import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {flaineTrip} from '../src/acceptance.js';
import {Core} from '../src/core.js';
import {embedded,migrate} from '../src/database.js';
import {DomainError} from '../src/domain.js';

const key=()=>({idempotencyKey:randomUUID()});
const rejectsWith=(code:string)=>(error:unknown)=>error instanceof DomainError&&error.code===code;

test('personal trip moves preserve authorized visibility, pagination, trip revisions and deletion',async()=>{
  const db=await embedded();
  try{
    await migrate(db);
    const core=new Core(db,false),owner=randomUUID(),viewer=randomUUID();
    const create=async(userId:string,name:string)=>(await core.callFromWeb('create_trip',{...flaineTrip,...key(),name},userId)).tripId as string;
    const a=await create(owner,'First'),b=await create(owner,'Second'),c=await create(owner,'Third');
    const own=await create(viewer,'Viewer’s own trip');
    for(const tripId of [a,c]){
      const invite=await core.callFromWeb('create_itinerary_invite',{...key(),tripId,label:'Friend',role:'viewer'},owner);
      await core.callFromWeb('accept_itinerary_invite',{...key(),token:invite.token,displayName:'Friend'},viewer);
    }
    const list=(userId:string,input={})=>core.callFromWeb('list_trips',input,userId);
    const ids=(result:Record<string,any>)=>result.trips.map((trip:{id:string})=>trip.id);
    const args={...key(),movedTripId:c,anchorTripId:a,placement:'before',expectedOrderRevision:0};
    const before=await list(owner);
    assert.equal(before.orderRevision,0);
    assert.deepEqual(ids(before),[a,b,c]);
    const saved=await core.callFromWeb('move_trip',args,viewer);
    assert.deepEqual(saved,{orderRevision:1});
    assert.deepEqual(ids(await list(viewer)),[c,a,own]);
    assert.deepEqual(await list(owner),before);
    assert.equal((await core.callFromWeb('move_trip',{...args,...key(),expectedOrderRevision:1},viewer)).orderRevision,1);

    const actor={userId:viewer,clientId:'read-only'};
    await db.query('insert into client_grants values($1,$2,$3,null)',[viewer,actor.clientId,['read']]);
    await assert.rejects(core.call('move_trip',args,actor),rejectsWith('FORBIDDEN_OR_NOT_FOUND'));
    await assert.rejects(core.callFromWeb('move_trip',{...args,...key(),placement:'after'},viewer),rejectsWith('REVISION_CONFLICT'));
    await assert.rejects(core.callFromWeb('move_trip',{...args,...key(),anchorTripId:b,expectedOrderRevision:1},viewer),rejectsWith('FORBIDDEN_OR_NOT_FOUND'));
    await assert.rejects(core.callFromWeb('move_trip',{...args,...key(),anchorTripId:c,expectedOrderRevision:1},viewer),rejectsWith('VALIDATION_ERROR'));
    assert.equal((await db.query("select count(*)::int n from mutation_requests where operation='move_trip'")).rows[0]!.n,2);
    assert.deepEqual(ids(await list(viewer,{limit:1,offset:1})),[a]);

    const plan=await core.callFromWeb('get_itinerary',{tripId:c},owner);
    await core.callFromWeb('archive_trip',{...key(),tripId:c,expectedRevision:plan.trip.lifecycle_revision},owner);
    assert.deepEqual(ids(await list(viewer)),[a,own]);
    assert.deepEqual(ids(await list(viewer,{status:'all'})),[c,a,own]);
    assert.deepEqual(ids(await list(viewer,{status:'archived'})),[c]);
    const newTrip=await create(viewer,'New trip');
    assert.deepEqual(ids(await list(viewer)),[a,own,newTrip]);

    const access=await core.callFromWeb('list_itinerary_access',{tripId:a},owner);
    await core.callFromWeb('revoke_itinerary_access',{...key(),tripId:a,inviteId:access.invites[0].id},owner);
    assert.deepEqual(ids(await list(viewer,{status:'all'})),[c,own,newTrip]);
    await assert.rejects(core.callFromWeb('move_trip',{...args,...key(),expectedOrderRevision:1},viewer),rejectsWith('FORBIDDEN_OR_NOT_FOUND'));
    const review=await core.callFromWeb('prepare_trip_action',{...key(),tripId:c,action:'delete'},owner);
    await core.callFromWeb('delete_trip',{...key(),tripId:c,expectedRevision:review.expectedRevision,
      confirmationToken:review.confirmationToken,confirmationName:review.trip.name,confirmed:true},owner);
    assert.equal((await db.query('select trip_id from trip_list_positions where trip_id=$1',[c])).rows.length,0);
    assert.deepEqual(ids(await list(viewer,{status:'all'})),[own,newTrip]);
  }finally{await db.close();}
});
