import {defaultExpenseCurrency,equalShares,expenseCurrencies,maxExpenseMinor,maxRepaymentMinor,parseExpenseAmount,
  type ExpenseCurrency,type ExpenseShare,type Settlement} from '../src/expense-split.js';
import type {Expense,Repayment,RepaymentLedger} from '../src/trip-expenses.js';
import type {Traveler} from '../src/itinerary-travelers.js';
import {isTemporaryReadError} from './itinerary-read-response.js';

const currencies=Object.keys(expenseCurrencies) as ExpenseCurrency[];
const formatters=new Map(currencies.map(currency=>{
  const digits=expenseCurrencies[currency];
  return [currency,new Intl.NumberFormat('en-GB',{style:'currency',currency,
    currencyDisplay:currency===defaultExpenseCurrency?'symbol':'code',
    minimumFractionDigits:digits,maximumFractionDigits:digits})];
}));
const majorAmount=(amountMinor:number,currency:ExpenseCurrency)=>amountMinor/10**expenseCurrencies[currency];
const money=(amountMinor:number,currency:ExpenseCurrency)=>formatters.get(currency)!.format(majorAmount(amountMinor,currency));
const get=<T extends HTMLElement>(id:string)=>document.getElementById(id) as T;
const errorText=(error:unknown)=>error instanceof Error?error.message:'Unable to load trip expenses.';
type ExpenseMutation={
  name:'save_trip_expense'|'void_trip_expense'|'save_trip_repayment'|'void_trip_repayment';
  args:Record<string,unknown>;
};
type Transfer=Settlement&{currency:ExpenseCurrency};
const isExpense=(entry:Expense|Repayment):entry is Expense=>'payerId' in entry;
const balanceLabel=(balance:number,currency:ExpenseCurrency)=>balance===0?'No balance':
  balance>0?`Gets back ${money(balance,currency)}`:`Owes ${money(-balance,currency)}`;
function element<K extends keyof HTMLElementTagNameMap>(tag:K,value=''){
  const node=document.createElement(tag);
  node.textContent=value;
  return node;
}

export function configureExpenses(transport:{
  read:(tripId:string)=>Promise<RepaymentLedger>;
  mutate:(name:ExpenseMutation['name'],args:ExpenseMutation['args'])=>Promise<unknown>;
}){
  const currencyControls={
    currencyField:document.querySelector<HTMLSelectElement>('#expense-currency'),
    suggestions:document.getElementById('expense-suggestions'),
    summaries:document.getElementById('expense-summaries'),
  };
  // During a rolling deploy the older itinerary HTML can load this bundle.
  if(!currencyControls.currencyField||!currencyControls.suggestions||!currencyControls.summaries||!get('repayment-add'))return null;
  const {currencyField,suggestions,summaries}=currencyControls;

  const launch=get<HTMLButtonElement>('trip-expenses');
  const dialog=get<HTMLDialogElement>('expenses-dialog');
  const form=get<HTMLFormElement>('expense-form');
  const close=get<HTMLButtonElement>('expenses-close');
  const refresh=get<HTMLButtonElement>('expenses-refresh');
  const add=get<HTMLButtonElement>('expense-add');
  const addRepayment=get<HTMLButtonElement>('repayment-add');
  const submit=get<HTMLButtonElement>('expense-save');
  const title=get<HTMLInputElement>('expense-title');
  const date=get<HTMLInputElement>('expense-date');
  const amount=get<HTMLInputElement>('expense-amount');
  const amountFormat=get('expense-amount-format');
  const payer=get<HTMLSelectElement>('expense-payer');
  const choices=get('expense-travelers');
  const sender=get<HTMLSelectElement>('repayment-from');
  const recipient=get<HTMLSelectElement>('repayment-to');
  const note=get<HTMLTextAreaElement>('repayment-note');
  const preview=get('expense-preview');
  const list=get('expense-list');
  const repaymentList=get('repayment-list');
  const balances=get('expense-balances');
  const history=get<HTMLDetailsElement>('expense-history');
  const repaymentHistory=get<HTMLDetailsElement>('repayment-history');
  const status=get('expenses-status');
  const error=get('expenses-error');
  const review=get('expense-review');
  const recovery=get('expense-recovery');
  const retry=get<HTMLButtonElement>('expense-retry');
  const discard=get<HTMLButtonElement>('expense-discard-retry');
  const cancel=get<HTMLButtonElement>('expense-cancel');
  let tripId:string|null=null,ledger:RepaymentLedger|null=null,editing:Expense|Repayment|null=null;
  let recordingRepayment=false;
  let sequence=0,saving=false,needsRefresh=false,needsReview=false;
  let uncertainMutation:ExpenseMutation|null=null;
  for(const code of currencies)currencyField.add(new Option(code,code,code===defaultExpenseCurrency,code===defaultExpenseCurrency));
  const selectedCurrency=()=>currencyField.value as ExpenseCurrency;
  const localeDecimal=new Intl.NumberFormat(navigator.language,{numberingSystem:'latn'})
    .formatToParts(1.1).find(part=>part.type==='decimal')?.value;
  const decimalSeparator=localeDecimal===','?',':'.';
  const formatAmountInput=(amountMinor:number,currency:ExpenseCurrency)=>
    majorAmount(amountMinor,currency).toFixed(expenseCurrencies[currency]).replace('.',decimalSeparator);
  const maximumAmount=()=>recordingRepayment?maxRepaymentMinor:maxExpenseMinor;
  const parseAmount=(currency:ExpenseCurrency)=>parseExpenseAmount(amount.value,currency,decimalSeparator,maximumAmount());
  const invalidRepaymentAmount=(amountMinor:number|null)=>recordingRepayment&&amount.value.trim()!==''&&amountMinor===null;

  function updateSubmit(amountMinor=parseAmount(selectedCurrency())){
    submit.disabled=saving||uncertainMutation!==null||!ledger||needsRefresh||needsReview||invalidRepaymentAmount(amountMinor);
  }

  function updateControls(){
    close.disabled=saving;
    refresh.disabled=saving;
    const blocked=saving||uncertainMutation!==null;
    updateSubmit();
    cancel.disabled=blocked;
    add.disabled=blocked;
    addRepayment.disabled=blocked;
    recovery.hidden=uncertainMutation===null;
    retry.disabled=saving;
    discard.disabled=saving;
    retry.textContent=uncertainMutation?.name.startsWith('void_')?'Retry original void':'Retry original save';
    for(const section of [list,repaymentList,suggestions]){
      for(const button of section.querySelectorAll('button'))button.disabled=blocked;
    }
    for(const field of form.querySelectorAll<HTMLInputElement|HTMLSelectElement|HTMLTextAreaElement>('input,select,textarea')){
      field.disabled=blocked||!!field.closest('label[hidden],fieldset[hidden],#repayment-people[hidden]');
    }
  }
  function reportError(message:string){
    error.textContent=message;
    if(!form.hidden)error.scrollIntoView({block:'nearest'});
  }
  function label(person:Traveler){
    const roster=ledger!.travelers;
    const ordinal=roster.indexOf(person)+1;
    if(!person.name)return `Archived traveler (${ordinal})`;
    const duplicate=roster.some(other=>other!==person&&other.name.toLowerCase()===person.name.toLowerCase());
    return `${person.name}${duplicate?` (${ordinal})`:''}${person.archived?' · archived':''}`;
  }
  function travelerName(id:string){
    const person=ledger?.travelers.find(row=>row.id===id);
    return person?label(person):'Traveler';
  }
  function shareList(shares:ExpenseShare[],currency:ExpenseCurrency){
    const items=element('ul');
    for(const share of shares)items.append(element('li',`${travelerName(share.travelerId)} · ${money(share.amountMinor,currency)}`));
    return items;
  }
  function action(text:string,run:()=>void){
    const button=element('button',text);
    button.type='button';button.className='subtle';button.onclick=run;
    return button;
  }
  function clearForm(){
    editing=null;
    recordingRepayment=false;
    needsRefresh=false;
    needsReview=false;
    uncertainMutation=null;
    form.reset();
    form.hidden=true;
    payer.replaceChildren();
    sender.replaceChildren();
    recipient.replaceChildren();
    choices.replaceChildren();
    preview.replaceChildren();
    review.replaceChildren();
  }
  function reviewLatest(){
    review.replaceChildren();
    needsReview=false;
    if(!editing||!ledger)return;
    const reviewedLedger=ledger;
    const entries=isExpense(editing)?ledger.expenses:ledger.repayments;
    const latest=entries.find(entry=>entry.id===editing?.id);
    if(latest?.revision===editing.revision)return;
    needsReview=true;
    if(!latest){
      const kind=recordingRepayment?'repayment':'expense';
      review.append(element('p',`This ${kind} was voided. You can review your draft, then cancel the correction.`));
      return;
    }
    const accept=action('Keep my draft',()=>{
      if(ledger!==reviewedLedger)return;
      editing=latest;
      refreshPeople();
      updatePreview();
      reviewLatest();
      updateControls();
      status.textContent='Draft kept. Review the form and save when ready.';
      (recordingRepayment?sender:title).focus();
    });
    if(isExpense(latest)){
      review.append(element('h4','This expense changed. Review the latest saved version.'),element('p',`${latest.title} · ${money(latest.amountMinor,latest.currency)}`),
        element('p',`${latest.paidOn} · Paid by ${travelerName(latest.payerId)}`),shareList(latest.shares,latest.currency),accept);
    }else{
      review.append(element('h4','This repayment changed. Review the latest saved version.'),element('p',transferLabel(latest)),
        ...repaymentDetails(latest),accept);
    }
  }
  function transferLabel({fromTravelerId,toTravelerId,amountMinor,currency}:Transfer,verb='paid'){
    return `${travelerName(fromTravelerId)} ${verb} ${travelerName(toTravelerId)} · ${money(amountMinor,currency)}`;
  }
  function repaymentDetails({paidOn,note}:Repayment){
    return [element('p',paidOn),...(note?[element('p',note)]:[])];
  }
  function renderSummaries(groups:RepaymentLedger['currencySummaries']){
    for(const {currency,balances:rows,suggestions:transfers} of groups){
      const balanceList=element('ul');
      for(const balance of rows){
        const row=element('li');
        row.append(element('strong',`${travelerName(balance.travelerId)} · ${balanceLabel(balance.balanceMinor,currency)}`),
          element('small',`Paid ${money(balance.paidMinor,currency)} · Share ${money(balance.shareMinor,currency)}`));
        balanceList.append(row);
      }
      const total=rows.reduce((sum,row)=>sum+row.paidMinor,0);
      balances.append(element('h4',currency),element('small',`Total expenses · ${money(total,currency)}`),balanceList);

      const transferList=element('ul');
      for(const transfer of transfers){
        const suggested={...transfer,currency};
        const row=element('li');
        row.append(element('span',transferLabel(suggested,'pays')));
        if(ledger?.owner){
          const record=action('Record',()=>openRepayment(suggested));
          record.setAttribute('aria-label',`Record repayment: ${transferLabel(suggested,'pays')}`);
          row.append(record);
        }
        transferList.append(row);
      }
      suggestions.append(element('h4',currency),transfers.length?transferList:element('p','No repayment suggested.'));
    }
  }
  function render(){
    const roster=ledger?.travelers??[];
    add.hidden=!ledger?.owner||!roster.some(person=>!person.archived);
    addRepayment.hidden=!ledger?.owner||roster.length<2;
    get('expense-roster-hint').hidden=!ledger?.owner||!add.hidden;
    list.replaceChildren();
    repaymentList.replaceChildren();
    balances.replaceChildren();
    suggestions.replaceChildren();
    summaries.hidden=!ledger?.currencySummaries.length;
    get('expense-history-list').replaceChildren();
    const repaymentHistoryList=get('repayment-history-list');
    repaymentHistoryList.replaceChildren();
    history.hidden=!ledger?.history.length;
    repaymentHistory.hidden=!ledger?.repaymentHistory.length;
    if(!ledger)return;
    renderSummaries(ledger.currencySummaries);
    if(!ledger.expenses.length)list.append(element('p','No expenses recorded yet.'));
    for(const expense of ledger.expenses){
      const row=element('div'),details=element('details');
      row.className='expense-entry';
      details.append(element('summary',`${expense.title} · ${money(expense.amountMinor,expense.currency)}`),
        element('p',`${expense.paidOn} · Paid by ${travelerName(expense.payerId)}`),shareList(expense.shares,expense.currency));
      row.append(details);
      if(ledger.owner){
        const edit=action('Correct',()=>openForm(expense)),voidButton=action('Void',()=>{
          if(saving||uncertainMutation||needsRefresh||!window.confirm(`Void “${expense.title}”? It will stop counting towards balances and stay in the expense history.`))return;
          startMutation('void_trip_expense',{expenseId:expense.id});
        });
        edit.setAttribute('aria-label',`Correct ${expense.title}`);
        voidButton.setAttribute('aria-label',`Void ${expense.title}`);
        row.append(edit,voidButton);
      }
      list.append(row);
    }
    for(const event of ledger.history){
      const details=element('details');
      details.append(element('summary',`${event.action[0]!.toUpperCase()+event.action.slice(1)} · ${event.title} · ${money(event.amountMinor,event.currency)}`),
        element('p',`${new Date(event.createdAt).toLocaleString('en-GB')} · Paid by ${travelerName(event.payerId)}`),shareList(event.shares,event.currency));
      get('expense-history-list').append(details);
    }
    if(!ledger.repayments.length)repaymentList.append(element('p','No repayments recorded yet.'));
    for(const repayment of ledger.repayments){
      const row=element('div'),details=element('details');
      row.className='expense-entry';
      details.append(element('summary',transferLabel(repayment)),...repaymentDetails(repayment));
      row.append(details);
      if(ledger.owner){
        const edit=action('Correct',()=>openRepayment(repayment)),voidButton=action('Void',()=>{
          if(saving||uncertainMutation||needsRefresh||!window.confirm(`Void this repayment? ${transferLabel(repayment)}. Balances will be recalculated and the entry will stay in history.`))return;
          startMutation('void_trip_repayment',{repaymentId:repayment.id});
        });
        edit.setAttribute('aria-label',`Correct repayment: ${transferLabel(repayment)}`);
        voidButton.setAttribute('aria-label',`Void repayment: ${transferLabel(repayment)}`);
        row.append(edit,voidButton);
      }
      repaymentList.append(row);
    }
    for(const event of ledger.repaymentHistory){
      const details=element('details');
      const action=event.action[0]!.toUpperCase()+event.action.slice(1);
      details.append(element('summary',`${action} · ${transferLabel(event)}`),
        element('p',new Date(event.createdAt).toLocaleString('en-GB')),...repaymentDetails(event));
      repaymentHistoryList.append(details);
    }
  }
  async function load(){
    if(!tripId)return;
    const request=++sequence;
    ledger=null;
    reviewLatest();
    render();
    updateControls();
    refresh.disabled=true;
    error.textContent='';
    status.textContent='Loading expenses…';
    try{
      const result=await transport.read(tripId);
      if(sequence!==request)return;
      ledger=result;
      needsRefresh=false;
      status.textContent='';
      render();
      if(!form.hidden&&!uncertainMutation){
        refreshPeople();
        reviewLatest();
        updatePreview();
        if(!needsReview)status.textContent='Expenses refreshed. Review your draft before saving.';
      }
    }catch(cause){
      if(sequence===request){
        if(cause instanceof Error&&'status' in cause&&(cause.status===403||cause.status===404))clearForm();
        status.textContent='';reportError(errorText(cause));
      }
    }finally{if(sequence===request)updateControls();}
  }
  const included=()=>[...choices.querySelectorAll<HTMLInputElement>('input:checked')].map(input=>input.value);
  function updateAmountFormat(){
    const currency=selectedCurrency();
    const digits=expenseCurrencies[currency];
    amount.placeholder=formatAmountInput(0,currency);
    const decimals=digits===3?`For three decimal places, use ${decimalSeparator} (for example, ${formatAmountInput(1234,currency)}). `:
      digits?'Use a dot or comma for decimals. ':'';
    amountFormat.textContent=`${decimals}Omit thousands separators.`;
  }
  function amountError(currency:ExpenseCurrency){
    const digits=expenseCurrencies[currency];
    const precision=digits?` with up to ${digits} decimal places`:' as a whole number';
    const formatHelp=digits===3?` ${amountFormat.textContent}`:'';
    return `Enter a positive ${currency} amount${precision}, up to ${money(maximumAmount(),currency)}.${formatHelp}`;
  }
  function updatePreview(){
    const currency=selectedCurrency();
    const amountMinor=parseAmount(currency),ids=included();
    updateSubmit(amountMinor);
    preview.replaceChildren();
    if(invalidRepaymentAmount(amountMinor)){
      const warning=element('p',amountError(currency));
      warning.className='form-error';
      preview.append(warning);
    }
    if(amountMinor===null)return;
    if(recordingRepayment){
      if(sender.value&&recipient.value&&sender.value!==recipient.value){
        previewRepayment({fromTravelerId:sender.value,toTravelerId:recipient.value,amountMinor,currency});
      }
    }else if(ids.length){
      preview.append(element('p','Each traveler’s share'),shareList(equalShares(amountMinor,ids),currency));
    }
  }
  function previewRepayment(next:Transfer){
    if(!ledger)return;
    const changes=new Map<ExpenseCurrency,Map<string,number>>();
    function apply(transfer:Transfer,sign:number){
      const group=changes.get(transfer.currency)??new Map<string,number>();
      changes.set(transfer.currency,group);
      group.set(transfer.fromTravelerId,(group.get(transfer.fromTravelerId)??0)+sign*transfer.amountMinor);
      group.set(transfer.toTravelerId,(group.get(transfer.toTravelerId)??0)-sign*transfer.amountMinor);
    }
    const saved=editing?ledger.repayments.find(entry=>entry.id===editing?.id):undefined;
    if(saved)apply(saved,-1);
    apply(next,1);
    const rows=element('ul');
    let reverse=false;
    for(const [currency,group] of changes){
      const current=ledger.currencySummaries.find(summary=>summary.currency===currency)?.balances;
      for(const [id,delta] of group){
        const before=current?.find(balance=>balance.travelerId===id)?.balanceMinor??0;
        const after=before+delta;
        if(currency===next.currency&&((id===next.fromTravelerId&&after>0)||(id===next.toTravelerId&&after<0)))reverse=true;
        rows.append(element('li',`${travelerName(id)} · ${currency} · ${balanceLabel(after,currency)}`));
      }
    }
    preview.append(element('strong','Outstanding balances after saving'),rows);
    if(reverse)preview.append(element('p','This repayment goes beyond the outstanding balance and leaves a balance in the opposite direction for one or both travelers.'));
  }
  function renderPeople(payerId:string,selected:Set<string>){
    const previous=editing&&isExpense(editing)?editing:null;
    const payers=ledger!.travelers.filter(person=>!person.archived||person.id===payerId||person.id===previous?.payerId);
    payer.replaceChildren(new Option('Choose a traveler',''),...payers.map(person=>new Option(label(person),person.id)));
    payer.value=payerId;
    choices.replaceChildren();
    for(const person of ledger!.travelers){
      if(person.archived&&!selected.has(person.id)&&!previous?.shares.some(share=>share.travelerId===person.id))continue;
      const row=element('label'),input=element('input');
      input.type='checkbox';input.value=person.id;input.checked=selected.has(person.id);
      row.append(input,element('span',label(person)));
      choices.append(row);
    }
  }
  function renderRepaymentPeople(from:string,to:string){
    for(const [select,selected] of [[sender,from],[recipient,to]] as const){
      select.replaceChildren(new Option('Choose a traveler',''),...ledger!.travelers.map(person=>new Option(label(person),person.id)));
      select.value=selected;
    }
  }
  function refreshPeople(){
    if(recordingRepayment)renderRepaymentPeople(sender.value,recipient.value);
    else renderPeople(payer.value,new Set(included()));
  }
  function showForm(heading:string){
    title.closest('label')!.hidden=recordingRepayment;
    payer.closest('label')!.hidden=recordingRepayment;
    choices.closest('fieldset')!.hidden=recordingRepayment;
    get('repayment-people').hidden=!recordingRepayment;
    get('repayment-note-field').hidden=!recordingRepayment;
    get('expense-editor-title').textContent=heading;
    submit.textContent=recordingRepayment?'Save repayment':'Save expense';
    error.textContent='';
    form.hidden=false;
    updateControls();
    updateAmountFormat();
    updatePreview();
  }
  function openForm(expense?:Expense){
    if(saving||uncertainMutation||!ledger?.owner)return;
    clearForm();
    editing=expense??null;
    const selected=new Set(expense?.shares.map(share=>share.travelerId)??ledger.travelers.filter(person=>!person.archived).map(person=>person.id));
    renderPeople(expense?.payerId??'',selected);
    if(expense){
      title.value=expense.title;
      date.value=expense.paidOn;
      currencyField.value=expense.currency;
      amount.value=formatAmountInput(expense.amountMinor,expense.currency);
    }
    showForm(expense?'Correct expense':'Add expense');
    title.focus();
  }
  function openRepayment(transfer?:Transfer|Repayment){
    if(saving||uncertainMutation||!ledger?.owner)return;
    clearForm();
    recordingRepayment=true;
    renderRepaymentPeople(transfer?.fromTravelerId??'',transfer?.toTravelerId??'');
    if(transfer){
      currencyField.value=transfer.currency;
      amount.value=formatAmountInput(transfer.amountMinor,transfer.currency);
      if('id' in transfer){
        editing=transfer;
        date.value=transfer.paidOn;
        note.value=transfer.note??'';
      }
    }
    showForm(editing?'Correct repayment':'Record repayment');
    (transfer?date:sender).focus();
  }
  function startMutation(name:ExpenseMutation['name'],payload:Record<string,unknown>){
    if(!tripId||saving||uncertainMutation||!ledger?.owner||needsRefresh||needsReview)return;
    void sendMutation({name,args:{...payload,tripId,expectedRevision:ledger.revision,idempotencyKey:crypto.randomUUID()}});
  }
  async function sendMutation(mutation:ExpenseMutation){
    if(saving)return;
    const request=sequence;
    saving=true;
    updateControls();
    error.textContent='';
    try{
      await transport.mutate(mutation.name,mutation.args);
      if(sequence!==request)return;
      clearForm();
      await load();
      if(ledger&&dialog.open){
        const kind=mutation.name.endsWith('repayment')?'Repayment':'Expense';
        status.textContent=`${kind} ${mutation.name.startsWith('void_')?'voided':'saved'}.`;
      }
    }catch(cause){
      if(sequence!==request)return;
      uncertainMutation=isTemporaryReadError(cause)?mutation:null;
      needsRefresh=cause instanceof Error&&'code' in cause&&cause.code==='REVISION_CONFLICT';
      reportError(errorText(cause));
    }finally{saving=false;updateControls();}
  }
  launch.onclick=()=>{dialog.showModal();void load();};
  close.onclick=()=>dialog.close();
  refresh.onclick=()=>{void load();};
  add.onclick=()=>openForm();
  addRepayment.onclick=()=>openRepayment();
  cancel.onclick=()=>{
    if(saving||uncertainMutation)return;
    const returnFocus=recordingRepayment?addRepayment:add;
    clearForm();
    returnFocus.focus();
  };
  retry.onclick=()=>{if(uncertainMutation)void sendMutation(uncertainMutation);};
  discard.onclick=()=>{
    if(saving||!uncertainMutation)return;
    clearForm();
    void load();
  };
  amount.oninput=updatePreview;
  currencyField.onchange=()=>{updateAmountFormat();updatePreview();};
  choices.onchange=updatePreview;
  sender.onchange=updatePreview;
  recipient.onchange=updatePreview;
  form.onsubmit=event=>{
    event.preventDefault();
    if(saving||uncertainMutation)return;
    const currency=selectedCurrency();
    const amountMinor=parseAmount(currency),travelerIds=included();
    if(amountMinor===null){
      reportError(amountError(currency));
      return;
    }
    if(recordingRepayment){
      if(sender.value===recipient.value){reportError('Choose different travelers for the sender and recipient.');return;}
      const text=note.value.trim();
      const repayment={paidOn:date.value,fromTravelerId:sender.value,toTravelerId:recipient.value,currency,amountMinor,...(text?{note:text}:{})};
      startMutation('save_trip_repayment',{...(editing?{repaymentId:editing.id}:{}),repayment});
      return;
    }
    if(!travelerIds.length){reportError('Choose at least one traveler for the split.');return;}
    const expense={title:title.value,paidOn:date.value,payerId:payer.value,currency,amountMinor,travelerIds};
    startMutation('save_trip_expense',{...(editing?{expenseId:editing.id}:{}),expense});
  };
  dialog.addEventListener('cancel',event=>{if(saving)event.preventDefault();});
  dialog.addEventListener('close',()=>{
    if(dialog.open)return;
    sequence++;ledger=null;
    if(!uncertainMutation)clearForm();
    render();
    history.open=false;repaymentHistory.open=false;status.textContent='';error.textContent='';
  });
  return {update(nextTripId:string|null){
    launch.hidden=!nextTripId;
    if(nextTripId===tripId)return;
    tripId=nextTripId;sequence++;ledger=null;clearForm();render();
    if(dialog.open)dialog.close();
  }};
}
