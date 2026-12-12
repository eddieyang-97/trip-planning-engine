import type {ComparisonKind,ComparisonStatus} from './comparison-discovery.js';

// Keep phone navigation compact while retaining the same controls on desktop.
export function configureItineraryChrome(){
  const $=<T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T;
  const phone=matchMedia('(max-width:700px)'),switcher=$<HTMLDetailsElement>('trip-switcher'),more=$<HTMLDetailsElement>('plan-more'),research=$<HTMLDetailsElement>('research-panel'),tripActions=$<HTMLDetailsElement>('trip-actions');
  let tripId:string|null=null, allowed=false, activeFlights=false, override:boolean|null=null;
  const toggle=$('toggle-research');
  const comparisons:Partial<Record<ComparisonKind,ComparisonStatus>>={};
  function visibility(){
    const labels=[activeFlights&&'Flights',comparisons.stay?.active&&'Stays',comparisons.dining?.active&&'Dining'].filter(Boolean);
    const attention=comparisons.stay?.attention||comparisons.dining?.attention;
    const active=labels.length>0;
    if(active&&override===true)override=null;
    $('research-summary').textContent=labels.join(' · ')||(attention==='archived'?'Archived research':attention?'Load error':'Add options');
    const visible=allowed&&(override??(active||!!attention));
    research.hidden=!visible;toggle.hidden=!allowed;toggle.textContent=visible?'Hide research':'Show research';toggle.setAttribute('aria-expanded',String(visible));
  }
  toggle.addEventListener('click',()=>{override=research.hidden===true;visibility();if(!research.hidden){research.open=true;research.querySelector<HTMLElement>('summary')!.focus();}});
  function researchLinked(){const params=new URL(location.href).searchParams;return params.get('trip')===tripId&&['stay','dining','flight'].some(kind=>params.has(kind));}
  function researchDefault(){return !phone.matches||researchLinked();}
  function defaults(){switcher.open=!phone.matches;more.open=!phone.matches;tripActions.open=phone.matches;research.open=researchDefault();}
  defaults();phone.addEventListener('change',defaults);
  $('trip-list').addEventListener('click',event=>{if(phone.matches&&(event.target as HTMLElement).closest('.trip-choice'))switcher.open=false;});
  more.addEventListener('click',event=>{
    // Action handlers can disable their button before this click bubbles here.
    if(!phone.matches||!(event.target as HTMLElement).closest('button'))return;
    more.open=false;
    const returnFocus=()=>{if(phone.matches&&more.getClientRects().length)more.querySelector<HTMLElement>('summary')!.focus();};
    const dialog=document.querySelector<HTMLDialogElement>('dialog[open]');
    if(dialog)dialog.addEventListener('close',returnFocus,{once:true});else returnFocus();
  });
  document.addEventListener('click',event=>{if(phone.matches&&!more.contains(event.target as Node))more.open=false;});
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&phone.matches&&more.open){more.open=false;more.querySelector<HTMLElement>('summary')!.focus();}});
  function reportComparison(kind:ComparisonKind,status:ComparisonStatus){
    comparisons[kind]=status;
    if(status.attention)research.open=true;
    visibility();
  }
  return {reportComparison,update(next:{tripId:string|null;tripCount:number;status:string;researchAllowed:boolean;activeFlights:boolean;switching:boolean}){
    if(tripId!==next.tripId){tripId=next.tripId;override=null;research.open=researchDefault();if(phone.matches)more.open=false;}
    switcher.hidden=!next.switching;
    $('trip-switcher-count').textContent=`${next.tripCount} ${next.status==='all'?'total':next.status}`;
    allowed=next.researchAllowed;activeFlights=next.activeFlights;visibility();
  }};
}
