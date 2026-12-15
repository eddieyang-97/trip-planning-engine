# Data Semantics Review — Trip Planner

**Status:** working domain review, not an approved schema migration or implementation claim  
**Reviewed:** 16 October 2026  
**Scope:** semantic invariants that must survive UI, service, provider and database replacements; decisions to resolve before the relevant features are built.  
**Source of truth:** [Product requirements](prd.md) for intended behavior, [SQL migrations](../migrations/) for definitions present in source, [architecture](architecture.md) for accepted architecture, and [delivery status](implementation.md) for verified deployment/acceptance. This document is a **review register**, not a second implementation specification.

## 1. Principle and boundaries

**Preserve domain meaning and historical facts we are permitted to retain; allow their physical representation to evolve.** A stable ID, role, user report, provider observation or payment event must not silently acquire a different meaning because code or a schema was regenerated.

- Separate **identity**, **creation/attribution**, **current ownership**, **permission**, **travel participation**, **reservation state** and **financial settlement**. Do not overload one `user_id`, `status` or `amount` with multiple meanings.
- Prefer straightforward constraints, typed validations, versioned migrations and narrow domain contracts to speculative enterprise schemas or generic abstraction layers.
- Preserve a source, observation time, amount basis and verification level with consequential facts; explicitly record unknowns.
- History is not infinite retention. Protect private codes and traveler data; enforce supplier data rights, erasure, access controls and applicable retention periods.
- Physical table/JSONB layout, caches, ranking methods and supplier integrations can change. Core semantics and externally visible behavior require a migration/compatibility plan.

## 2. Status register (implemented source versus proposed domain)

| Concept | Meaning and invariant to protect | Status / evidence | Next decision |
|---|---|---|---|
| **Account identity** | Verified Supabase user UUID is the security principal; email, display handle and chat identity are not authorization IDs. | Implemented authentication architecture; no app-level FK to `auth.users` per [architecture](architecture.md#accounts-and-authorization). | Handle account deletion/recreation and attribution retention in privacy review. |
| **Trip** | Stable resource ID; current `owner_id` controls organizer authority. A creator/actor isn't automatically the current owner forever. | `trips(id, owner_id, payload)` in [001](../migrations/001_initial.sql). | Decide whether ownership transfer is supported and if creator must be stored separately **before** enabling transfer. No organization model now. |
| **Membership / invitation** | A member is a signed-in account authorized for a trip; a traveler is not automatically a member. Roles and revocation are trip-specific. | `itinerary_members`/`itinerary_invites` in [006](../migrations/006_itinerary_sharing.sql), editor role in [007](../migrations/007_itinerary_editors.sql), anonymous link mode in [008](../migrations/008_itinerary_view_links.sql). Source presence is not proof all migrations are deployed. | Specify precise owner/editor/viewer capabilities on web and MCP, role changes, member exit, historical attribution and reassignment. |
| **Personal trip order** | The authenticated account owns a revision and positions keyed by trip IDs. Reads and moves require current visibility of the referenced trips. Status filters project the same order. | [019](../migrations/019_trip_list_order.sql) stores preferences independently of trip revisions. Permanent trip deletion cascades its positions. Leaving or revocation hides the old position immediately, and the next effective move replaces it with positions for currently visible trips. | Account erasure should remove the preference row and its positions. |
| **Participant** | A person represented in a trip, potentially without an account; identity survives edits and name changes. | [Migration 015](../migrations/015_trip_travelers.sql) stores stable trip-scoped traveler IDs. Item revisions carry optional `travelerIds`; omitted or empty on a saved item means the whole trip. | The first logistics slice allows duplicate names and defers account linking. A roster record never grants access. |
| **Itinerary item / edit** | Plan item belongs to a trip, not necessarily a research candidate. Removed item and edit history are distinct from deleting its trip or booking. | `itinerary_items` with `removed_at`, and `itinerary_events` with actor/before/after/revision in [004](../migrations/004_itinerary.sql). | Define retention/export/redaction for history and links when a participant leaves or a trip is deleted. |
| **Research decision / candidate** | A stable candidate is not a search result, an available offer or a booking; chosen/rejected disposition survives new research. | `decisions`, `candidates`, `criteria_versions` and `selections` in [001](../migrations/001_initial.sql). | Document identity/deduplication rules when suppliers rename properties or flight offers change. |
| **Observation / evidence** | Dated sourced assertion with cost basis, availability scope and provenance; a new observation must not rewrite a historical one. | `observations`, `search_runs` and selection references in [001](../migrations/001_initial.sql); live extensions described in [architecture](architecture.md). | Define allowed historical retention and deletion of raw supplier content versus permitted derived decision rationale. |
| **Booking / reservation** | A selection, click-through, booking request, user report and supplier-verified reservation are distinct. Booking alone never proves payment. | `booking_records` in [001](../migrations/001_initial.sql) currently constrains status to `user_reported_booked`; approved provider booking is future scope. | **Before booking integration:** normalize reported/verified and requested/pending/failed/cancelled states, source authority, confirmation retrieval and monetary meaning. |
| **Expense / repayment** | An expense records a shared cost and its exact shares. A repayment records a transfer reported by the organizer after it happened outside the app. | [Migrations 016](../migrations/016_trip_expenses.sql), [018](../migrations/018_expense_currencies.sql) and [020](../migrations/020_trip_repayments.sql) store typed expense and repayment events in their original currency. Each entry has a stable trip-scoped ID and a journal of recorded, corrected and voided snapshots. Suggestions derive from current balances and have no stored identities or payment status. | Refunds, FX conversion and booking linkage remain separate product increments. |
| **Comments / author label** | Historical author ID records who acted; display names may change without changing authorship. | `itinerary_comments(author_id, author_label, author_role)` in [009](../migrations/009_itinerary_comments.sql); [account profiles](account-profiles.md) are implemented in migration [010](../migrations/010_account_profiles.sql), with display names and photos independent of permission IDs. | Decide whether displayed historical labels are frozen snapshots or resolved from a current profile, and privacy behavior after account deletion. |

**Verification limit:** Reviewed repository files, not a live database schema dump or deploy logs. The historical baseline diagrams cover migrations 001–006; the current repository extensions 007–019 are indexed in [database.md](database.md#changes-since-the-001006-er-baseline-007019). Dated releases record successful migration/version checks, but source presence alone is not proof of deployment or every feature's real-user acceptance.

### Research archive (Issue #24)

A decision keeps its stable ID and ownership under its trip. Nullable paired `archived_at`/`archived_by` fields mark visibility; decision revision protects transitions. Append-only `decision_lifecycle_events` records each archive/restore actor, time and resulting revision, retained with the decision and erased only by existing permanent trip deletion. Existing records start active; no evidence backfill or rewrite. Owner-only archive refuses any booking-linked selection, including superseded selections. Manual itinerary items remain independent. New research mutations require restoration; already admitted runs can finish without cancellation, refund or unsafe replay. Restore retains immutable criteria, observations, selections and evaluation. Migration 012 is additive; older code must not be redeployed while archived decisions exist because it ignores visibility. Prefer forward recovery or restore all decisions before an older-code rollback.

## 3. Domain invariants to test

These are behavior contracts, not proposals for immediate new tables.

1. **Identity and authorization:** no access is granted by a displayed name, a represented participant or a client-supplied owner ID. Every protected read/write on web and MCP resolves verified identity and current trip permissions; anonymous links expose only allowed fields and can be revoked.
2. **Attribution:** current role/name changes or membership revocation do not silently rewrite the historical actor behind an edit, selection, comment, booking report or later expense adjustment. Privacy erasure may require deliberate redaction rather than indefinite retention.
3. **Trip boundaries:** an itinerary item, candidate, observation, booking and member must belong to the correct parent trip/decision. Cross-trip associations are rejected, including when links or IDs are guessed.
4. **Research integrity:** candidate identity, decision disposition, observed offers and selection rationale are distinct. A failed/new search neither replaces a previously selected option nor implies its availability or unavailability.
5. **Booking integrity:** opening checkout or selecting an option never marks it booked; a user report is visibly labeled as such; a supplier create timeout is pending verification, not permission to book twice. Cancellations/refunds do not erase reservation history.
6. **Financial integrity (when implemented):** a reservation is not an expense; an estimated total is not paid cash; split shares sum to the original actual amount under deterministic rounding; repayments are external reports unless independently verified; never net different currencies without an explicit conversion event.
7. **Concurrency and history:** versioned writes, transactions and idempotency prevent lost edits and duplicate mutations; soft removal is not equivalent to full erasure. Migration or code rollback must account for data already written under a newer contract.
8. **Privacy and data rights:** private traveler/confirmation fields never leak via anonymous/share projections. Retain only authorized supplier data; trip deletion, access revocation and legal erasure have distinct semantics.

## 4. Review decisions and proposed default positions

| Decision to resolve | Proposed minimal position | When needed |
|---|---|---|
| Who is creator versus current owner? | Keep current `owner_id` as owner; preserve `actor_id` in events. Only add immutable `created_by` and transfer history if ownership transfer becomes a product requirement; first check whether existing events can establish creation reliably. | Before implementing ownership transfer. |
| What uniquely identifies a traveler? | A stable trip-scoped UUID independent of name and login. Rename preserves the ID. Archive retains assignments and owner history, prevents new assignments, and redacts the archived name from members. Trip deletion removes the roster and assignment history. | Revisit explicit account linking if needed for a later workflow. |
| Does leaving a trip remove participation or history? | The shipped leave-trip action revokes membership/access without deleting the trip's contributed history; represented travelers and account members remain distinct. Future personal-data erasure and participant-linked history need explicit retention/redaction policy. | Leave-trip shipped in migration 011; decide additional participant/erasure policy before expanding those features. |
| What is the authoritative source of a booking? | Track `source = user_reported | supplier_verified` separately from reservation lifecycle; keep source evidence and verification time. Supplier claims need a verified adapter outcome; manual reports never upgrade themselves. | Before native booking APIs or general imported confirmations. |
| What is the meaning of booking `paid_amount`? | Distinguish quoted total, charged amount, deposit, refund and who actually paid. The current SQL booking record stores booked time, note and report status. The GBP ledger records separately reported amounts paid. | Before enriching booking records or linking them to expenses. |
| How does the ledger link to people and bookings? | Payers, split shares, and the two distinct parties to a repayment use stable trip traveler IDs. Archived travelers can still settle outstanding balances. Renaming and archiving preserve prior events. Owners append corrections and voids with the actor and date under the shared ledger revision and trip lock. Trip deletion removes the journal. Signed-in members can read current records and notes. Prior snapshots are owner-only. | Booking and receipt links and refunds require their own design. |
| What survives external evidence expiry? | Separate deletable/restricted raw supplier responses from permitted derived facts, local notes, sourced timestamps and selection rationale. Never promise indefinite provider-data retention. | Before adding stay/dining providers or automated import. |
| What do shipped archive/restore/delete actions mean? | Trip/research archive preserves state and changes visibility; confirmed trip deletion removes application-owned trip records but does **not** cancel external reservations or guarantee immediate provider-backup erasure. Current feature guides specify warnings and retention behavior. | Shipped in migrations 011/012; decide future account erasure, backup expiry and participant-specific retention separately. |

Unresolved positions in this table remain **review recommendations**, not approved authorization or schema changes. Shipped lifecycle behavior reflects migrations 011/012; decide new semantics in feature design and test them before migrating.

## 5. Lean rollout and migration checklist

For every feature that introduces a durable domain concept:

1. **Name the invariant.** Record what the entity means, what it does *not* mean, its identifier, authority, relationships, state transitions and unknown values.
2. **Check information sufficiency.** Can old records be migrated deterministically? If not, choose an explicit `unknown`/user-review outcome; don't fabricate creator, payer or participant identity.
3. **Make additive changes first.** Version migrations; preserve older clients/JSONB payloads during rollout; backfill and validate before removing legacy semantics. A code rollback may require forward recovery rather than a database downgrade.
4. **Enforce where appropriate.** Keep foreign keys/unique/check constraints, transactionality and server-side authorization aligned with validated application contracts; do not rely solely on frontend controls.
5. **Test from both surfaces.** Exercise multi-account roles, anonymous projection, cross-trip IDs, repeat/idempotent operations, historical attribution, concurrency, retained user reports, and restore/export as relevant.
6. **Reconcile history and privacy.** Specify source rights, retention, cancellation/erasure and the impact of membership or ownership changes. Confirm production migrations applied and capture actual test evidence.
7. **Ship only the needed slice.** Do not introduce organization workspaces, enterprise RBAC, speculative participant hierarchies or a generalized ledger before their user journeys are validated.

## 6. Next review gates (not immediate build tasks)

- **Group logistics/import:** decide participant identity and account linking; test Center Parcs split departures and duplicate names; preserve Alba traveler subsets.
- **Profiles/members:** decide display-name history, creator/owner semantics, and how revocation/exit affects attribution.
- **Booking handoff/providers:** agree reservation lifecycle, source authority, quote-versus-charge, private confirmation fields and recoverable supplier timeouts.
- **Expense extensions:** define refund events and custom share allocations before adding them. Keep the six-of-ten activity split and opposing balances in different currencies as regression fixtures.
- **Archive/delete/public beta:** agree erasure/retention, reversible operational migration and restore evidence.

**Decision rule:** invest in semantics whenever ambiguity could irreversibly corrupt or lose real history; defer physical abstractions until actual product behavior demands them.

---

**Pointers:** [Full PRD](prd.md) · [Database diagrams](database.md) · [Architecture](architecture.md) · [Implementation status](implementation.md) · [Migrations](../migrations/)  
**Maintenance rule:** update this review when a new durable concept is introduced or an invariant changes. Record implementation status and tested deployment evidence in the delivery docs, not here.


## Implemented lifecycle decision - 16 October 2026

The user-approved archive plus permanent-delete flow is implemented by [migration 011](../migrations/011_trip_lifecycle.sql) and described in the [lifecycle guide](trip-lifecycle.md). Trip UUID/owner remain authoritative; archive actor/time and the lifecycle review clock are distinct from itinerary edit revisions. Leaving revokes one membership and preserves shared contributions/authorship. Confirmed deletion erases the trip graph and cached content; retained UUID/hash retry guards prevent resurrection, and a metadata-only search reservation ledger preserves metered limits. Account profiles, reusable policy notes and other trips are outside the trip's ownership boundary. Backup expiry is not guaranteed and is disclosed; provider cancellation/account erasure are separate concepts. Source presence does not establish hosted deployment or real-device acceptance; use the dated feature evidence.

## General flight discovery compatibility — 21 October 2026

The authorized general-search increment reuses decision/run/candidate/observation IDs and trip ownership. Criteria `inbound:null` means one-way; `Offer.inbound:[]` means no return. Existing dated return payloads remain immutable. Optional `discovery` evidence records journey price scope, supplier observation time, per-direction baggage text and restrictions; it does not verify party basis, inventory or bookability. It has the same access/retention boundary as its observation; raw supplier payloads/tokens are not added. Airport catalogue expansion may reconcile a candidate key against prior evidence under the decision lock, preserving IDs and user outcomes; ambiguity requires review. No relational migration/backfill is introduced. Readers/evaluation/web drafts handle empty returns before admission broadens; rollback to older readers is incompatible with new one-way records and requires disabling search and a forward fix. See [implementation and supplier limits](hosted-live-search.md).

## Bounded flight coverage semantics — 21 October 2026

The existing private run owns a versioned search plan and query scopes in coverage JSONB, with the same deletion/retention boundary as the run. Scope is identified by the existing `(run_id, attempt)` key and committed with intent before dispatch; the attempt ledger remains authoritative for success/failure/uncertainty. Per-pair coverage distinguishes combined scope from individual queries, incomplete return expansion, budget omission and unknown outcomes; none establishes market absence or bookability. Old scopes are not backfilled from current criteria. Legacy queued work preserves its combined plan. No relational migration, ownership change, observation rewrite or quota relaxation is introduced; plan-aware deployment/rollback requires draining older workers. See the [flight guide](hosted-live-search.md#scope).

## Trip party size and screenshot reports

`trips.payload.adults` is the owner's current planned adult count. It is independent
of represented traveler records, member access and the participant assignments
pinned to itinerary items or expenses. `update_trip` changes the count under the
trip's existing lifecycle revision and retry rules. Party-size mismatch is computed
against each decision's criteria at read time. Past criteria, observations, selections
and booking reports retain their exact basis.

Screenshot/manual flight reports are private `user_reported` observations authored
by the authenticated account. They use `external.report` for the type, reference and
optional separate-ticket evidence, and `external.reportedPrice` for the original
amount and basis. Missing party size, mandatory costs and supplier availability
remain unknown. The report follows the existing decision/observation retention rules.
No screenshot file or synthetic source URL is required. Both additions use existing
JSON fields and require no backfill.

## Assistant-sourced flight evidence

Migration 017 extends observation provenance with `assistant_sourced_unverified` and requires an authenticated author and no native run reference for that value. The stored reported price is under `external.reportedPrice`. The database requires the outer price fields to indicate an unknown quote so pre-017 evaluators keep the party total unresolved. The existing owner-private flight decision, candidate identity and immutable observation IDs still control access, disposition, history and deletion. A normalized payload match within the same candidate and provenance reuses prior evidence under the decision lock. Different evidence appends an observation. Selections keep their original observation and evaluation. Research links remain private when a user drafts a tentative shared itinerary item.

Only permitted structured evidence belongs in the owning trip's research history. The workflow excludes sources that forbid storage or redisplay or require expiry sooner than the trip's existing retention boundary. The caller must establish those rights before import. Currency, reported price scope, party basis and availability preserve the source's meaning. No complete fare, confirmed inventory, booking or baggage entitlement is inferred. Existing rows need no backfill. Deploy migration 017 before enabling ingestion and use forward recovery once imported observations exist, since earlier readers lack the provenance and comparison rules.

### Sourced accommodation comparison (Issue #9, 25 October 2026)

The typed lodging slice reuses trip-owned decisions, stable candidates, immutable criteria/observations and frozen selections. New nullable observation/selection actor fields preserve unknown authorship for legacy records and record the authenticated actor for new stays. Existing decisions default to `flight`; `stay` is an explicit kind, never an airline offer with overloaded fields. Adding an option creates a distinct candidate; display labels and generic source links never auto-merge properties. An explicit append uses the existing candidate ID and checks normalized listing/configuration identity, preserving meaningful URL parameters. Missing/conflicting identity requires a deliberate review anchored to the latest observation, a same-configuration acknowledgement and a reason. Nullable observation `identity_review` records that reconciliation and retains earlier evidence; it does not silently rename or reassign a property. Candidate shortlist/rejection rationale is current research context, while selection rationale/evaluation pins the chosen observation as of approval.

One observation covers exact dates and the whole adult party/all units. Hotel room combinations and entire homes are distinct configurations. An empty `units` array means no layout has been recorded, for either kind; bed count and capacity are then unknown. Supplied units still require names and positive counts; an entire home's recorded layout is exactly one unit with count one. Bed count, stated sleepable places, unknown capacity, mandatory cost completeness and refundable deposits have different meanings. Missing prices, fees, inclusion basis or capacity are unknown, not zero or compliant. No supplier verification or booking is inferred from a source URL or reported availability.

A protected `stay_itinerary_links` relation pins trip/decision/candidate/observation/selection/item identity and the approval-time evidence. One selection can create at most one linked tentative item; subsequent research or selection cannot rewrite it. Direct manual item edits/reporting remain separate from the frozen research origin. Owner reads recover the link; member/anonymous projections omit private research and the origin snapshot. Archive retains evidence and rejects a linked reported-booked stay item, including a removed item whose report remains. Existing confirmed trip deletion removes the relation with its trip graph. No retained supplier raw response or new retention promise is introduced.

Migration 013 is additive and preserves flight IDs/payloads; no deterministic backfill from free-text stays is possible or attempted. Forward recovery is preferred once stay decisions exist because old flight-only readers cannot safely interpret the new kind. See the [feature contract and verification boundaries](accommodation-comparison.md).

### Sourced dining comparison (Issue #10, 27 October 2026)

Dining reuses the owner-private research graph with explicit `dining` kind, fixed date/meal/whole-adult-party criteria, stable restaurant candidates, immutable observations and selections. Adding always creates a separate candidate; appending requires a stable candidate ID and consistent source/name/location or anchored human identity reconciliation. Dietary requirements describe requested fit, not medical safety; unknown or unsupported requirements cannot become confirmed suitability.

An observation distinguishes per-person estimates from whole-party estimates. Only an explicit party basis permits multiplication; mandatory charges have their own inclusion and amount basis. Incomplete cost, currency/date/meal/party mismatch and unknown service charges never become a complete cheapest total. A dated menu, reported group suitability and reported table availability are separate evidence. Missing availability is unknown, never sold out. A reported reservation-page URL records its source/time; a homepage or unknown link is labelled as such and never proves a table exists. No URL is fetched by saving it.

`dining_itinerary_links` pins selection/observation/candidate/decision/trip to one tentative restaurant item, reusing the composite integrity constraints from 013. Retries cannot duplicate or resurrect removed items; new research cannot rewrite the selected evidence, itinerary or a booking report. Private rationale/dietary evidence/history stay owner-only; the shared item contains only venue/date/time/location, a practical uncertainty note and source link. Archive protects linked reported bookings; confirmed trip deletion cascades links and removes research. Retention follows the owning trip; no raw supplier responses are retained.

Migration 014 extends the kind constraint and adds the service-only RLS-protected link table; no backfill or production application is implied. Old code cannot interpret dining decisions, so use forward recovery after records exist. Existing stay/flight payloads and IDs remain unchanged.
