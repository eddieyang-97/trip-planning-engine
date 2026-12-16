import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonical, criteriaSchema, DomainError, evaluate, externalFlightEvidence, externalFlightOfferSchema, identity, mutation, offerSchema, userReportedFlightOfferSchema,
  tripInput, uuid, normalizeOfferTimes, type Actor, type Criteria, type ExternalFlightEvidence, type FlightEvidence, type Permission, type Provenance } from './domain.js';
import type { Database, Queryable } from './database.js';
import type { FlightProvider } from './providers.js';
import { dispatchPolicy, policySchemas, policyReferencesSchema, readPolicyReferences } from './policies.js';
import { dispatchItinerary, itinerarySchemas,webItinerarySchemas,itineraryAccess } from './itinerary.js';
import {queueLiveSearch} from './live-search.js';
import {projectLiveCoverage} from './live-coverage.js';
import {dispatchSharing,sharingSchemas} from './itinerary-sharing.js';
import {dispatchComments,commentSchemas} from './itinerary-comments.js';
import {dispatchLifecycle,lifecycleSchemas,lockDecisionTrip} from './trip-lifecycle.js';
import {activeMember} from './itinerary-sharing.js';
import {listTrips,moveTrip,tripListSchemas} from './trip-list.js';
import {dispatchExpense,expenseSchemas,mcpExpenseSchemas} from './trip-expenses.js';
import {expenseCurrencies} from './expense-split.js';

import {decisionLifecycleSchemas,changeDecisionArchive,decisionPartySize} from './decision-lifecycle.js';
import {diningSchemas,diningReads} from './dining-domain.js';
import {dispatchDining,ownedDining,readDiningDecision,readDiningSummary} from './dining.js';
import {staySchemas,stayReads} from './stay-domain.js';
import {dispatchStay,ownedStay,readStayDecision,readStaySummary} from './stays.js';

const edit = { ...mutation, decisionId: uuid, expectedRevision: z.number().int().positive() };
export const schemas = {
  ...staySchemas,
  ...diningSchemas,
  ...lifecycleSchemas,
  ...decisionLifecycleSchemas,
  ...itinerarySchemas,
  ...webItinerarySchemas,
  ...expenseSchemas,
  ...sharingSchemas,
  ...commentSchemas,
  ...policySchemas,
  ...tripListSchemas,
  create_trip: tripInput,
  get_trip: z.strictObject({ tripId: uuid }),
  get_decision: z.strictObject({ decisionId: uuid, limit: z.number().int().min(1).max(50).default(20), offset: z.number().int().min(0).default(0) }),
  create_decision: z.strictObject({ ...mutation, tripId: uuid, title: z.string().min(1).max(120), criteria: criteriaSchema }),
  update_decision_criteria: z.strictObject({ ...edit, criteria: criteriaSchema }),
  start_search: z.strictObject({ ...edit, criteriaVersion: z.number().int().positive(), provider: z.enum(['fixture', 'live']) }),
  get_search_run: z.strictObject({ runId: uuid }),
  save_candidate: z.strictObject({ ...edit, offer: userReportedFlightOfferSchema }),
  save_external_flight_offer: z.strictObject({ ...edit, offer: externalFlightOfferSchema }),
  compare_candidates: z.strictObject({ decisionId: uuid, observationIds: z.array(uuid).min(1).max(20), criteriaVersion: z.number().int().positive(), policyReferences: policyReferencesSchema }),
  compare_search_runs: z.strictObject({ previousRunId: uuid, currentRunId: uuid }),
  set_candidate_disposition: z.strictObject({ ...edit, candidateId: uuid, disposition: z.enum(['neutral', 'saved', 'rejected']) }),
  select_candidate: z.strictObject({ ...edit, observationId: uuid, rationale: z.string().min(1).max(2000), acknowledgeConditional: z.boolean().default(false), policyReferences: policyReferencesSchema }),
  record_booking: z.strictObject({ ...edit, selectionId: uuid, bookedAt: z.iso.datetime({ offset: true }), note: z.string().min(1).max(1000) }),
};
export type ToolName = keyof typeof schemas;
const reads = new Set<ToolName>(['get_trip_expenses',...diningReads,...stayReads,'list_decisions','list_itinerary_comments','get_itinerary_invite','list_itinerary_access','get_itinerary','list_policy_notes', 'get_policy_note', 'list_trips', 'get_trip', 'get_decision', 'get_search_run', 'compare_candidates', 'compare_search_runs']);
export const isRead = (name: ToolName) => reads.has(name);
function fail(code: string, message: string): never { throw new DomainError(code, message); }

async function grant(tx: Queryable, actor: Actor, permissions: Permission[]) {
  const result = await tx.query('select permissions from client_grants where owner_id=$1 and client_id=$2 and revoked_at is null', [actor.userId, actor.clientId]);
  const allowed:Permission[]=result.rows[0]?.permissions??[];
  if (actor.grantVersion) {
    const version = await tx.query('select grant_version from oauth_connections where owner_id=$1 and client_id=$2', [actor.userId, actor.clientId]);
    if (version.rows[0]?.grant_version !== actor.grantVersion) fail('FORBIDDEN_OR_NOT_FOUND', 'Access denied or resource not found');
  }
  for(const permission of permissions){
    if(allowed.includes(permission))continue;
    if(permission==='expenses')fail('EXPENSE_ACCESS_REQUIRED','Approve trip expense access when reconnecting your assistant.');
    fail('FORBIDDEN_OR_NOT_FOUND', 'Access denied or resource not found');
  }
}
async function ownedTrip(tx: Queryable, actor: Actor, tripId: string) {
  const result = await tx.query('select * from trips where id=$1 and owner_id=$2', [tripId, actor.userId]);
  return result.rows[0] ?? fail('FORBIDDEN_OR_NOT_FOUND', 'Access denied or resource not found');
}
async function ownedDecision(tx: Queryable, actor: Actor, id: string, lock = false) {
  const result = await tx.query(`select d.*,(t.payload->>'adults')::int as trip_adults from decisions d join trips t on t.id=d.trip_id
    where d.id=$1 and t.owner_id=$2 ${lock ? 'for update of d' : ''}`, [id, actor.userId]);
  return result.rows[0] ?? fail('FORBIDDEN_OR_NOT_FOUND', 'Access denied or resource not found');
}
async function criteria(tx: Queryable, decisionId: string, version?: number): Promise<{ version: number; payload: Criteria }> {
  const result = await tx.query(`select * from criteria_versions where decision_id=$1
    ${version ? 'and version=$2' : ''} order by version desc limit 1`, version ? [decisionId, version] : [decisionId]);
  return result.rows[0] as { version: number; payload: Criteria } ?? fail('FORBIDDEN_OR_NOT_FOUND', 'Criteria not found');
}
// Called only after ownership is checked, within the caller's read snapshot.
// At most one active selection; its immutable evidence must not depend on observation pagination.
async function currentSelections(tx: Queryable, actor: Actor, decisionId: string, activeVersion: number) {
  const selections = (await tx.query('select * from selections where decision_id=$1 and superseded_at is null', [decisionId])).rows;
  for (const selection of selections) {
    const original = await criteria(tx, decisionId, selection.criteria_version);
    selection.criteria = { version: original.version, payload: original.payload };
    selection.criteriaChanged = selection.criteria_version !== activeVersion;
    selection.observation = (await tx.query(`select o.*,c.disposition from observations o join candidates c on c.id=o.candidate_id
      where o.id=$1 and o.decision_id=$2`, [selection.observation_id, decisionId])).rows[0];
    const refs = (await tx.query('select note_id as "noteId",version from selection_policy_notes where selection_id=$1 order by note_id', [selection.id])).rows;
    selection.policyNotes = await readPolicyReferences(tx, actor.userId, refs as {noteId:string;version:number}[]);
  }
  return selections;
}
export async function saveOffer(tx: Queryable, decisionId: string, offer: FlightEvidence, provenance: Provenance, runId: string | null, createdBy: string | null = null) {
  const trip=await lockDecisionTrip(tx,decisionId);if(!trip)fail('FORBIDDEN_OR_NOT_FOUND','This trip is unavailable.');
  if(provenance!=='assistant_sourced_unverified')
    await tx.query('update trips set lifecycle_revision=lifecycle_revision+1 where id=$1',[trip.id]);
  // Serialize candidate identity reconciliation, including worker writes, within this decision.
  await tx.query('select id from decisions where id=$1 for update',[decisionId]);
  const normalizedIdentity=identity(offer);
  const key = 'airport-local-v2:'+createHash('sha256').update(normalizedIdentity).digest('hex');
  if(!(await tx.query('select id from candidates where decision_id=$1 and identity_key=$2',[decisionId,key])).rows.length) {
    // Catalogue expansion can also change a former v2 unresolved-zone key. Reconcile
    // against immutable evidence before inserting, under the same decision lock.
    const legacy=(await tx.query(`select c.id,o.payload from candidates c join observations o on o.candidate_id=c.id
      where c.decision_id=$1 and c.identity_key<>$2`,[decisionId,key])).rows;
    const identities=new Map<string,Set<string>>();
    for(const row of legacy){const values=identities.get(row.id)??new Set<string>();values.add(identity(row.payload));identities.set(row.id,values);}
    const matches=[...identities].filter(([,values])=>values.has(normalizedIdentity));
    if(matches.length>1||matches.some(([,values])=>values.size>1))fail('IDENTITY_REVIEW_REQUIRED','Legacy flight identities are ambiguous; review saved candidates before adding another observation');
    // Keep the candidate ID, dispositions, observations, selections and booking links intact.
    if(matches[0])await tx.query('update candidates set identity_key=$2 where id=$1',[matches[0][0],key]);
  }
  await tx.query('insert into candidates(id,decision_id,identity_key) values($1,$2,$3) on conflict(decision_id,identity_key) do nothing', [randomUUID(), decisionId, key]);
  const candidateId = (await tx.query('select id from candidates where decision_id=$1 and identity_key=$2', [decisionId, key])).rows[0]!.id;
  const payload=JSON.stringify(normalizeOfferTimes(offer));
  if(provenance==='assistant_sourced_unverified'){
    const equivalent=(await tx.query(`select id from observations where candidate_id=$1 and provenance=$2 and payload=$3::jsonb
      order by created_at,id limit 1`,[candidateId,provenance,payload])).rows[0];
    if(equivalent)return {candidateId,observationId:equivalent.id,provenance,reusedObservation:true};
  }
  const observationId = randomUUID();
  await tx.query('insert into observations(id,decision_id,candidate_id,run_id,provenance,payload,created_by) values($1,$2,$3,$4,$5,$6,$7)',
    [observationId, decisionId, candidateId, runId, provenance, payload, createdBy]);
  return { candidateId, observationId, provenance };
}

function validateReportedFlight(offer:ExternalFlightEvidence,criteria:Criteria){
  const conflicts=evaluate(offer,criteria).checks.filter(({constraint,verdict})=>verdict==='fail'
    && (['route','dates','stops','departure_cutoff','observation_time'].includes(constraint)
      || (constraint==='party'&&!offer.external.report)));
  if(conflicts.length)fail('VALIDATION_ERROR',`Offer conflicts with this decision or observation timestamp (${conflicts.map(check=>check.constraint).join(', ')})`);
}

export class Core {
  constructor(readonly db: Database, readonly fixtureEnabled: boolean,readonly liveEnabled=false) {}
  async call(name: ToolName, input: unknown, actor: Actor): Promise<Record<string, any>> {
    // Existing assistant write grants do not authorize sharing with other accounts.
    // Invitation management stays on the directly authenticated web surface for this MVP.
    if(Object.hasOwn(sharingSchemas,name)||Object.hasOwn(webItinerarySchemas,name))fail('FORBIDDEN_OR_NOT_FOUND','Manage shared itineraries in the web app with your travel account.');
    if(name==='get_trip_expenses'){
      const args=mcpExpenseSchemas.get_trip_expenses.parse(input);
      const ledger=await this.execute(name,{...args,repaymentAware:true},actor,true);
      return {...ledger,currencyMinorUnits:expenseCurrencies};
    }
    if(name==='void_trip_expense'||name==='void_trip_repayment'){
      // Confirmation is checked at the MCP boundary. Keep the mutation fingerprint shared with the web.
      const {confirmed,...args}=mcpExpenseSchemas[name].parse(input);
      return this.execute(name,args,actor,true);
    }
    return this.execute(name,input,actor,true);
  }
  // Server-only entry point after direct-session authentication. Never exposed as an MCP argument.
  async callFromWeb(name:ToolName,input:unknown,verifiedUserId:string):Promise<Record<string,any>> {
    if(!['create_trip',...Object.keys(tripListSchemas),...Object.keys(staySchemas),...Object.keys(diningSchemas),...Object.keys(decisionLifecycleSchemas),...Object.keys(lifecycleSchemas),...Object.keys(itinerarySchemas),...Object.keys(webItinerarySchemas),...Object.keys(expenseSchemas),...Object.keys(sharingSchemas),...Object.keys(commentSchemas)].includes(name))fail('FORBIDDEN_OR_NOT_FOUND','Operation unavailable on this web surface');
    return this.execute(name,input,{userId:uuid.parse(verifiedUserId),clientId:'direct-web-session'},false);
  }
  private async execute(name:ToolName,input:unknown,actor:Actor,checkGrant:boolean):Promise<Record<string,any>> {
    const args = schemas[name].parse(input) as any;
    return this.db.transaction(async tx => {
      if(checkGrant){
        const permissions:Permission[]=[isRead(name)?'read':'write'];
        if(name==='start_search')permissions.push('search');
        if(name==='manage_trip_traveler'||Object.hasOwn(expenseSchemas,name))permissions.push('expenses');
        await grant(tx,actor,permissions);
      }
      const work = () => this.dispatch(tx, name, args, actor,!checkGrant);
      if (isRead(name)) return work();
      // Live admission and worker claim use this order: admission lock, trip, child.
      if(name==='start_search')await tx.query('select pg_advisory_xact_lock(781349, 2)');
      let scopedTrip:any;
      let tripId=args.tripId as string|undefined;
      if(name==='accept_itinerary_invite')tripId=(await tx.query('select trip_id from itinerary_invites where token_hash=$1',[createHash('sha256').update(args.token).digest('hex')])).rows[0]?.trip_id;
      if(args.decisionId){scopedTrip=await lockDecisionTrip(tx,args.decisionId);if(!scopedTrip)fail('FORBIDDEN_OR_NOT_FOUND','This trip is unavailable.');tripId=scopedTrip.id;}
      else if(tripId)scopedTrip=(await tx.query('select * from trips where id=$1 for update',[tripId])).rows[0];
      const hash = createHash('sha256').update(canonical(args)).digest('hex');
      const inserted = await tx.query(`insert into mutation_requests(owner_id,operation,key,request_hash)
        values($1,$2,$3,$4) on conflict do nothing returning key`, [actor.userId, name, args.idempotencyKey, hash]);
      if (!inserted.rows.length) {
        const old = (await tx.query('select * from mutation_requests where owner_id=$1 and operation=$2 and key=$3', [actor.userId, name, args.idempotencyKey])).rows[0]!;
        if (old.request_hash !== hash) fail('IDEMPOTENCY_CONFLICT', 'Key was already used with different inputs');
        const oldTrip=old.trip_id??old.response?.tripId;
        if(oldTrip&&(await tx.query('select trip_id from trip_deletions where trip_id=$1',[oldTrip])).rows.length){
          if(name==='delete_trip'&&old.response?.deleted)return old.response;
          fail('FORBIDDEN_OR_NOT_FOUND','This trip was permanently deleted.');
        }
        if(tripId&&!scopedTrip)fail('FORBIDDEN_OR_NOT_FOUND','This trip is unavailable.');
        if(name==='leave_trip'){
          if(await activeMember(tx,tripId!,actor.userId))fail('REVISION_CONFLICT','You have joined this trip again. Review it before leaving.');
          return old.response;
        }
        if(Object.hasOwn(lifecycleSchemas,name)){
          if(scopedTrip?.owner_id!==actor.userId&&!(name==='prepare_trip_action'&&args.action==='leave'&&await activeMember(tx,tripId!,actor.userId)))fail('FORBIDDEN_OR_NOT_FOUND','This trip action is unavailable.');
          if((name==='archive_trip'||name==='restore_trip')&&!!scopedTrip.archived_at!==(name==='archive_trip'))fail('REVISION_CONFLICT','The trip status changed after this request. Refresh it.');
        }
        if(Object.hasOwn(diningSchemas,name)){
          if(args.decisionId)await ownedDining(tx,args.decisionId,actor.userId);else await ownedTrip(tx,actor,args.tripId);
          if(name==='commit_dining_selection'&&old.response?.itemId){const item=(await tx.query('select removed_at from itinerary_items where id=$1',[old.response.itemId])).rows[0];if(!item||item.removed_at)fail('REVISION_CONFLICT','This selected meal item was removed. Review the plan; retrying cannot restore it.');}
        }
        if(Object.hasOwn(staySchemas,name)){
          if(args.decisionId)await ownedStay(tx,args.decisionId,actor.userId);
          else await ownedTrip(tx,actor,args.tripId);
          if(name==='commit_stay_selection'&&old.response?.itemId){
            const item=(await tx.query('select removed_at from itinerary_items where id=$1',[old.response.itemId])).rows[0];
            if(!item||item.removed_at)fail('REVISION_CONFLICT','This selected stay item was removed. Review the plan; retrying cannot restore it.');
          }
        }
        if(Object.hasOwn(decisionLifecycleSchemas,name)){
          const decision=await ownedDecision(tx,actor,args.decisionId,true);
          if(!!decision.archived_at!==(name==='archive_decision')||decision.revision!==old.response?.revision)fail('REVISION_CONFLICT','The decision changed after this request. Reload it.');
        }
        // Recheck invitation state on retries: a cached acceptance never overrides revocation.
        if(name==='accept_itinerary_invite')return work();
        if(Object.hasOwn(expenseSchemas,name)&&scopedTrip?.owner_id!==actor.userId)fail('FORBIDDEN_OR_NOT_FOUND','Only the trip owner can manage expenses.');
        if(name==='manage_trip_traveler'&&scopedTrip?.owner_id!==actor.userId)fail('FORBIDDEN_OR_NOT_FOUND','Only the trip owner can manage travelers.');
        if(Object.hasOwn(itinerarySchemas,name)||Object.hasOwn(webItinerarySchemas,name)||Object.hasOwn(commentSchemas,name))await itineraryAccess(tx,args.tripId,actor.userId,true,!checkGrant);
        return old.response;
      }
      const result = await work();
      if(tripId&&scopedTrip&&name!=='prepare_trip_action'&&name!=='delete_trip'&&
        !(name==='update_trip'&&result.unchanged)&&!(name==='save_external_flight_offer'&&result.reusedObservation)){
        result.lifecycleRevision=(await tx.query('update trips set lifecycle_revision=lifecycle_revision+1 where id=$1 returning lifecycle_revision',[tripId])).rows[0]!.lifecycle_revision;
      }
      await tx.query('update mutation_requests set trip_id=$4 where owner_id=$1 and operation=$2 and key=$3',[actor.userId,name,args.idempotencyKey,tripId??(name==='create_trip'?result.tripId:null)]);
      // Invitation credentials are shown once and only their hash is stored. Lost responses
      // require revoking/recreating the invite, rather than retaining a reusable raw secret.
      const cached=name==='prepare_trip_action'?{confirmationAvailable:false,tripId:args.tripId}:name==='create_itinerary_invite'||name==='create_itinerary_view_link'?{...result,token:undefined,linkAvailable:false}:result;
      await tx.query('update mutation_requests set response=$4 where owner_id=$1 and operation=$2 and key=$3', [actor.userId, name, args.idempotencyKey, JSON.stringify(cached)]);
      return result;
    },{readOnly:isRead(name)});
  }
  private async run(tx: Queryable, actor: Actor, id: string): Promise<Record<string, any> & { observations: Record<string, any>[] }> {
    const row = (await tx.query(`select r.*,d.archived_at as decision_archived_at from search_runs r join decisions d on r.decision_id=d.id
      join trips t on d.trip_id=t.id where r.id=$1 and t.owner_id=$2`, [id, actor.userId])).rows[0];
    if (!row) fail('FORBIDDEN_OR_NOT_FOUND', 'Access denied or resource not found');
    const observations = (await tx.query('select o.*,c.disposition from observations o join candidates c on c.id=o.candidate_id where o.run_id=$1 order by o.id', [id])).rows;
    const attempts=(await tx.query('select attempt,stage,status,reserved_at,finished_at,diagnostic from provider_attempts where run_id=$1 order by attempt',[id])).rows;
    const coverage=projectLiveCoverage(row.coverage,attempts as {attempt:number;status:'reserved'|'success'|'failed'|'outcome_unknown'}[]);
    return { ...row, decisionArchived:!!row.decision_archived_at, coverage, observations, attempts:attempts.map(a=>({...a,
      ...(coverage?.queries?.find((q:any)=>q.attempt===a.attempt)?{query:coverage.queries.find((q:any)=>q.attempt===a.attempt)}:{})})) };
  }
  private async dispatch(tx: Queryable, name: ToolName, a: any, actor: Actor,fromWeb:boolean): Promise<Record<string, any>> {
    if(Object.hasOwn(expenseSchemas,name))return dispatchExpense(tx,name as keyof typeof expenseSchemas,a,actor.userId);
    if(Object.hasOwn(diningSchemas,name))return dispatchDining(tx,name as keyof typeof diningSchemas,a,actor.userId);
    if(Object.hasOwn(staySchemas,name))return dispatchStay(tx,name as keyof typeof staySchemas,a,actor.userId);
    if(Object.hasOwn(lifecycleSchemas,name))return dispatchLifecycle(tx,name as keyof typeof lifecycleSchemas,a,actor);
    if(Object.hasOwn(commentSchemas,name))return dispatchComments(tx,name as keyof typeof commentSchemas,a,actor.userId,fromWeb);
    if(Object.hasOwn(sharingSchemas,name))return dispatchSharing(tx,name as keyof typeof sharingSchemas,a,actor.userId);
    if(Object.hasOwn(itinerarySchemas,name)||Object.hasOwn(webItinerarySchemas,name))return dispatchItinerary(tx,name as keyof typeof itinerarySchemas|keyof typeof webItinerarySchemas,a,actor.userId,fromWeb);
    if (Object.hasOwn(policySchemas,name)) return dispatchPolicy(tx,name as keyof typeof policySchemas,a,actor.userId);
    if (name === 'list_trips') return listTrips(tx, actor.userId, a);
    if (name === 'move_trip') return moveTrip(tx, actor.userId, a);
    if (name === 'create_trip') {
      const { idempotencyKey: _, ...payload } = a;
      const id = randomUUID();
      await tx.query('insert into trips(id,owner_id,payload) values($1,$2,$3)', [id, actor.userId, JSON.stringify(payload)]);
      return { tripId: id, ...payload };
    }
    if(name==='list_decisions'){
      const trip=await ownedTrip(tx,actor,a.tripId);
      const rows=(await tx.query(`select d.*,(select (c.payload->>'adults')::int from criteria_versions c where c.decision_id=d.id order by version desc limit 1) as criteria_adults,(exists(select 1 from booking_records b join selections s on s.id=b.selection_id where s.decision_id=d.id) or exists(select 1 from dining_itinerary_links dl join itinerary_items di on di.id=dl.item_id where dl.decision_id=d.id and di.payload->>'status'='user_reported_booked') or exists(select 1 from stay_itinerary_links l join itinerary_items i on i.id=l.item_id where l.decision_id=d.id and i.payload->>'status'='user_reported_booked')) as booking_linked from decisions d where trip_id=$1
        and ($2='all' or ($2='archived' and archived_at is not null) or ($2='active' and archived_at is null)) order by title,id limit $3 offset $4`,[a.tripId,a.status,a.limit+1,a.offset])).rows;
      return {decisions:rows.slice(0,a.limit).map(({criteria_adults,...d})=>({...d,partySize:decisionPartySize(trip.payload.adults,criteria_adults,d.kind)})),pagination:{limit:a.limit,offset:a.offset,hasMore:rows.length>a.limit}};
    }
    if (name === 'get_trip') {
      const trip = await ownedTrip(tx, actor, a.tripId);
      const decisions = (await tx.query('select * from decisions where trip_id=$1 and archived_at is null order by id', [a.tripId])).rows;
      for (const d of decisions) {
        if(d.kind==='dining'){d.dining=await readDiningSummary(tx,d.id,actor.userId);d.partySize=d.dining.partySize;continue;}
        if(d.kind==='stay'){d.stay=await readStaySummary(tx,d.id,actor.userId);d.partySize=d.stay.partySize;continue;}
        d.criteria = await criteria(tx, d.id);
        d.partySize = decisionPartySize(trip.payload.adults,d.criteria.payload.adults,d.kind);
        d.selections = await currentSelections(tx, actor, d.id, d.criteria.version);
        d.bookings = (await tx.query('select b.* from booking_records b join selections s on b.selection_id=s.id where s.decision_id=$1', [d.id])).rows;
      }
      return { trip, decisions, archivedDecisionCount:(await tx.query('select count(*)::int n from decisions where trip_id=$1 and archived_at is not null',[a.tripId])).rows[0]!.n };
    }
    if (name === 'get_search_run') return this.run(tx, actor, a.runId);
    if (name === 'create_decision') {
      await ownedTrip(tx, actor, a.tripId);
      const id = randomUUID();
      await tx.query('insert into decisions(id,trip_id,title) values($1,$2,$3)', [id, a.tripId, a.title]);
      await tx.query('insert into criteria_versions values($1,1,$2)', [id, JSON.stringify(a.criteria)]);
      return { decisionId: id, revision: 1, criteriaVersion: 1 };
    }
    if (name === 'compare_search_runs') {
      const old = await this.run(tx, actor, a.previousRunId), current = await this.run(tx, actor, a.currentRunId);
      if (old.decision_id !== current.decision_id) fail('VALIDATION_ERROR', 'Runs must belong to the same decision');
      if (old.status !== 'complete' || current.status !== 'complete') fail('VALIDATION_ERROR', 'Both runs must finish before comparison');
      const criteriaChanged = old.criteria_version !== current.criteria_version;
      const basis = await criteria(tx, old.decision_id, old.criteria_version);
      const matchKey = (o: any) => canonical([o.candidate_id, o.payload.seller, o.payload.fare, o.payload.adults,
        o.payload.currency, o.payload.priceBasis, o.payload.exactPartyQuoted, o.payload.snowboardQuantity, o.payload.snowboardAllowed]);
      const previous = new Map<string, any>(old.observations.map((o: any) => [matchKey(o), o]));
      const seen = new Set<string>();
      const changes = current.observations.map((o: any) => {
        const key = matchKey(o); seen.add(key); const prior = previous.get(key);
        const total = (v: FlightEvidence) => criteriaChanged ? null : evaluate(v, basis.payload).totalMinor;
        const before = prior ? total(prior.payload) : null, after = total(o.payload);
        return { candidateId: o.candidate_id, observationId: o.id,
          change: prior ? 'seen_again' : 'new_or_changed_basis',
          priceDeltaMinor: before !== null && after !== null ? after - before : null,
          scheduleChanged: prior ? canonical([prior.payload.outbound, prior.payload.inbound]) !== canonical([o.payload.outbound, o.payload.inbound]) : null };
      });
      return { decisionArchived:current.decisionArchived, criteriaChanged, changes,
        notSeen: [...previous].filter(([key]) => !seen.has(key)).map(([, o]) => o.candidate_id),
        warning: 'Not seen is not sold out. Synthetic runs do not establish market price changes.' };
    }
    const {trip_adults,...decision} = await ownedDecision(tx, actor, a.decisionId, !isRead(name));
    if(name==='get_decision'&&decision.kind==='dining')return readDiningDecision(tx,decision.id,actor.userId);
    if(name==='get_decision'&&decision.kind==='stay')return readStayDecision(tx,decision.id,actor.userId);
    const active = await criteria(tx, decision.id);
    const webPath=`/itinerary?trip=${decision.trip_id}&flight=${decision.id}&view=details`;
    if (name === 'get_decision') return { decision, webPath, archived:!!decision.archived_at, criteria: active, partySize:decisionPartySize(trip_adults,active.payload.adults,decision.kind),
      lifecycleHistory:(await tx.query('select * from decision_lifecycle_events where decision_id=$1 order by revision desc limit 20',[decision.id])).rows,
      selections: await currentSelections(tx, actor, decision.id, active.version),
      observations: (await tx.query(`select o.*,c.disposition from observations o join candidates c on c.id=o.candidate_id
        where o.decision_id=$1 order by o.created_at desc,o.id limit $2 offset $3`, [decision.id, a.limit, a.offset])).rows,
      pagination: { limit: a.limit, offset: a.offset },
      recentRuns: (await tx.query('select * from search_runs where decision_id=$1 order by created_at desc,id limit 20', [decision.id])).rows };
    if (!isRead(name) && a.expectedRevision !== decision.revision) fail('REVISION_CONFLICT', 'Reload the decision before changing it');
    if(name==='archive_decision'||name==='restore_decision')return changeDecisionArchive(tx,decision,name==='archive_decision',actor.userId);
    if(decision.kind!=='flight')fail('VALIDATION_ERROR','Use the typed stay/dining research tools for a non-flight decision.');
    if(!isRead(name)&&decision.archived_at)fail('DECISION_ARCHIVED','Restore this decision before changing research or starting another search.');
    if (name === 'compare_candidates') {
      const version = await criteria(tx, decision.id, a.criteriaVersion);
      const policyNotes = await readPolicyReferences(tx,actor.userId,a.policyReferences);
      const results = [];
      for (const id of a.observationIds) {
        const row = (await tx.query('select o.*,c.disposition from observations o join candidates c on c.id=o.candidate_id where o.id=$1 and o.decision_id=$2', [id, decision.id])).rows[0];
        if (!row) fail('FORBIDDEN_OR_NOT_FOUND', 'Access denied or resource not found');
        results.push({ observationId: id, candidateId: row.candidate_id, provenance: row.provenance,
          disposition: row.disposition, ...evaluate(row.payload, version.payload) });
      }
      const order = { eligible: 0, conditional: 1, ineligible: 2 };
      results.sort((a, b) => order[a.eligibility] - order[b.eligibility] || b.score.lower - a.score.lower || a.observationId.localeCompare(b.observationId));
      return { decisionArchived:!!decision.archived_at, criteriaVersion: version.version, partySize:decisionPartySize(trip_adults,version.payload.adults,decision.kind), results, policyNotes,
        ordering: 'Eligibility first, then conservative score bound descending. Overlapping score intervals do not establish a winner.',
        assumptions: version.payload.assumptions,
        warning: 'Flight/equipment comparison only; transfer feasibility is unresolved. Synthetic examples are not bookable.' };
    }
    let result: Record<string, any>;
    if (name === 'update_decision_criteria') {
      await tx.query('insert into criteria_versions values($1,$2,$3)', [decision.id, active.version + 1, JSON.stringify(a.criteria)]);
      result = { criteriaVersion: active.version + 1 };
    } else if (name === 'start_search') {
      if (a.provider === 'live'&&!this.liveEnabled) fail('PROVIDER_ACCESS_REQUIRED', 'Live search is disabled; no provider request was made');
      if (a.provider === 'fixture'&&!this.fixtureEnabled) fail('PROVIDER_ACCESS_REQUIRED', 'Synthetic provider is disabled in hosted mode');
      if (a.criteriaVersion !== active.version) fail('REVISION_CONFLICT', 'Start a new run using the current criteria version');
      const pending = (await tx.query("select count(*)::int as n from search_runs where decision_id=$1 and status in ('queued','running')", [decision.id])).rows[0]!.n;
      if (pending >= 3) fail('BUDGET_EXCEEDED', 'This decision already has three unfinished searches');
      if(a.provider==='live')result=await queueLiveSearch(tx,actor,decision.id,active.version,active.payload);
      else {
        const id = randomUUID();
        await tx.query("insert into search_runs(id,decision_id,criteria_version,provider,status) values($1,$2,$3,'fixture','queued')", [id, decision.id, active.version]);
        result = { runId: id, status: 'queued', provenance: 'synthetic' };
      }
    } else if (name === 'save_candidate') {
      const report='external' in a.offer?externalFlightEvidence(a.offer):null;
      if(report)validateReportedFlight(report,active.payload);
      result = await saveOffer(tx, decision.id, report??a.offer, 'user_reported', null, report?actor.userId:null);
      if(report)result.webPath=webPath;
    } else if (name === 'save_external_flight_offer') {
      const offer=externalFlightEvidence(a.offer);
      validateReportedFlight(offer,active.payload);
      const saved=await saveOffer(tx,decision.id,offer,'assistant_sourced_unverified',null,actor.userId);
      result={...saved,webPath};
      if(saved.reusedObservation)return {...result,revision:decision.revision};
    } else if (name === 'set_candidate_disposition') {
      const updated = await tx.query('update candidates set disposition=$3 where id=$1 and decision_id=$2 returning id', [a.candidateId, decision.id, a.disposition]);
      if (!updated.rows.length) fail('FORBIDDEN_OR_NOT_FOUND', 'Access denied or resource not found');
      result = { candidateId: a.candidateId, disposition: a.disposition };
    } else if (name === 'select_candidate') {
      const policyNotes = await readPolicyReferences(tx,actor.userId,a.policyReferences);
      const offer = (await tx.query('select * from observations where id=$1 and decision_id=$2', [a.observationId, decision.id])).rows[0];
      if (!offer) fail('FORBIDDEN_OR_NOT_FOUND', 'Access denied or resource not found');
      const assessment = evaluate(offer.payload, active.payload);
      if (assessment.eligibility === 'ineligible') fail('VALIDATION_ERROR', 'Known constraint failure; change criteria explicitly first');
      if (assessment.eligibility === 'conditional' && !a.acknowledgeConditional) fail('VALIDATION_ERROR', 'Acknowledge unresolved conditions before selecting');
      await tx.query('update selections set superseded_at=now() where decision_id=$1 and superseded_at is null', [decision.id]);
      const id = randomUUID();
      await tx.query('insert into selections(id,decision_id,observation_id,criteria_version,rationale,evaluation) values($1,$2,$3,$4,$5,$6)',
        [id, decision.id, offer.id, active.version, a.rationale, JSON.stringify(assessment)]);
      for (const ref of a.policyReferences) {
        await tx.query('insert into selection_policy_notes(selection_id,note_id,version) values($1,$2,$3)',[id,ref.noteId,ref.version]);
      }
      result = { selectionId: id, provenance: offer.provenance, booked: false, assessment, policyNotes };
    } else if (name === 'record_booking') {
      const selection = (await tx.query('select s.id,o.provenance from selections s join observations o on o.id=s.observation_id where s.id=$1 and s.decision_id=$2', [a.selectionId, decision.id])).rows[0];
      if (!selection) fail('FORBIDDEN_OR_NOT_FOUND', 'Access denied or resource not found');
      if (selection.provenance === 'synthetic') fail('VALIDATION_ERROR', 'A synthetic example cannot be recorded as booked');
      if (Date.parse(a.bookedAt) > Date.now()) fail('VALIDATION_ERROR', 'Booking report cannot be in the future');
      const id = randomUUID();
      await tx.query("insert into booking_records values($1,$2,$3,$4,'user_reported_booked')", [id, a.selectionId, a.bookedAt, a.note]);
      result = { bookingRecordId: id, status: 'user_reported_booked', supplierTransactionMade: false };
    } else return fail('VALIDATION_ERROR', 'Unsupported operation');
    await tx.query('update decisions set revision=revision+1 where id=$1', [decision.id]);
    return { ...result, revision: decision.revision + 1 };
  }
}

export async function runOneJob(db: Database, provider: FlightProvider) {
  const job = await db.transaction<{ id: string; decision_id: string; generation: number; criteria: Criteria } | null>(async tx => {
    // A fixture is safe to re-run after a crash. This MUST NOT be reused for paid providers.
    const row = (await tx.query(`select * from search_runs where provider='fixture' and
      (status='queued' or (status='running' and lease_until < now())) order by created_at
      limit 1`)).rows[0];
    if (!row) return null;
    if(!await lockDecisionTrip(tx,row.decision_id))return null;
    if(!(await tx.query(`select id from search_runs where id=$1 and provider='fixture' and
      (status='queued' or (status='running' and lease_until<now())) for update`,[row.id])).rows.length)return null;
    await tx.query("update search_runs set status='running',generation=generation+1,lease_until=now()+interval '30 seconds' where id=$1", [row.id]);
    await tx.query('update trips set lifecycle_revision=lifecycle_revision+1 where id=(select trip_id from decisions where id=$1)',[row.decision_id]);
    return { id: row.id, decision_id: row.decision_id, generation: row.generation + 1, criteria: (await criteria(tx, row.decision_id, row.criteria_version)).payload };
  });
  if (!job) return false;
  try {
    const result = await provider.search(job.criteria);
    await db.transaction(async tx => {
      if(!await lockDecisionTrip(tx,job.decision_id))return;
      const valid = (await tx.query("select id from search_runs where id=$1 and generation=$2 and status='running' for update", [job.id, job.generation])).rows[0];
      if (!valid) return;
      for (const offer of result.offers.slice(0, 20)) await saveOffer(tx, job.decision_id, offerSchema.parse(offer), 'synthetic', job.id);
      await tx.query("update search_runs set status='complete',finished_at=now(),lease_until=null,coverage=$2 where id=$1", [job.id, JSON.stringify(result.coverage)]);
      await tx.query('update trips set lifecycle_revision=lifecycle_revision+1 where id=(select trip_id from decisions where id=$1)',[job.decision_id]);
    });
  } catch {
    await db.transaction(async tx=>{
      const trip=await lockDecisionTrip(tx,job.decision_id);if(!trip)return;
      const updated=await tx.query("update search_runs set status='failed',error_code='PROVIDER_UNAVAILABLE',finished_at=now(),lease_until=null where id=$1 and generation=$2 and status='running' returning id",[job.id,job.generation]);
      if(updated.rows.length)await tx.query('update trips set lifecycle_revision=lifecycle_revision+1 where id=$1',[trip.id]);
    });
  }
  return true;
}
