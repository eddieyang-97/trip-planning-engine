import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DomainError, mutation, uuid } from './domain.js';
import type { Queryable } from './database.js';
import {itineraryResearch} from './itinerary-research.js';
import {activeMember} from './itinerary-sharing.js';
import {sharedItinerary} from './itinerary-public.js';
import {listDiningDecisions,diningItemSourceLinks} from './dining.js';
import {listStayDecisions,stayItemSourceLinks} from './stays.js';
import {changeTraveler,readTravelers,travelerChange,travelerIds,validateTravelers} from './itinerary-travelers.js';

const localTime=z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable();
const zone=z.string().max(80).refine(value=>{try{new Intl.DateTimeFormat('en',{timeZone:value});return true;}catch{return false;}},'Use a valid time zone').nullable();
const link=z.string().max(2000).refine(value=>{try{const u=new URL(value);return u.protocol==='https:'&&!u.username&&!u.password;}catch{return false;}},'Use an HTTPS link').nullable();
const itemFields={
  type:z.enum(['flight','accommodation','transfer','activity','restaurant','note']),title:z.string().trim().min(1).max(160),
  startDate:z.iso.date().nullable(),startTime:localTime,endDate:z.iso.date().nullable(),endTime:localTime,
  timeZone:zone,endTimeZone:zone,location:z.string().trim().max(250),url:link,
  mapLocations:z.array(z.strictObject({label:z.string().trim().min(1).max(250),latitude:z.number().finite().min(-85).max(85),longitude:z.number().finite().min(-180).max(180)})).max(2).optional(),
  travelerIds:travelerIds.optional(),
  notes:z.string().trim().max(4000),openQuestion:z.string().trim().max(1000),
  status:z.enum(['tentative','user_reported_booked']),bookingNote:z.string().trim().max(1000),
};
type Schedule={startDate:string|null;startTime:string|null;endDate:string|null;endTime:string|null;timeZone:string|null;endTimeZone:string|null};
function validateSchedule(item:Schedule,ctx:z.RefinementCtx){
  const issue=(message:string,path:string)=>ctx.addIssue({code:'custom',message,path:[path]});
  if(item.startTime&&!item.startDate)issue('A start time needs a date','startDate');
  if(item.endTime&&!item.endDate)issue('An end time needs a date','endDate');
  if(item.endDate&&!item.startDate)issue('An end date needs a start date','startDate');
  // Different zones can legitimately display an earlier local arrival; do not compare wall times across zones.
  if(item.startDate&&item.endDate&&item.timeZone===item.endTimeZone) {
    if(item.endDate<item.startDate||(item.endDate===item.startDate&&item.startTime&&item.endTime&&item.endTime<item.startTime))issue('End precedes start in the same time zone','endDate');
  }
}
export const itineraryItemSchema=z.strictObject(itemFields).superRefine((item,ctx)=>{
  validateSchedule(item,ctx);
  if(item.status==='user_reported_booked'&&!item.bookingNote)ctx.addIssue({code:'custom',message:'Record how you know this was booked',path:['bookingNote']});
  if(item.status==='tentative'&&item.bookingNote)ctx.addIssue({code:'custom',message:'Booking notes require a reported booking',path:['bookingNote']});
});
export type ItineraryItem=z.infer<typeof itineraryItemSchema>;
const edit={...mutation,tripId:uuid,expectedRevision:z.number().int().positive()};
export const itinerarySchemas={
  get_itinerary:z.strictObject({tripId:uuid,flightDecisionId:uuid.optional()}),
  add_itinerary_item:z.strictObject({...edit,item:itineraryItemSchema}),
  update_itinerary_item:z.strictObject({...edit,itemId:uuid,item:itineraryItemSchema}),
  remove_itinerary_item:z.strictObject({...edit,itemId:uuid}),
  move_itinerary_item:z.strictObject({...edit,itemId:uuid,direction:z.enum(['up','down'])}),
};
const {status:_status,bookingNote:_bookingNote,...sharedFields}=itemFields;
export const sharedItineraryItemSchema=z.strictObject(sharedFields).superRefine(validateSchedule);
// These narrower writes are web-only. They cannot submit booking status or private notes.
const editorItinerarySchemas={
  add_shared_itinerary_item:z.strictObject({...edit,item:sharedItineraryItemSchema}),
  update_shared_itinerary_item:z.strictObject({...edit,itemId:uuid,item:sharedItineraryItemSchema}),
};
export const webItinerarySchemas={
  ...editorItinerarySchemas,
  manage_trip_traveler:z.strictObject({...edit,change:travelerChange}),
};
function fail(code:string,message:string):never{throw new DomainError(code,message);}
export async function itineraryAccess(tx:Queryable,tripId:string,userId:string,write:boolean,fromWeb:boolean){
  // All edits and access changes serialize on the trip, then recheck membership.
  const trip=(await tx.query(`select * from trips where id=$1 ${write?'for update':''}`,[tripId])).rows[0];
  if(!trip)fail('FORBIDDEN_OR_NOT_FOUND','Access denied or trip not found');
  const role:'owner'|'viewer'|'editor'|undefined=trip.owner_id===userId?'owner':(await activeMember(tx,tripId,userId))?.role;
  if(!role||write&&role!=='owner'&&(!fromWeb||role!=='editor'))fail('FORBIDDEN_OR_NOT_FOUND','Access denied or trip not found');
  return {trip,role};
}
export async function dispatchItinerary(tx:Queryable,name:keyof typeof itinerarySchemas|keyof typeof webItinerarySchemas,a:any,userId:string,fromWeb=false) {
  const read=name==='get_itinerary',shared=Object.hasOwn(editorItinerarySchemas,name);
  const {trip,role}=await itineraryAccess(tx,a.tripId,userId,!read,fromWeb),owner=role==='owner';
  if(!read&&!owner&&!shared&&(name==='add_itinerary_item'||name==='update_itinerary_item'))fail('FORBIDDEN_OR_NOT_FOUND','Use the shared itinerary editor. Booking status and private notes belong to the owner.');
  if(name==='manage_trip_traveler'&&!owner)fail('FORBIDDEN_OR_NOT_FOUND','Only the trip owner can manage travelers.');
  if(read){
    const items=(await tx.query('select * from itinerary_items where trip_id=$1 and removed_at is null order by position,id',[a.tripId])).rows;
    const travelers=await readTravelers(tx,a.tripId,owner);
    if(!owner)return sharedItinerary(trip,items,role,travelers);
    const stayLinks=[...await stayItemSourceLinks(tx,a.tripId),...await diningItemSourceLinks(tx,a.tripId)];
    for(const item of items){const sourceLink=stayLinks.find(link=>link.itemId===item.id);if(sourceLink)item.sourceLink=sourceLink;}
    return {trip,role,revision:trip.itinerary_revision,items,travelers,
      history:(await tx.query('select * from itinerary_events where trip_id=$1 order by revision desc limit 50',[a.tripId])).rows,
      research:await itineraryResearch(tx,a.tripId,trip.payload.adults,a.flightDecisionId),stayResearch:await listStayDecisions(tx,a.tripId,userId),diningResearch:await listDiningDecisions(tx,a.tripId,userId)};
  }
  if(a.expectedRevision!==trip.itinerary_revision)fail('REVISION_CONFLICT','The plan changed. Reload it before saving your edit.');
  if(name==='manage_trip_traveler')return changeTraveler(tx,a.tripId,trip.itinerary_revision+1,userId,a.change);
  let before:any=null,after:any=null,itemId=a.itemId,action='';
  if(name==='add_itinerary_item'||name==='add_shared_itinerary_item') {
    const item=shared?itineraryItemSchema.parse({...a.item,status:'tentative',bookingNote:''}):a.item;
    await validateTravelers(tx,a.tripId,item.travelerIds??[]);
    const count=(await tx.query('select count(*)::int as n,coalesce(max(position),0)::int as last from itinerary_items where trip_id=$1',[a.tripId])).rows[0]!;
    if(count.n>=500)fail('BUDGET_EXCEEDED','This pilot supports 500 items per trip, including removed items.');
    itemId=randomUUID();after={payload:item,position:count.last+1};action='added';
    await tx.query('insert into itinerary_items(id,trip_id,payload,position) values($1,$2,$3,$4)',[itemId,a.tripId,JSON.stringify(item),after.position]);
  }else{
    const row=(await tx.query('select * from itinerary_items where id=$1 and trip_id=$2 and removed_at is null',[itemId,a.tripId])).rows[0];
    if(!row)fail('FORBIDDEN_OR_NOT_FOUND','Item not found in this trip');
    before={payload:row.payload,position:row.position};
    if(name==='update_itinerary_item'||name==='update_shared_itinerary_item') {
      const item=shared?itineraryItemSchema.parse({...a.item,status:row.payload.status,bookingNote:row.payload.bookingNote}):a.item;
      // Older assistant clients omit optional fields from their cached tool schema.
      // Omission preserves pins and assignments; an explicit [] clears them.
      if(!Object.hasOwn(a.item,'mapLocations')&&row.payload.mapLocations)item.mapLocations=row.payload.mapLocations;
      if(!Object.hasOwn(a.item,'travelerIds')&&row.payload.travelerIds)item.travelerIds=row.payload.travelerIds;
      await validateTravelers(tx,a.tripId,item.travelerIds??[],row.payload.travelerIds);
      action='edited';after={payload:item,position:row.position};
      await tx.query('update itinerary_items set payload=$2,updated_at=now() where id=$1',[itemId,JSON.stringify(item)]);
    }else if(name==='remove_itinerary_item') {
      action='removed';await tx.query('update itinerary_items set removed_at=now(),updated_at=now() where id=$1',[itemId]);
    }else{
      // Manual ordering only within one displayed date; changing date is an explicit edit.
      const peers=(await tx.query(`select id,position from itinerary_items where trip_id=$1 and removed_at is null
        and (payload->>'startDate') is not distinct from $2 order by position,id`,[a.tripId,row.payload.startDate])).rows;
      const index=peers.findIndex(p=>p.id===itemId),other=peers[index+(a.direction==='up'?-1:1)];
      if(!other)fail('VALIDATION_ERROR','Item is already at the edge of this day');
      action='moved';after={payload:row.payload,position:other.position,swappedWith:other.id};
      await tx.query('update itinerary_items set position=$2,updated_at=now() where id=$1',[itemId,other.position]);
      await tx.query('update itinerary_items set position=$2,updated_at=now() where id=$1',[other.id,row.position]);
    }
  }
  const revision=trip.itinerary_revision+1;
  await tx.query('insert into itinerary_events(id,trip_id,item_id,actor_id,action,before_payload,after_payload,revision) values($1,$2,$3,$4,$5,$6,$7,$8)',
    [randomUUID(),a.tripId,itemId,userId,action,before?JSON.stringify(before):null,after?JSON.stringify(after):null,revision]);
  await tx.query('update trips set itinerary_revision=$2 where id=$1',[a.tripId,revision]);
  return {itemId,revision,supplierTransactionMade:false,...(after?{mapLocationCount:after.payload.mapLocations?.length??0}:{})};
}
