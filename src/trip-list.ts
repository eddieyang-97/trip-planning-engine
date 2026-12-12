import {z} from 'zod';
import type {Queryable} from './database.js';
import {DomainError, mutation, uuid} from './domain.js';

export const tripListSchemas = {
  list_trips: z.strictObject({
    status: z.enum(['active', 'archived', 'all']).default('active'),
    limit: z.number().int().min(1).max(50).default(20),
    offset: z.number().int().min(0).default(0),
  }),
  move_trip: z.strictObject({
    ...mutation,
    movedTripId: uuid,
    anchorTripId: uuid,
    placement: z.enum(['before', 'after']),
    expectedOrderRevision: z.number().int().min(0),
  }),
};

const visibleTrips = `from trips t
  left join itinerary_members m on m.trip_id=t.id and m.user_id=$1 and m.revoked_at is null`;
const visibleToAccount = `(t.owner_id=$1 or m.user_id is not null)`;
const personalPositions = `left join trip_list_positions p on p.user_id=$1 and p.trip_id=t.id`;
const tripOrder = `order by p.position nulls last, t.created_at, t.id`;

export async function listTrips(tx: Queryable, userId: string, args: z.infer<typeof tripListSchemas.list_trips>) {
  const filtered = `${visibleTrips} ${personalPositions} where ${visibleToAccount}
    and ($2='all' or ($2='archived' and t.archived_at is not null) or ($2='active' and t.archived_at is null))`;
  // Both reads use Core's repeatable-read transaction. The token tracks the
  // full ordered ID set, including visibility changes outside this page.
  const {orderRevision, pageToken} = (await tx.query<{orderRevision: number; pageToken: string}>(`select
      coalesce((select revision from trip_list_preferences where user_id=$1),0) as "orderRevision",
      encode(sha256(convert_to(coalesce(string_agg(t.id::text, ',' ${tripOrder}),''),'UTF8')),'hex') as "pageToken"
    ${filtered}`, [userId, args.status])).rows[0]!;
  const trips = (await tx.query(`select t.id,t.payload,t.created_at,t.itinerary_revision,t.archived_at,t.lifecycle_revision,
      case when t.owner_id=$1 then 'owner' else m.role end as role
    ${filtered} ${tripOrder} limit $3 offset $4`, [userId, args.status, args.limit, args.offset])).rows;
  return {trips, orderRevision, pageToken};
}

export async function moveTrip(tx: Queryable, userId: string, args: z.infer<typeof tripListSchemas.move_trip>) {
  const movedId = args.movedTripId.toLowerCase(), anchorId = args.anchorTripId.toLowerCase();
  if (movedId === anchorId) throw new DomainError('VALIDATION_ERROR', 'Choose a different trip as the reference.');

  await tx.query('insert into trip_list_preferences(user_id) values($1) on conflict do nothing', [userId]);
  const {revision} = (await tx.query('select revision from trip_list_preferences where user_id=$1 for update', [userId])).rows[0]!;
  if (revision !== args.expectedOrderRevision) {
    throw new DomainError('REVISION_CONFLICT', 'Your trip order changed. Review the current order and try again.');
  }

  // Lock existing trip references before replacing positions. A fresh read after
  // the locks sees any deletion or membership revocation that won the race.
  const locked = (await tx.query<{id: string}>(`select t.id ${visibleTrips}
    where ${visibleToAccount} order by t.id for key share of t`, [userId])).rows;
  const ids = (await tx.query<{id: string}>(`select t.id ${visibleTrips} ${personalPositions}
    where ${visibleToAccount} and t.id=any($2::uuid[]) ${tripOrder}`, [userId, locked.map(row => row.id)])).rows.map(row => row.id);
  const from = ids.indexOf(movedId), anchor = ids.indexOf(anchorId);
  if (from < 0 || anchor < 0) throw new DomainError('FORBIDDEN_OR_NOT_FOUND', 'One of these trips is no longer available.');
  const to = anchor - Number(from < anchor) + Number(args.placement === 'after');
  if (from === to) return {orderRevision: revision};

  ids.splice(from, 1);
  ids.splice(to, 0, movedId);
  await tx.query('delete from trip_list_positions where user_id=$1', [userId]);
  await tx.query(`insert into trip_list_positions(user_id,trip_id,position)
    select $1, trip_id, position from unnest($2::uuid[]) with ordinality as ranked(trip_id, position)`, [userId, ids]);
  await tx.query('update trip_list_preferences set revision=revision+1 where user_id=$1', [userId]);
  return {orderRevision: revision + 1};
}
