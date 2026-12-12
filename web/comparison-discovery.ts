export type ComparisonKind='stay'|'dining';
export type ComparisonStatus={active:boolean;attention:'archived'|'error'|null};
export type ComparisonEntry={id:string;title:string;revision:number;archived_at:string|null;partySize?:{decisionAdults:number}};
type Comparison={decision:ComparisonEntry&{trip_id:string};criteria:{adults:number}};
export type ComparisonOptions={
  api:(name:string,args:unknown)=>Promise<any>;
  mutate:(name:string,args:Record<string,unknown>)=>Promise<any>;
  reload:(tripId:string)=>Promise<void>;
  message:(text:string)=>void;
  report:(kind:ComparisonKind,status:ComparisonStatus)=>void;
};

export function comparisonDiscovery<T extends Comparison>(kind:ComparisonKind,options:ComparisonOptions,
  root:HTMLElement,details:HTMLDetailsElement,chooser:HTMLSelectElement,error:HTMLElement,
  display:(entries:ComparisonEntry[],value:T|null)=>void){
  const label=kind==='stay'?'lodging':'dining';
  let tripId:string|null=null,ticket=0,selected:string|null=null,direct:string|null=null;
  let entries:ComparisonEntry[]=[];

  // Mark a known active selection on this history entry only. Reloading it
  // after an external archive differs from following the same URL afresh.
  function link(id:string|null){
    const url=new URL(location.href);
    if(!tripId||url.searchParams.get('trip')!==tripId)return;
    if(id)url.searchParams.set(kind,id);else url.searchParams.delete(kind);
    history.replaceState({...history.state,[kind]:id},'',url);
  }
  function start(id:string){
    tripId=id;
    const params=new URL(location.href).searchParams;
    selected=params.get('trip')===id?params.get(kind):null;
    direct=history.state?.[kind]===selected?null:selected;
    details.open=!!selected;
  }
  function reset(){
    ticket++;tripId=selected=direct=null;entries=[];
    error.textContent='';show(null);
  }
  function show(value:T|null,failed=false){
    const active=entries.length>0;
    const attention=failed?'error':value?.decision.archived_at?'archived':null;
    root.hidden=!active&&!attention;
    if(root.hidden)details.open=false;
    if(failed)details.open=true;
    display(entries,value);
    options.report(kind,{active,attention});
  }
  async function discover(choice?:string){
    if(!tripId)return;
    let archiveChanged=false;
    const read=++ticket;
    if(choice){
      selected=choice;direct=null;
      display(entries,null);
      chooser.value=choice;
    }
    error.textContent=`Loading ${label} comparisons…`;
    try{
      const result:{decisions:ComparisonEntry[];truncated:boolean}=await options.api(`list_${kind}_decisions`,{tripId});
      if(read!==ticket)return;
      entries=result.decisions.filter(entry=>!entry.archived_at);
      // Only an incoming link may inspect archived evidence. A truncated
      // list can also omit an active selection, so check its detail first.
      if(entries.some(entry=>entry.id===selected))direct=null;
      else if(selected&&!direct&&!result.truncated){
        selected=null;
        link(null);
      }
      selected??=entries[0]?.id??null;
      display(entries,null);
      let comparison:T|null=null;
      while(selected){
        const value:T=await options.api(`get_${kind}_decision`,{decisionId:selected});
        if(read!==ticket)return;
        if(value.decision.trip_id!==tripId)throw Error('This comparison belongs to a different trip. Open its original trip link.');
        if(value.decision.archived_at){
          // Archive can also race the list read or a selector change.
          entries=entries.filter(entry=>entry.id!==selected);
          if(direct!==selected){
            archiveChanged=true;
            link(null);
            selected=entries[0]?.id??null;
            continue;
          }
        }else{
          direct=null;
          if(!entries.some(entry=>entry.id===selected))entries.push({...value.decision,partySize:{decisionAdults:value.criteria.adults}});
          if(details.open||choice||new URL(location.href).searchParams.has(kind))link(selected);
        }
        comparison=value;
        break;
      }
      show(comparison);
      error.textContent=result.truncated?`Showing the first ${label} comparisons. Open a direct comparison link to retrieve another.`:'';
    }catch(e){
      if(read!==ticket)return;
      error.textContent=e instanceof Error?e.message:`Unable to load ${label} research. Try again.`;
      show(null,true);
    }
    return archiveChanged;
  }
  // Standalone changes (e.g. choosing a comparison) have no enclosing plan load.
  async function refresh(choice?:string){
    if(await discover(choice))refreshPlan();
  }
  // Refresh the archive count and restore controls along with the comparison.
  function refreshPlan(){
    if(tripId)void options.reload(tripId).catch(()=>{ /* loadPlan presents recovery */ });
  }
  details.ontoggle=()=>{if(details.open&&selected&&!direct)link(selected);};
  chooser.onchange=()=>void refresh(chooser.value);
  return {start,reset,discover,refresh,refreshPlan};
}
