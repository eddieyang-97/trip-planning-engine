import {isTemporaryReadError} from './itinerary-read-response.js';

type Details = {name:string;destination:string;startDate:string;endDate:string;adults:number};
type HeaderField = 'startDate'|'adults';
type Trip = {id:string;payload:Details;lifecycle_revision?:number};
type Snapshot = Details & {tripId:string;expectedRevision:number};
type Request = Omit<Snapshot,'startDate'|'endDate'|'adults'> & Partial<Pick<Details,'startDate'|'endDate'|'adults'>> & {idempotencyKey:string};

export function configureTripDetails(options:{
  read:(tripId:string)=>Promise<Trip|null>;
  save:(request:Request)=>Promise<{unchanged:boolean}>;
  reload:(tripId:string)=>Promise<boolean>;
  message:(text:string)=>void;
}){
  // The itinerary can load markup and its script from different releases.
  if(!document.getElementById('trip-details-dialog'))return;
  const $=<T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T;
  const open=$<HTMLButtonElement>('edit-trip-details'),dialog=$<HTMLDialogElement>('trip-details-dialog');
  const form=$<HTMLFormElement>('trip-details-form'),name=$<HTMLInputElement>('trip-details-name');
  const destination=$<HTMLInputElement>('trip-details-destination'),error=$('trip-details-error');
  const dates=document.getElementById('trip-details-dates');
  const startDate=dates?.querySelector<HTMLInputElement>('#trip-details-start')??null;
  const endDate=dates?.querySelector<HTMLInputElement>('#trip-details-end')??null;
  const adults=document.querySelector<HTMLInputElement>('#trip-details-adults');
  const currentDates=document.getElementById('trip-details-current-dates');
  const currentAdults=document.getElementById('trip-details-current-adults');
  const headerFields={startDate,adults};
  const save=$<HTMLButtonElement>('trip-details-save'),cancel=$<HTMLButtonElement>('trip-details-cancel');
  const refresh=$<HTMLButtonElement>('trip-details-refresh'),current=$('trip-details-current');
  const currentName=$('trip-details-current-name'),currentDestination=$('trip-details-current-destination');
  let snapshot:Snapshot|null=null;
  let edit:{base:Snapshot;pending?:Request;reviewRequired:boolean;busy:boolean}|null=null;

  function snapshotOf(trip:Trip|null):Snapshot|null{
    if(!trip||trip.lifecycle_revision===undefined)return null;
    const {name,destination,startDate,endDate,adults}=trip.payload;
    return {tripId:trip.id,expectedRevision:trip.lifecycle_revision,name,destination,startDate,endDate,adults};
  }
  function controls(){
    name.disabled=destination.disabled=!!(edit?.busy||edit?.pending);
    // Older bundles leave the required date inputs inactive, so their form can still submit.
    if(dates)dates.hidden=!edit;
    for(const field of [startDate,endDate])if(field)field.disabled=!edit||name.disabled;
    if(adults)adults.disabled=name.disabled;
    save.disabled=!!(edit?.busy||edit?.reviewRequired);
    cancel.disabled=refresh.disabled=!!edit?.busy;
    refresh.hidden=!edit?.reviewRequired;
    save.textContent=edit?.pending?'Retry save':'Save changes';
  }
  function dismiss(){
    edit=null;
    dialog.close();
    form.reset();
    error.textContent=currentName.textContent=currentDestination.textContent='';
    if(currentDates)currentDates.textContent='';
    if(currentAdults)currentAdults.textContent='';
    current.hidden=true;
    controls();
  }
  function unavailable(){
    snapshot=null;
    open.hidden=true;
    dismiss();
    options.message('This trip is unavailable. Refresh to see your trips.');
  }
  function denied(cause:unknown){
    return cause instanceof Error&&('code' in cause&&cause.code==='FORBIDDEN_OR_NOT_FOUND'||
      'status' in cause&&[403,404].includes(Number(cause.status)));
  }

  function openEditor(field:HTMLInputElement|null=name){
    if(!snapshot)return;
    edit={base:snapshot,reviewRequired:false,busy:false};
    name.value=snapshot.name;
    destination.value=snapshot.destination;
    if(startDate)startDate.value=snapshot.startDate;
    if(endDate)endDate.value=snapshot.endDate;
    if(adults)adults.value=String(snapshot.adults);
    controls();
    dialog.showModal();
    field?.focus();
  }
  open.onclick=()=>openEditor();
  cancel.onclick=dismiss;
  dialog.oncancel=event=>{event.preventDefault();if(!edit?.busy)dismiss();};

  refresh.onclick=async()=>{
    const draft=edit;
    if(!draft||draft.busy)return;
    draft.busy=true;controls();
    try{
      const latest=snapshotOf(await options.read(draft.base.tripId));
      if(edit!==draft)return;
      if(!latest){unavailable();return;}
      if(name.value===draft.base.name)name.value=latest.name;
      if(destination.value===draft.base.destination)destination.value=latest.destination;
      if(startDate?.value===draft.base.startDate)startDate.value=latest.startDate;
      if(endDate?.value===draft.base.endDate)endDate.value=latest.endDate;
      if(adults&&adults.valueAsNumber===draft.base.adults)adults.value=String(latest.adults);
      draft.base=snapshot=latest;
      draft.reviewRequired=false;
      currentName.textContent=latest.name;
      currentDestination.textContent=latest.destination;
      if(currentDates)currentDates.textContent=`Saved dates ${latest.startDate} to ${latest.endDate}`;
      if(currentAdults)currentAdults.textContent=String(latest.adults);
      current.hidden=false;
      error.textContent='Review your draft against the saved details before saving again.';
    }catch(cause){
      if(edit!==draft)return;
      if(denied(cause))unavailable();
      else error.textContent='Couldn’t load the current trip details. Try again.';
    }finally{draft.busy=false;controls();}
  };

  form.onsubmit=async event=>{
    event.preventDefault();
    const draft=edit;
    if(!draft||draft.busy||draft.reviewRequired)return;
    const {tripId,expectedRevision}=draft.base;
    const request=draft.pending??{tripId,expectedRevision,name:name.value.trim(),destination:destination.value.trim(),
      ...(startDate&&startDate.value!==draft.base.startDate?{startDate:startDate.value}:{}),
      ...(endDate&&endDate.value!==draft.base.endDate?{endDate:endDate.value}:{}),
      ...(adults&&adults.valueAsNumber!==draft.base.adults?{adults:adults.valueAsNumber}:{}),idempotencyKey:crypto.randomUUID()};
    if(!request.name||!request.destination){error.textContent='Enter a trip name and destination.';return;}
    if((request.endDate??draft.base.endDate)<(request.startDate??draft.base.startDate)){
      error.textContent='End date must be on or after the start date.';endDate?.focus();return;
    }
    if(request.adults!==undefined&&(!Number.isInteger(request.adults)||request.adults<1||request.adults>10)){
      error.textContent='Enter a whole number of adults from 1 to 10.';return;
    }
    draft.busy=true;error.textContent='';controls();
    try{
      const result=await options.save(request);
      if(edit!==draft)return;
      const refreshed=await options.reload(request.tripId).catch(()=>false);
      if(edit!==draft)return;
      dismiss();
      options.message(refreshed?(result.unchanged?'Trip details are unchanged.':'Trip details saved.'):'Trip details saved. Refresh to see the latest values.');
    }catch(cause){
      if(edit!==draft)return;
      if(denied(cause)){unavailable();return;}
      draft.pending=isTemporaryReadError(cause)?request:undefined;
      draft.reviewRequired=cause instanceof Error&&'code' in cause&&cause.code==='REVISION_CONFLICT';
      current.hidden=true;
      error.textContent=draft.pending?'The save could not be confirmed. Retry to check the same save.':
        cause instanceof Error?cause.message:'Couldn’t save trip details.';
    }finally{draft.busy=false;controls();}
  };

  return {
    canEdit(field:HeaderField){return !!snapshot&&!!headerFields[field];},
    open(field:HeaderField){openEditor(headerFields[field]);},
    update(trip:Trip|null){
      const next=snapshotOf(trip);
      if(snapshot?.tripId!==next?.tripId)dismiss();
      snapshot=next;
      open.hidden=!next;
    },
  };
}
