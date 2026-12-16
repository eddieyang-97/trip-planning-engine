import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {DomainError,mutation,uuid} from './domain.js';
import type {Queryable} from './database.js';
import {itineraryAccess} from './itinerary.js';
import {readTravelers,travelerIds,type Traveler} from './itinerary-travelers.js';
import {defaultExpenseCurrency,equalShares,expenseCurrencies,maxActiveLedgerEntries,maxExpenseMinor,maxRepaymentMinor,suggestSettlements,
  type Balance,type ExpenseCurrency,type ExpenseShare,type Settlement} from './expense-split.js';

const id=uuid.transform(value=>value.toLowerCase());
const currency=z.enum(Object.keys(expenseCurrencies) as ExpenseCurrency[]);
const positiveMinor=z.number().int().min(1);
const expense=z.strictObject({
  title:z.string().trim().min(1).max(120),
  paidOn:z.iso.date(),
  payerId:id,
  currency,
  amountMinor:positiveMinor.max(maxExpenseMinor),
  travelerIds:travelerIds.refine(ids=>ids.length>0,'Choose at least one traveler for the split.'),
});
const repayment=z.strictObject({
  fromTravelerId:id,
  toTravelerId:id,
  paidOn:z.iso.date(),
  currency,
  amountMinor:positiveMinor.max(maxRepaymentMinor),
  note:z.string().trim().min(1).max(500).optional(),
}).refine(transfer=>transfer.fromTravelerId!==transfer.toTravelerId,{
  path:['toTravelerId'],message:'Choose different travelers for the sender and recipient.',
});
const edit={...mutation,tripId:uuid,expectedRevision:z.number().int().nonnegative()};
export const expenseSchemas={
  get_trip_expenses:z.strictObject({tripId:uuid,currencyAware:z.literal(true).optional(),repaymentAware:z.literal(true).optional()}),
  save_trip_expense:z.strictObject({...edit,expenseId:id.optional(),expense}),
  void_trip_expense:z.strictObject({...edit,expenseId:id}),
  save_trip_repayment:z.strictObject({...edit,repaymentId:id.optional(),repayment}),
  void_trip_repayment:z.strictObject({...edit,repaymentId:id}),
};
export const mcpExpenseSchemas={
  ...expenseSchemas,
  get_trip_expenses:z.strictObject({tripId:uuid}),
  void_trip_expense:expenseSchemas.void_trip_expense.extend({confirmed:z.literal(true)}),
  void_trip_repayment:expenseSchemas.void_trip_repayment.extend({confirmed:z.literal(true)}),
};
type Detail={title:string;paidOn:string;payerId:string;shares:ExpenseShare[]};
type RepaymentDetail=Omit<z.infer<typeof repayment>,'currency'|'amountMinor'>;
type EntryType='expense'|'repayment';
type Event<D>={expense_id:string;revision:number;action:'recorded'|'corrected'|'voided';currency:ExpenseCurrency;amount_minor:number;detail:D;created_at:Date};
export type Expense=Detail&{id:string;currency:ExpenseCurrency;amountMinor:number;revision:number};
export type Repayment=RepaymentDetail&Pick<Expense,'id'|'currency'|'amountMinor'|'revision'>;
type History<T>=T&{action:Event<unknown>['action'];createdAt:string};
type CurrencySummary={currency:ExpenseCurrency;balances:Balance[];suggestions:Settlement[]};
export type ExpenseLedger={revision:number;owner:boolean;travelers:Traveler[];expenses:Expense[];currencySummaries:CurrencySummary[];
  history:History<Expense>[]};
export type RepaymentLedger=ExpenseLedger&{repayments:Repayment[];repaymentHistory:History<Repayment>[]};

function fail(code:string,message:string):never{throw new DomainError(code,message);}
// Both stored amounts fit exactly in a JavaScript number. Decode the bigint as a number in both database adapters.
const projection=`expense_id,revision,action,currency,
  coalesce(repayment_amount_minor,amount_minor)::double precision as amount_minor,detail,created_at`;
const currentEntries=`select distinct on (expense_id) ${projection} from trip_expense_events
  where trip_id=$1 and entry_type=$2 order by expense_id,revision desc`;

function toEntry<D>(row:Event<D>){
  return {...row.detail,id:row.expense_id,currency:row.currency,amountMinor:row.amount_minor,revision:row.revision};
}
function toHistory<D>(row:Event<D>){
  return {...toEntry(row),action:row.action,createdAt:new Date(row.created_at).toISOString()};
}

async function readEntries<D>(tx:Queryable,tripId:string,type:EntryType,owner:boolean){
  const current=(await tx.query<Event<D>>(`select * from (${currentEntries}) current
    where action<>'voided' order by detail->>'paidOn' desc,revision desc`,[tripId,type])).rows;
  const history=owner?(await tx.query<Event<D>>(`select ${projection} from trip_expense_events
    where trip_id=$1 and entry_type=$2 order by revision desc limit 30`,[tripId,type])).rows:[];
  return {current:current.map(toEntry),history:history.map(toHistory)};
}

const zeroBalance=(travelerId:string):Balance=>({travelerId,paidMinor:0,shareMinor:0,balanceMinor:0});

function currencySummaries(expenses:Expense[],repayments:Repayment[],travelers:Traveler[]):CurrencySummary[]{
  const totals=new Map<ExpenseCurrency,Map<string,Balance>>();
  function balanceFor(currency:ExpenseCurrency,travelerId:string){
    const group=totals.get(currency)??new Map<string,Balance>();
    totals.set(currency,group);
    const balance=group.get(travelerId)??zeroBalance(travelerId);
    group.set(travelerId,balance);
    return balance;
  }
  for(const entry of expenses){
    const payer=balanceFor(entry.currency,entry.payerId);
    payer.paidMinor+=entry.amountMinor;
    payer.balanceMinor+=entry.amountMinor;
    for(const {travelerId,amountMinor} of entry.shares){
      const traveler=balanceFor(entry.currency,travelerId);
      traveler.shareMinor+=amountMinor;
      traveler.balanceMinor-=amountMinor;
    }
  }
  for(const {fromTravelerId,toTravelerId,amountMinor,currency} of repayments){
    balanceFor(currency,fromTravelerId).balanceMinor+=amountMinor;
    balanceFor(currency,toTravelerId).balanceMinor-=amountMinor;
  }
  return [...totals.keys()].sort().map(currency=>{
    const group=totals.get(currency)!;
    const balances=travelers.flatMap(({id})=>group.has(id)?[group.get(id)!]:[]);
    return {currency,balances,suggestions:suggestSettlements(balances)};
  });
}

export async function dispatchExpense(tx:Queryable,name:keyof typeof expenseSchemas,args:z.infer<(typeof expenseSchemas)[keyof typeof expenseSchemas]>,userId:string){
  const {tripId}=args,reading=name==='get_trip_expenses';
  const {role}=await itineraryAccess(tx,tripId,userId,!reading,false);
  const owner=role==='owner';
  const revision=(await tx.query<{revision:number}>('select revision from trip_expense_events where trip_id=$1 order by revision desc limit 1',[tripId])).rows[0]?.revision??0;
  if(reading){
    const travelers=await readTravelers(tx,tripId,owner);
    const {current:expenses,history}=await readEntries<Detail>(tx,tripId,'expense',owner);
    const {current:repayments,history:repaymentHistory}=await readEntries<RepaymentDetail>(tx,tripId,'repayment',owner);
    const ledger={revision,owner,travelers,expenses,history};
    const summaries=currencySummaries(expenses,repayments,travelers);
    if('repaymentAware' in args&&args.repaymentAware){
      return {...ledger,repayments,repaymentHistory,currencySummaries:summaries} satisfies RepaymentLedger;
    }
    if(repayments.length||repaymentHistory.length)fail('VALIDATION_ERROR','Reload the itinerary page to view recorded repayments.');
    if('currencyAware' in args&&args.currencyAware)return {...ledger,currencySummaries:summaries} satisfies ExpenseLedger;
    // An open GBP-only page would otherwise display foreign minor units as pounds.
    if(summaries.some(group=>group.currency!==defaultExpenseCurrency)||history.some(event=>event.currency!==defaultExpenseCurrency)){
      fail('VALIDATION_ERROR','Reload the itinerary page to view expenses in multiple currencies.');
    }
    const byTraveler=new Map(summaries[0]?.balances.map(balance=>[balance.travelerId,balance]));
    return {...ledger,balances:travelers.map(({id})=>byTraveler.get(id)??zeroBalance(id))};
  }
  if(!('expectedRevision' in args)||args.expectedRevision!==revision)fail('REVISION_CONFLICT','Expenses changed. Refresh the ledger and review the latest amounts before saving.');
  if('repayment' in args||'repaymentId' in args)return writeRepayment(tx,args,userId,revision+1);
  const existing=await readEntry<Detail>(tx,tripId,'expense',args.expenseId);
  const expenseId=args.expenseId??randomUUID();
  let next:EntryChange<Detail>;
  if('expense' in args){
    const {title,paidOn,payerId,currency,amountMinor,travelerIds:included}=args.expense;
    const roster=new Map((await readTravelers(tx,tripId,true)).map(person=>[person.id,person]));
    const payer=roster.get(payerId);
    const previousShares=new Set(existing?.detail.shares.map(share=>share.travelerId));
    if(!payer||payer.archived&&existing?.detail.payerId!==payerId||included.some(person=>!roster.has(person)||roster.get(person)!.archived&&!previousShares.has(person))){
      fail('VALIDATION_ERROR','Choose active travelers from this trip. An archived traveler can stay on an expense in their existing role.');
    }
    if(!existing)await checkEntryLimit(tx,tripId,'expense');
    next={action:existing?'corrected':'recorded',currency,amountMinor,detail:{title,paidOn,payerId,shares:equalShares(amountMinor,included)}};
  }else{
    if(!existing)fail('FORBIDDEN_OR_NOT_FOUND','This expense is unavailable.');
    next={action:'voided',currency:existing.currency,amountMinor:existing.amount_minor,detail:existing.detail};
  }
  await appendEntry(tx,tripId,'expense',expenseId,userId,revision+1,next);
  return {expenseId,revision:revision+1};
}

type EntryChange<D>={action:Event<D>['action'];currency:ExpenseCurrency;amountMinor:number;detail:D};

async function readEntry<D>(tx:Queryable,tripId:string,type:EntryType,entryId?:string){
  if(!entryId)return undefined;
  const existing=(await tx.query<Event<D>>(`select ${projection} from trip_expense_events
    where trip_id=$1 and entry_type=$2 and expense_id=$3 order by revision desc limit 1`,[tripId,type,entryId])).rows[0];
  if(!existing||existing.action==='voided')fail('FORBIDDEN_OR_NOT_FOUND',`This ${type} is unavailable.`);
  return existing;
}

async function checkEntryLimit(tx:Queryable,tripId:string,type:EntryType){
  const count=(await tx.query<{n:number}>(`select count(*)::int as n from (${currentEntries}) current
    where action<>'voided'`,[tripId,type])).rows[0]!.n;
  if(count>=maxActiveLedgerEntries)fail('BUDGET_EXCEEDED',`This trip supports up to ${maxActiveLedgerEntries} active ${type}s.`);
}

async function appendEntry<D>(tx:Queryable,tripId:string,type:EntryType,entryId:string,userId:string,revision:number,next:EntryChange<D>){
  await tx.query(`insert into trip_expense_events(trip_id,revision,entry_type,expense_id,actor_id,action,currency,amount_minor,repayment_amount_minor,detail)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [tripId,revision,type,entryId,userId,next.action,next.currency,type==='expense'?next.amountMinor:null,
      type==='repayment'?next.amountMinor:null,JSON.stringify(next.detail)]);
}

async function writeRepayment(tx:Queryable,args:z.infer<typeof expenseSchemas.save_trip_repayment|typeof expenseSchemas.void_trip_repayment>,
  userId:string,revision:number){
  const {tripId}=args;
  const existing=await readEntry<RepaymentDetail>(tx,tripId,'repayment',args.repaymentId);
  const repaymentId=args.repaymentId??randomUUID();
  let next:EntryChange<RepaymentDetail>;
  if('repayment' in args){
    const {currency,amountMinor,...detail}=args.repayment;
    // Archived travelers can still repay or be repaid using their existing trip identity.
    const roster=new Set((await readTravelers(tx,tripId,true)).map(person=>person.id));
    if(!roster.has(detail.fromTravelerId)||!roster.has(detail.toTravelerId))fail('VALIDATION_ERROR','Choose travelers from this trip.');
    if(!existing)await checkEntryLimit(tx,tripId,'repayment');
    next={action:existing?'corrected':'recorded',currency,amountMinor,detail};
  }else{
    if(!existing)fail('FORBIDDEN_OR_NOT_FOUND','This repayment is unavailable.');
    next={action:'voided',currency:existing.currency,amountMinor:existing.amount_minor,detail:existing.detail};
  }
  await appendEntry(tx,tripId,'repayment',repaymentId,userId,revision,next);
  return {repaymentId,revision};
}
