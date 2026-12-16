import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import pg from 'pg';
import {z} from 'zod';
import {calendarFile,type CalendarPlan} from '../src/calendar-export.js';
import {Core,type ToolName} from '../src/core.js';
import {embedded,migrate,pooledDatabase,type Database} from '../src/database.js';
import {DomainError} from '../src/domain.js';
import {equalShares,maxRepaymentMinor,parseExpenseAmount,suggestSettlements} from '../src/expense-split.js';
import {readItineraryViewLink} from '../src/itinerary-view-links.js';
import type {ExpenseLedger,RepaymentLedger} from '../src/trip-expenses.js';

const denied=(code:string)=>(error:unknown)=>error instanceof DomainError&&error.code===code;
const trip={name:'Fictional forest weekend',destination:'Fictional village',startDate:'2027-01-08',endDate:'2027-01-11',adults:10};
async function setup(db:Database,count:number){
  const core=new Core(db,false),owner=randomUUID();
  const write=(name:ToolName,args:Record<string,unknown>,user=owner)=>core.callFromWeb(name,{idempotencyKey:randomUUID(),...args},user);
  const {tripId}=await write('create_trip',trip),travelers:string[]=[];
  for(let i=0;i<count;i++){
    const result=await write('manage_trip_traveler',{tripId,expectedRevision:i+1,change:{action:'add',name:`Traveler ${i+1}`}});
    travelers.push(result.travelerId);
  }
  const read=(user=owner)=>core.callFromWeb('get_trip_expenses',{tripId,currencyAware:true},user) as Promise<ExpenseLedger>;
  return {core,owner,write,tripId,travelers,read};
}

test('expense input and equal shares use exact currency minor units',()=>{
  assert.equal(parseExpenseAmount('2000','GBP'),200000);
  assert.equal(parseExpenseAmount('2.1','EUR'),210);
  assert.equal(parseExpenseAmount('12,34','EUR'),1234);
  assert.equal(parseExpenseAmount('100000000','JPY'),100000000);
  assert.equal(parseExpenseAmount('0.001','KWD'),1);
  assert.equal(parseExpenseAmount('1.2','KWD'),1200);
  for(const amount of ['0','-1','1.001','1,001','1,200.34','1.200,34','1,200,00','£2','1e3','1000000.01']){
    assert.equal(parseExpenseAmount(amount,'GBP'),null);
  }
  assert.equal(parseExpenseAmount('10.0','JPY'),null);
  assert.equal(parseExpenseAmount('10,0','JPY'),null);
  assert.equal(parseExpenseAmount('100000001','JPY'),null);
  assert.equal(parseExpenseAmount('1.2345','KWD'),null);
  assert.equal(parseExpenseAmount('1500000.00','IDR'),null);
  assert.equal(parseExpenseAmount('1500000.00','IDR','.',maxRepaymentMinor),150_000_000);
  assert.equal(parseExpenseAmount('50000000000','JPY','.',maxRepaymentMinor),maxRepaymentMinor);
  assert.equal(parseExpenseAmount('50000000000.1','JPY','.',maxRepaymentMinor),null);
  assert.equal(parseExpenseAmount('50000000,000','KWD',',',maxRepaymentMinor),maxRepaymentMinor);
  assert.equal(parseExpenseAmount('50000000,001','KWD',',',maxRepaymentMinor),null);
  assert.deepEqual(equalShares(100,['c','b','a']),[{travelerId:'a',amountMinor:34},{travelerId:'b',amountMinor:33},{travelerId:'c',amountMinor:33}]);
  assert.deepEqual(equalShares(1,['b','a']).map(share=>share.amountMinor),[1,0]);
});

test('three-decimal expenses distinguish local decimals from grouping',()=>{
  assert.equal(parseExpenseAmount('1,000','KWD','.'),null);
  assert.equal(parseExpenseAmount('1.000','KWD',','),null);
  assert.equal(parseExpenseAmount('1.234','KWD','.'),1234);
  assert.equal(parseExpenseAmount('1,234','KWD',','),1234);
  assert.equal(parseExpenseAmount('0,001','KWD','.'),1);
  assert.equal(parseExpenseAmount('1234,567','KWD','.'),1234567);
  assert.equal(parseExpenseAmount('12,34','EUR','.'),1234);
});

test('settlement suggestions clear every outstanding balance with deterministic transfers',()=>{
  const balances=([['b',-60],['d',25],['a',-60],['c',95],['e',0]] as const).map(([travelerId,total])=>({
    travelerId,balanceMinor:total,paidMinor:Math.max(total,0),shareMinor:Math.max(-total,0),
  }));
  const expected=[
    {fromTravelerId:'a',toTravelerId:'c',amountMinor:60},
    {fromTravelerId:'b',toTravelerId:'c',amountMinor:35},
    {fromTravelerId:'b',toTravelerId:'d',amountMinor:25},
  ];
  assert.deepEqual(suggestSettlements(balances),expected);
  assert.deepEqual(suggestSettlements(balances.toReversed()),expected);
  assert.deepEqual(suggestSettlements(balances.filter(row=>row.balanceMinor===0)),[]);
});

test('expense ledger persists the actual payer, subset shares, corrections and privacy boundaries',async()=>{
  const db=await embedded();
  try{
    await migrate(db);
    const {core,owner,write,tripId,travelers,read}=await setup(db,10);
    const editor=randomUUID();
    const lodge={title:'Lodge',paidOn:'2027-01-08',payerId:travelers[0],amountMinor:200000,currency:'GBP',travelerIds:travelers};
    const activity={...lodge,title:'Activity',amountMinor:24000,payerId:travelers[9],travelerIds:travelers.slice(0,6)};
    const lodgeArgs={tripId,expectedRevision:0,expense:lodge,idempotencyKey:randomUUID()};
    const first=await write('save_trip_expense',lodgeArgs);
    assert.deepEqual(await write('save_trip_expense',lodgeArgs),first);
    await assert.rejects(write('save_trip_expense',{...lodgeArgs,expense:{...lodge,amountMinor:1}}),denied('IDEMPOTENCY_CONFLICT'));
    const second=await write('save_trip_expense',{tripId,expectedRevision:1,expense:activity});
    const plan=await read();
    assert.equal(plan.revision,2);
    assert.deepEqual(plan.expenses.find(entry=>entry.id===first.expenseId)!.shares.map(share=>share.amountMinor),Array(10).fill(20000));
    assert.deepEqual(plan.expenses.find(entry=>entry.id===second.expenseId)!.shares.map(share=>share.amountMinor),Array(6).fill(4000));
    const {currency,balances}=plan.currencySummaries[0]!;
    assert.equal(currency,'GBP');
    assert.equal(balances[6]!.balanceMinor,-20000);
    assert.equal(balances[9]!.balanceMinor,4000);
    assert.equal(balances.reduce((total,balance)=>total+balance.balanceMinor,0),0);
    const foreign=await setup(db,1);
    await assert.rejects(write('save_trip_expense',{tripId,expectedRevision:2,expense:{...activity,travelerIds:foreign.travelers}}),denied('VALIDATION_ERROR'));
    await assert.rejects(write('save_trip_expense',{tripId,expectedRevision:2,expense:{...activity,currency:'ZZZ'}}),z.ZodError);
    await assert.rejects(read(editor),denied('FORBIDDEN_OR_NOT_FOUND'));
    const invite=await write('create_itinerary_invite',{tripId,label:'Fixture editor',role:'editor'});
    await write('accept_itinerary_invite',{token:invite.token,displayName:'Fixture editor'},editor);
    assert.equal((await read(editor)).expenses.length,2);
    assert.deepEqual((await read(editor)).history,[]);
    await assert.rejects(write('void_trip_expense',{tripId,expectedRevision:2,expenseId:first.expenseId},editor),denied('FORBIDDEN_OR_NOT_FOUND'));
    await assert.rejects(core.call('get_trip_expenses',{tripId},{userId:owner,clientId:'fixture'}),denied('FORBIDDEN_OR_NOT_FOUND'));
    const link=await write('create_itinerary_view_link',{tripId,label:'Account-free fixture'});
    assert.ok(!JSON.stringify(await readItineraryViewLink(db,{token:link.token})).includes('Lodge'));

    await write('manage_trip_traveler',{tripId,expectedRevision:11,change:{action:'archive',id:travelers[9]}});
    assert.equal((await read(editor)).travelers[9]!.name,'');
    await write('save_trip_expense',{tripId,expectedRevision:2,expenseId:second.expenseId,expense:{...activity,amountMinor:24001}});
    await assert.rejects(write('void_trip_expense',{tripId,expectedRevision:2,expenseId:second.expenseId}),denied('REVISION_CONFLICT'));
    const corrected=await read();
    assert.equal(corrected.expenses.find(entry=>entry.id===second.expenseId)!.shares.reduce((sum,share)=>sum+share.amountMinor,0),24001);
    assert.deepEqual(corrected.history.filter(entry=>entry.id===second.expenseId).map(entry=>[entry.action,entry.amountMinor]),[['corrected',24001],['recorded',24000]]);
    await write('void_trip_expense',{tripId,expectedRevision:3,expenseId:second.expenseId});
    const final=await read();
    assert.equal(final.expenses.length,1);
    assert.equal(final.currencySummaries[0]!.balances[9]!.balanceMinor,-20000);
    assert.equal(final.history[0]!.action,'voided');
    assert.equal((await core.callFromWeb('get_itinerary',{tripId},owner)).revision,12);
    await write('revoke_itinerary_access',{tripId,inviteId:invite.inviteId});
    await assert.rejects(read(editor),denied('FORBIDDEN_OR_NOT_FOUND'));
    const review=await write('prepare_trip_action',{tripId,action:'delete'});
    await write('delete_trip',{tripId,expectedRevision:review.expectedRevision,confirmationToken:review.confirmationToken,confirmationName:trip.name,confirmed:true});
    assert.equal((await db.query('select revision from trip_expense_events where trip_id=$1',[tripId])).rows.length,0);
  }finally{await db.close();}
});

test('existing GBP journal survives migration and mixed-currency expenses reconcile independently',async()=>{
  const db=await embedded();
  try{
    await migrate(db);
    // Restore only the pre-018 constraint in this disposable database.
    await db.execute(`alter table trip_expense_events drop constraint trip_expense_events_currency_code,
      add constraint trip_expense_events_currency_check check (currency='GBP');
      delete from app_schema_migrations where version=18;`);
    const {core,owner,tripId,travelers,write,read}=await setup(db,2);
    const [alex,casey]=travelers;
    const expense={title:'Fictional lodge',paidOn:'2027-01-08',payerId:alex,currency:'GBP',amountMinor:2000,travelerIds:travelers};
    const gbpArgs={tripId,expectedRevision:0,expense,idempotencyKey:randomUUID()};
    const gbp=await write('save_trip_expense',gbpArgs);
    const before=await read();
    const legacyRead=()=>core.callFromWeb('get_trip_expenses',{tripId},owner);
    const legacy=await legacyRead();
    await migrate(db);
    assert.deepEqual(await read(),before);
    assert.deepEqual(await legacyRead(),legacy);
    assert.deepEqual(await write('save_trip_expense',gbpArgs),gbp);
    assert.equal((await read()).history.length,1);

    const eur={...expense,title:'Fictional dinner',payerId:casey,currency:'EUR'};
    const eurArgs={tripId,expectedRevision:1,expense:eur,idempotencyKey:randomUUID()};
    const saved=await write('save_trip_expense',eurArgs);
    assert.deepEqual(await write('save_trip_expense',eurArgs),saved);
    await assert.rejects(write('save_trip_expense',{...eurArgs,expense:{...eur,currency:'USD'}}),denied('IDEMPOTENCY_CONFLICT'));
    const mixed=await read();
    assert.equal(mixed.history.length,2);
    assert.deepEqual(mixed.currencySummaries.map(group=>[group.currency,group.suggestions]),[
      ['EUR',[{fromTravelerId:alex,toTravelerId:casey,amountMinor:1000}]],
      ['GBP',[{fromTravelerId:casey,toTravelerId:alex,amountMinor:1000}]],
    ]);
    for(const group of mixed.currencySummaries){
      const remaining=new Map(group.balances.map(row=>[row.travelerId,row.balanceMinor]));
      for(const {fromTravelerId,toTravelerId,amountMinor} of group.suggestions){
        remaining.set(fromTravelerId,remaining.get(fromTravelerId)!+amountMinor);
        remaining.set(toTravelerId,remaining.get(toTravelerId)!-amountMinor);
      }
      assert.deepEqual([...remaining.values()],[0,0]);
    }
    await assert.rejects(legacyRead(),denied('VALIDATION_ERROR'));
    const member=randomUUID();
    const invite=await write('create_itinerary_invite',{tripId,label:'Currency fixture',role:'viewer'});
    await write('accept_itinerary_invite',{token:invite.token,displayName:'Fixture viewer'},member);
    assert.deepEqual((await read(member)).currencySummaries,mixed.currencySummaries);
    assert.deepEqual((await read(member)).history,[]);
    await assert.rejects(write('save_trip_expense',{tripId,expectedRevision:2,expense:eur},member),denied('FORBIDDEN_OR_NOT_FOUND'));

    const expenseId=saved.expenseId;
    await write('save_trip_expense',{tripId,expenseId,expectedRevision:2,expense:{...eur,currency:'JPY',amountMinor:2001}});
    const corrected=await read();
    assert.deepEqual(corrected.currencySummaries.map(group=>group.currency),['GBP','JPY']);
    assert.deepEqual(corrected.expenses.find(row=>row.id===expenseId)!.shares.map(row=>row.amountMinor),[1001,1000]);
    assert.deepEqual(corrected.history.filter(row=>row.id===expenseId).map(row=>row.currency),['JPY','EUR']);
    await write('void_trip_expense',{tripId,expenseId,expectedRevision:3});
    const final=await read();
    assert.deepEqual(final.currencySummaries,before.currencySummaries);
    assert.equal(final.history[0]!.currency,'JPY');
    assert.equal((await core.callFromWeb('get_itinerary',{tripId},owner)).revision,3);
    await assert.rejects(legacyRead(),denied('VALIDATION_ERROR'));
  }finally{await db.close();}
});

test('migration 020 preserves existing expense rows, their balances and the next ledger revision',async()=>{
  const db=await embedded();
  try{
    await migrate(db);
    const {core,tripId,travelers,owner,write,read}=await setup(db,2);
    await db.execute(`alter table trip_expense_events drop column entry_type,drop column repayment_amount_minor,
      alter column amount_minor set not null;
      delete from app_schema_migrations where version=20`);
    const [payer,debtor]=travelers;
    const detail={title:'Fictional tickets',paidOn:'2027-01-08',payerId:payer,shares:equalShares(2000,travelers)};
    const expenseId=randomUUID();
    await db.query(`insert into trip_expense_events(trip_id,revision,expense_id,actor_id,action,currency,amount_minor,detail)
      values($1,1,$2,$3,'recorded','GBP',2000,$4)`,[tripId,expenseId,owner,JSON.stringify(detail)]);
    const before=(await db.query('select * from trip_expense_events')).rows[0];
    await migrate(db);
    assert.deepEqual((await db.query('select * from trip_expense_events')).rows,[{...before,entry_type:'expense',repayment_amount_minor:null}]);
    const ledger=await read();
    assert.deepEqual(ledger.expenses,[{...detail,id:expenseId,currency:'GBP',amountMinor:2000,revision:1}]);
    assert.deepEqual(ledger.currencySummaries[0]!.suggestions,[{fromTravelerId:debtor,toTravelerId:payer,amountMinor:1000}]);
    const saved=await write('save_trip_repayment',{tripId,expectedRevision:1,
      repayment:{fromTravelerId:debtor,toTravelerId:payer,amountMinor:1000,currency:'GBP',paidOn:detail.paidOn}});
    const updated=await core.callFromWeb('get_trip_expenses',{tripId,repaymentAware:true},owner) as RepaymentLedger;
    assert.equal(saved.revision,2);
    assert.deepEqual(updated.expenses,ledger.expenses);
    assert.deepEqual(updated.currencySummaries[0]!.suggestions,[]);
  }finally{await db.close();}
});

test('repayments reconcile a fictional nine-traveler ski trip and preserve expenses, identity and access',async()=>{
  const db=await embedded();
  try{
    await migrate(db);
    const {core,owner,write,tripId,travelers}=await setup(db,9);
    const [payer,full,partial,other]=travelers as [string,string,string,string,...string[]];
    const read=(user=owner)=>core.callFromWeb('get_trip_expenses',{tripId,repaymentAware:true},user) as Promise<RepaymentLedger>;
    const paidOn='2027-01-08',note='Fixture transfer note';
    const expense={title:'Fictional ski lodge',paidOn,payerId:payer,currency:'GBP',amountMinor:450000,travelerIds:travelers};
    const {expenseId}=await write('save_trip_expense',{tripId,expectedRevision:0,expense});
    const balance=(ledger:RepaymentLedger,id:string)=>ledger.currencySummaries.find(group=>group.currency==='GBP')!.balances
      .find(row=>row.travelerId===id)!.balanceMinor;
    const before=await read();
    assert.equal(balance(before,payer),400000);
    const repayment={paidOn,fromTravelerId:full,toTravelerId:payer,currency:'GBP',amountMinor:50000};
    await write('save_trip_repayment',{tripId,expectedRevision:1,repayment});
    const partialArgs={tripId,expectedRevision:2,idempotencyKey:randomUUID(),repayment:{...repayment,fromTravelerId:partial,amountMinor:20000,note}};
    const saved=await write('save_trip_repayment',partialArgs);
    const reconciled=await read();
    assert.deepEqual([full,partial,payer].map(id=>balance(reconciled,id)),[0,-30000,330000]);
    assert.deepEqual(reconciled.expenses,before.expenses);
    assert.equal(reconciled.expenses[0]!.amountMinor,450000);
    assert.deepEqual(reconciled.expenses[0]!.shares.map(share=>share.amountMinor),Array(9).fill(50000));
    assert.deepEqual(reconciled.currencySummaries[0]!.suggestions.find(row=>row.fromTravelerId===partial),
      {fromTravelerId:partial,toTravelerId:payer,amountMinor:30000});
    await assert.rejects(core.callFromWeb('get_trip_expenses',{tripId,currencyAware:true},owner),denied('VALIDATION_ERROR'));
    for(const invalid of [{amountMinor:0},{amountMinor:-1},{amountMinor:1.1},{amountMinor:maxRepaymentMinor+1},
      {currency:'ZZZ'},{paidOn:'2027-02-30'},{toTravelerId:full.toUpperCase()}]){
      await assert.rejects(write('save_trip_repayment',{tripId,expectedRevision:3,repayment:{...repayment,...invalid}}),z.ZodError);
    }
    const foreign=await setup(db,1);
    await assert.rejects(write('save_trip_repayment',{tripId,expectedRevision:3,repayment:{...repayment,toTravelerId:foreign.travelers[0]}}),denied('VALIDATION_ERROR'));
    await assert.rejects(write('save_trip_repayment',{tripId:foreign.tripId,expectedRevision:3,repayment}),denied('FORBIDDEN_OR_NOT_FOUND'));
    await assert.rejects(write('void_trip_repayment',{tripId,expectedRevision:3,repaymentId:expenseId}),denied('FORBIDDEN_OR_NOT_FOUND'));
    await assert.rejects(write('void_trip_expense',{tripId,expectedRevision:3,expenseId:saved.repaymentId}),denied('FORBIDDEN_OR_NOT_FOUND'));

    for(const [index,currency] of ['CHF','JPY','KWD'].entries()){
      await write('save_trip_repayment',{tripId,expectedRevision:3+index,repayment:{
        ...repayment,fromTravelerId:partial,toTravelerId:other,currency,amountMinor:1,
      }});
    }
    const mixed=await read();
    assert.deepEqual(mixed.currencySummaries.find(group=>group.currency==='GBP'),reconciled.currencySummaries[0]);
    for(const group of mixed.currencySummaries.filter(group=>group.currency!=='GBP')){
      assert.deepEqual(group.suggestions,[{fromTravelerId:other,toTravelerId:partial,amountMinor:1}]);
    }
    assert.deepEqual(await write('save_trip_repayment',partialArgs),saved);
    await assert.rejects(write('save_trip_repayment',{...partialArgs,repayment:{...partialArgs.repayment,amountMinor:20001}}),denied('IDEMPOTENCY_CONFLICT'));
    assert.equal((await read()).repayments.length,5);

    const member=randomUUID();
    await assert.rejects(read(member),denied('FORBIDDEN_OR_NOT_FOUND'));
    const invite=await write('create_itinerary_invite',{tripId,label:'Fictional trip member',role:'editor'});
    await write('accept_itinerary_invite',{token:invite.token,displayName:'Fictional editor'},member);
    assert.deepEqual((await read(member)).repayments,mixed.repayments);
    assert.deepEqual((await read(member)).repaymentHistory,[]);
    await assert.rejects(write('save_trip_repayment',{tripId,expectedRevision:6,repayment},member),denied('FORBIDDEN_OR_NOT_FOUND'));
    await assert.rejects(write('save_trip_repayment',{tripId,expectedRevision:6,repayment,repaymentId:saved.repaymentId},member),denied('FORBIDDEN_OR_NOT_FOUND'));
    await assert.rejects(write('void_trip_repayment',{tripId,expectedRevision:6,repaymentId:saved.repaymentId},member),denied('FORBIDDEN_OR_NOT_FOUND'));
    await assert.rejects(core.call('get_trip_expenses',{tripId,repaymentAware:true},{userId:owner,clientId:'fixture'}),denied('FORBIDDEN_OR_NOT_FOUND'));
    await assert.rejects(core.call('save_trip_repayment',partialArgs,{userId:owner,clientId:'fixture'}),denied('FORBIDDEN_OR_NOT_FOUND'));
    const link=await write('create_itinerary_view_link',{tripId,label:'Fictional public view'});
    const shared=await readItineraryViewLink(db,{token:link.token});
    const itinerary=await core.callFromWeb('get_itinerary',{tripId},owner);
    const {itemId}=await write('add_itinerary_item',{tripId,expectedRevision:itinerary.revision,item:{
      type:'activity',title:'Fictional ski lesson',startDate:paidOn,startTime:null,endDate:null,endTime:null,timeZone:null,endTimeZone:null,
      location:'',url:null,mapLocations:[],notes:'',openQuestion:'',status:'tentative',bookingNote:'',
    }});
    const freshItinerary=await core.callFromWeb('get_itinerary',{tripId},owner);
    for(const view of [shared,freshItinerary]){
      for(const field of ['repayments','repaymentHistory','currencySummaries'])assert.ok(!Object.hasOwn(view,field));
      assert.ok(!JSON.stringify(view).includes(note));
    }
    const exported=calendarFile(freshItinerary as CalendarPlan,[itemId]);
    assert.match(exported,/SUMMARY:Fictional ski lesson/);
    assert.ok(!exported.includes(note));

    await write('manage_trip_traveler',{tripId,expectedRevision:freshItinerary.revision,change:{action:'rename',id:partial,name:'Renamed traveler'}});
    await write('manage_trip_traveler',{tripId,expectedRevision:freshItinerary.revision+1,change:{action:'archive',id:partial}});
    const correction={...partialArgs.repayment,amountMinor:60000,note:'Fixture corrected amount'};
    await write('save_trip_repayment',{tripId,expectedRevision:6,repaymentId:saved.repaymentId,repayment:correction});
    const overpaid=await read();
    assert.equal(balance(overpaid,partial),10000);
    assert.equal(balance(overpaid,payer),290000);
    assert.equal(overpaid.travelers.find(person=>person.id===partial)?.name,'Renamed traveler');
    assert.equal((await read(member)).travelers.find(person=>person.id===partial)?.name,'');
    assert.deepEqual(overpaid.repaymentHistory.filter(event=>event.id===saved.repaymentId).map(event=>[event.action,event.fromTravelerId,event.amountMinor,event.note]),
      [['corrected',partial,60000,correction.note],['recorded',partial,20000,note]]);

    await write('save_trip_expense',{tripId,expectedRevision:7,expense:{...expense,title:'Later fictional expense',amountMinor:8000,
      travelerIds:travelers.filter(id=>id!==partial)}});
    assert.equal(balance(await read(),payer),297000);
    await assert.rejects(write('void_trip_repayment',{tripId,expectedRevision:7,repaymentId:saved.repaymentId}),denied('REVISION_CONFLICT'));
    const voidArgs={tripId,expectedRevision:8,repaymentId:saved.repaymentId,idempotencyKey:randomUUID()};
    const voided=await write('void_trip_repayment',voidArgs);
    assert.deepEqual(await write('void_trip_repayment',voidArgs),voided);
    const final=await read();
    assert.equal(final.revision,9);
    assert.equal(balance(final,partial),-50000);
    assert.equal(balance(final,payer),357000);
    assert.equal(final.repayments.length,4);
    assert.equal(final.repaymentHistory.length,7);
    const history=final.repaymentHistory.filter(event=>event.id===saved.repaymentId);
    assert.deepEqual(history.map(event=>[event.action,event.revision,event.amountMinor]),[['voided',9,60000],['corrected',7,60000],['recorded',3,20000]]);
    const audits=(await db.query('select distinct actor_id from trip_expense_events where trip_id=$1 and entry_type=\'repayment\'',[tripId])).rows;
    assert.deepEqual(audits,[{actor_id:owner}]);
    for(const group of final.currencySummaries){
      assert.equal(group.balances.reduce((sum,row)=>sum+row.balanceMinor,0),0);
      const remaining=new Map(group.balances.map(row=>[row.travelerId,row.balanceMinor]));
      for(const {fromTravelerId,toTravelerId,amountMinor} of group.suggestions){
        remaining.set(fromTravelerId,remaining.get(fromTravelerId)!+amountMinor);
        remaining.set(toTravelerId,remaining.get(toTravelerId)!-amountMinor);
      }
      assert.ok([...remaining.values()].every(amount=>amount===0));
    }
    assert.deepEqual((await read()).currencySummaries,final.currencySummaries);
    await write('revoke_itinerary_access',{tripId,inviteId:invite.inviteId});
    await assert.rejects(read(member),denied('FORBIDDEN_OR_NOT_FOUND'));
    const deletion=await write('prepare_trip_action',{tripId,action:'delete'});
    await write('delete_trip',{tripId,expectedRevision:deletion.expectedRevision,confirmationToken:deletion.confirmationToken,confirmationName:trip.name,confirmed:true});
    assert.deepEqual((await db.query('select revision from trip_expense_events where trip_id=$1',[tripId])).rows,[]);
    await assert.rejects(write('void_trip_repayment',voidArgs),denied('FORBIDDEN_OR_NOT_FOUND'));
  }finally{await db.close();}
});

test('pooled PostgreSQL serializes competing expense and repayment writes on the shared revision',{skip:!process.env.TEST_POSTGRES_URL,timeout:30000},async()=>{
  const url=new URL(process.env.TEST_POSTGRES_URL!);
  assert.ok(['localhost','127.0.0.1','[::1]'].includes(url.hostname));assert.equal(url.search,'');
  const schema='test_'+randomUUID().replaceAll('-',''),admin=new pg.Pool({connectionString:url.href,max:1});
  let db:Database|undefined;
  try{
    await admin.query(`create schema ${schema}`);
    db=pooledDatabase(new pg.Pool({connectionString:url.href,max:4,options:`-c search_path=${schema}`,statement_timeout:10000}));
    // The account-linking migration owns a function in public and is tested separately.
    for(const file of ['001_initial.sql','003_policy_notes.sql','004_itinerary.sql','005_live_search.sql','006_itinerary_sharing.sql','007_itinerary_editors.sql','008_itinerary_view_links.sql','009_itinerary_comments.sql','010_account_profiles.sql','011_trip_lifecycle.sql','012_decision_archive.sql','013_stay_comparison.sql','014_dining_comparison.sql','015_trip_travelers.sql','016_trip_expenses.sql','018_expense_currencies.sql','020_trip_repayments.sql']){
      await db.execute(await readFile(new URL(`../migrations/${file}`,import.meta.url),'utf8'));
    }
    const {tripId,travelers,write,core,owner}=await setup(db,2);
    const expense={title:'Fictional tickets',paidOn:'2027-01-08',payerId:travelers[0],amountMinor:101,currency:'EUR',travelerIds:travelers};
    const repayment={paidOn:expense.paidOn,fromTravelerId:travelers[1],toTravelerId:travelers[0],amountMinor:maxRepaymentMinor,currency:'EUR'};
    await write('save_trip_expense',{tripId,expectedRevision:0,expense});
    const repaymentArgs={tripId,expectedRevision:1,repayment,idempotencyKey:randomUUID()};
    const results=await Promise.allSettled([
      write('save_trip_expense',{tripId,expectedRevision:1,expense:{...expense,amountMinor:102}}),
      write('save_trip_repayment',repaymentArgs),
    ]);
    assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
    assert.equal(results.filter(result=>result.status==='rejected'&&denied('REVISION_CONFLICT')(result.reason)).length,1);
    const read=()=>core.callFromWeb('get_trip_expenses',{tripId,repaymentAware:true},owner) as Promise<RepaymentLedger>;
    const stored=await read();
    assert.equal(stored.revision,2);
    assert.equal(stored.expenses.length+stored.repayments.length,2);
    assert.equal(stored.history.length+stored.repaymentHistory.length,2);
    for(const entry of stored.expenses)assert.equal(entry.shares.reduce((sum,share)=>sum+share.amountMinor,0),entry.amountMinor);
    if(results[1]?.status==='fulfilled'){
      assert.deepEqual(await write('save_trip_repayment',repaymentArgs),results[1].value);
    }else{
      const retry={...repaymentArgs,expectedRevision:2};
      const [first,second]=await Promise.all([write('save_trip_repayment',retry),write('save_trip_repayment',retry)]);
      assert.deepEqual(first,second);
    }
    const after=await read();
    assert.equal(after.repayments.length,1);
    assert.equal(after.repaymentHistory.length,1);
    assert.equal(after.repayments[0]!.amountMinor,maxRepaymentMinor);
    assert.equal(after.repaymentHistory[0]!.amountMinor,maxRepaymentMinor);
  }finally{await db?.close();await admin.query(`drop schema if exists ${schema} cascade`);await admin.end();}
});
