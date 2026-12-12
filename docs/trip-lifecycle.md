# Trip lifecycle - 16 October 2026

## Product behavior

The owner can archive, restore or permanently delete a trip through the web app
and a write-authorized MCP client. An invited viewer/editor can leave only their
own membership. Represented travelers and anonymous visitors are not memberships.
These actions never contact a supplier or cancel an external reservation.

**Archive** changes organization, not access. Active discovery omits archived
trips; Active / Archived / All filters exist on web and MCP `list_trips.status`.
Archived trips retain their itinerary, research, booking reports, discussion,
history, invitations, membership and editing access. An archived banner appears
when opened, including through an existing view link. Restore returns the trip
to Active. Opening it or passing its end date never restores/archives it.

Owners can select the dates or adult count in the trip header to edit them.
**Edit trip details** is also available in Trip options on desktop or More on
phones. A write-authorized MCP client can use `update_trip` with any of
`name`, `destination`, `startDate`, `endDate` or `adults` and the lifecycle
revision from the same read. The end date must be on or after the start date.
The planned adult count is an integer from 1 to 10 for active and archived
trips. Shared views show the updated details on their next read. Existing
itinerary items, research and booking reports keep their saved dates. Named
travelers and expense splits retain their recorded basis.

Research reads flag a mismatch with `partySize` and keep the saved criteria and
observations visible. Use `update_decision_criteria` for a new flight criteria
version within the flight limit of nine adults. Create a new lodging or dining
comparison for the current party. Existing selections and reports keep their
original basis.
Review the current values before resubmitting a stale draft. An unchanged
save leaves the trip revision alone. A saved change requires a fresh deletion
review.

**Delete permanently** is a secondary owner-only Trip options action on active
or archived trips. Review shows the exact trip ID, name and dates, affected
record counts, sharing effects and retention limitations. The web button stays
disabled until the exact trip name is entered. Cancel changes no trip content.
`prepare_trip_action` creates a ten-minute, single-use confirmation bound to
trip, account, client, action and current lifecycle revision. `delete_trip`
requires that token/revision, exact name and `confirmed: true`. MCP descriptions
require explicit human confirmation of the displayed trip and consequences;
destructive annotations tell the host to apply its confirmation policy. The
boolean is a client assertion, not cryptographic proof of human approval.
Lost/expired/stale reviews require a fresh preparation and a new idempotency key.
Tokens are hashed in storage and omitted from cached mutation responses.

**Leave trip** uses the same explicit-review pattern. It revokes only the caller's
membership and its account invitation. Shared contributions and their historical
authors remain, other people retain access, and rejoining needs a fresh owner
invitation. The owner cannot leave. An independently held anonymous view link
retains its existing read-only scope. A replay of an old leave after rejoining
cannot remove the new membership.

## Storage, authority and concurrency

Migration 011 is additive: archive actor/time and `lifecycle_revision` on trips;
trip association on mutation receipts; hashed action confirmations; minimal
deleted-trip tombstones; and a quota-only live-search usage ledger. Existing
trips start Active at lifecycle revision 1. Existing create-trip and identifiable
child mutation receipts are associated with their trips; existing live-run
reservations are copied to the usage ledger. No existing trip is archived or
deleted by migration. New tables have RLS and no public/anon/authenticated grants.

The lifecycle revision protects destructive review of the whole workspace. Trip
content/access mutations and worker claim/result/attempt changes advance it;
preparing a review does not. It supplements the existing itinerary, decision,
criteria and profile clocks. Comments/research still do not invalidate unrelated
itinerary item edits. Archive/restore use expected lifecycle revision. Permissions
and client grants are checked on execution and retries.

All trip writes coordinate on the trip row before child rows. Live admission and
claim use admission advisory lock -> trip -> child; recovery follows the same
root-first ordering. No database transaction spans a supplier network request.
Deleting a trip removes queued/running run records, so subsequent stage admission
or result persistence cannot proceed. A request already admitted/in flight may
complete and consume quota; deletion cannot recall it. No automatic charged retry
is introduced. Read-only repeatable-read snapshots remain: an already-authorized
read can finish after deletion, but a new read must deny access.

## Deletion and retention policy

In one transaction, confirmed deletion physically removes the trip and its
itinerary items (including removed ones), edit history, comments, invitations,
memberships, decisions, criteria versions, candidates, observations, selections,
booking records, search runs, attempt diagnostics, policy-selection references
and outstanding confirmations. Trip-associated cached mutation response content
is cleared. Subsequent direct/member/anonymous reads fail; pending calendar
delivery rechecks the source and is denied. In-memory calendar bytes expire under
their existing two-minute lifetime. Downloaded copies cannot be recalled.

Account profiles, reusable account-private policy notes, other trips and other
accounts remain. Minimal UUID tombstones and request keys/hashes are retained
without an expiry to prevent old requests recreating deleted resources. They
contain no trip title, itinerary, prices or notes. Search quota reservations retain
only random reservation ID, requesting account ID, reserved request count and time;
they count for rolling 30-day admission even when the trip was deleted. Expired
quota rows are removed on the next admission, so idle deployments can retain
expired counter metadata longer. Deletion is not a quota refund.

Deletion covers the active application database. Provider backup purge timing is
not guaranteed in this pilot and is disclosed before confirmation. No deletion
claim is made for supplier systems or information someone already copied. An
account erasure process and a verified backup expiry/restore policy are separate
operating work.

## Deployment and forward recovery

Use the existing Free Render/Supabase deployment with migration-on-start; no new
provider, credential, scope, host or paid plan. The new code and migration must
deploy together on the single instance. After migration 011, prefer a forward fix.
If older code is needed, keep migration 011 in place, disable live search and
let the newer workers drain before replacing the code. Keep live search disabled
while the older code is deployed. Older workers account only from `search_runs`
and do not honor the new deletion lock ordering. Database schema rollback cannot
restore data removed by a confirmed delete. Restoring an older
database backup could resurrect records; backup recovery requires a reviewed
deletion-tombstone reconciliation before reopening access, and is not automated.

<a id="verification"></a>
<a id="local-browser-and-transport-acceptance"></a>
<a id="release-ci--16-october-2026"></a>
<a id="hosted-release--16-october-2026"></a>
## Verification and historical migration evidence

The isolated backend, PostgreSQL and browser tests cover archive/restore,
confirmation and idempotency, member leave, revocation, private-data erasure,
concurrent editor writes and provider-attempt preservation. The [16 October
release CI](https://github.com/eddieyang-97/trip-planning-engine/actions/runs/38965043166)
passed the controlled PostgreSQL deletion/editor race. No real trip was deleted,
and external provider sends were stubbed.

Migration 011 originally required a **coordinated live-search pause and old-worker
drain** before upgrading code/schema, because the previous worker used
incompatible quota and lock behavior. The historical [16 October hosted
deployment](https://dashboard.render.com/web/srv-db3t3iub7d7c739hfad0/deploys/dep-db99167f3r2c73aj805g)
reported the tested lifecycle build Live with the migration in place; public
readiness and unauthorized-route checks passed. Those checks did **not**
establish real-account destructive acceptance, nor do they describe the current
hosted SHA. Follow the [current release runbook](releases.md) and the
forward-recovery protections above rather than copying that dated rollout
sequence into an ordinary new release.

## Browser revision reconciliation

Successful same-tab sharing and discussion mutations advance the loaded lifecycle clock without resetting dialogs. Older receipts cannot lower it. An itinerary read older than that clock is fetched again once; continued changes use the existing read-recovery flow. Archive/restore still enforce expected revisions. Delete/leave reviews retain their original token and revision and are never automatically retried.

### Personal trip order

Drag the grip beside a trip in **Your trips**. Select the grip to reveal
**Earlier** and **Later**, or focus it and use the arrow keys. The order belongs
to the signed-in account and applies to its owned and invited trips across
Active, Archived and All trips. Newly visible trips without a saved position
appear at the end in creation order. Open **Your trips** on a phone to reach
the list. Refresh the itinerary to see moves made in another tab or through MCP.
An open tab can still list trips during a backend rollback. Reorder controls
return once the server provides a valid order revision.

Through MCP, call `list_trips` (use `status: "all"` to include archived trips).
When using offsets with the same status filter, restart at offset zero if
`pageToken` changes between pages. To reorder, call `move_trip` with `movedTripId`, `anchorTripId`, `placement` (`before` or
`after`), `expectedOrderRevision` from the list, and an `idempotencyKey`. The
tool requires the account's write grant. After a revision conflict, list again
before choosing a move. The same account order is visible on the web.
