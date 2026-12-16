# Backend lifecycle (WANDIT-184)

Each V2 project gets one hidden Supabase project at creation (D18). A
running Supabase project costs money also when nobody uses it (D3). This
file tells how wandit bills a running backend, pauses an idle backend or
the backend of a payer with no credits, wakes it again, deletes it after a
project delete, and limits the number of backends per payer.

The idle windows and the grace window are provisional defaults from D3.
The code reads them, the sweep cap, and the backend limits from
`BACKEND_DEFAULTS` in
`apps/server/src/modules/app-builder/domain/backend-lifecycle.ts`. The
hosting rates are in `domain/backend-hosting.ts` (section "Billing").

## States

The `app_backends.status` column holds the state. Each write is a
compare-and-set in `AppBackendsRepository`, so two writers never undo
each other.

| State | Meaning | Who writes it |
| --- | --- | --- |
| `creating` | The provisioning task creates the Supabase project. | `BackendsService.provisionBackend` (insert, or a retry of an `error` row) |
| `active` | The project runs. | The `provision-backend` task (`markActive`); a finished restore (`markRestored`) |
| `paused` | Supabase paused the project. It costs no compute. | The pause sweep (`markPaused`, only from `active`) |
| `restoring` | A restore call went out. Supabase brings the project up. | The Cloud tab restore and the turn wake (`markRestoring`, only from `paused`) |
| `deleting` | The project of the backend is deleted. The Supabase project waits for the grace window. | The `delete-app-project` task, or the sweep for an orphaned backend (`markDeleting`) |
| `deleting`, `ref` null | Terminal. The Supabase project is gone. | The pause sweep (`markDeleted`) |
| `error` | Provisioning failed, or a `creating` row had no write for 30 minutes (`backend_provision_timeout`), or a restore failed: Supabase reported `RESTORE_FAILED` or `REMOVED`, or the project was still not up 10 minutes after the restore call (`backend_restore_failed`). | The `provision-backend` task (`markError`); `GET cloud/backend` and the sweep (`markCreatingTimedOut`, only from `creating`); the wake, `GET cloud/backend`, and the sweep (`markRestoreFailed` and `markRestoreTimedOut`, only from `restoring`) |

`markActive` and `markError` never change a `deleting` row. A project
that is deleted while its backend is provisioned keeps `deleting`, so the
sweep still deletes the Supabase project; the provisioning task then
answers `skipped` and writes no audit row.

## Retry of a failed backend

`POST cloud/backend` on an `error` row provisions it again. The Cloud tab
shows the "Try again" button for this. Each new chat message
(`TurnsService.create`, no wait) also calls `provisionBackend`, so an
`error` row gets a new run without the Cloud tab.
`writeCreatingWithinLimit` moves the row back to `creating` under the
per-payer lock, with the same plan check as a new row, because an
`error` row is not in the count. The update is a compare-and-set on
`error`, so a second click or message starts no second run. The row
gets a new request key, so the new run gets a new Trigger idempotency
key. Every write of the runtime (`markCreated`, `markActive`,
`markError`) applies only while the row holds the request key of its
run, so a run of the old key cannot change the retried row.

The retry keeps the ref. The new run reads the status of that project
first:

- A running or coming-up project is reused. A paused (`INACTIVE`) or a
  `RESTORE_FAILED` project gets one restore call. Its data stays.
- An `INIT_FAILED` project never came up and holds no data. The run
  deletes it, then creates a new project.
- A `REMOVED` project, or a 404, is gone. The run creates a new project.

The create call gets one fetch only: a retry after a lost answer could
create a second paid project that no row holds. A reused project that was
active before (the row has an anon key) keeps its schema and its auth
config: the run skips the base schema and the auth step, so a migration of
the app or a published auth URL stays. A reused project that never went
active gets both again; the base schema (`0000_base.sql`) can run twice.

A `creating` row with no write for 30 minutes (longer than the 15 minute
`maxDuration` of the task plus a queue wait) moves to `error` with
`backend_provision_timeout` on the next `GET cloud/backend` or sweep run
(`markCreatingTimedOut`). This ends a run that never started or stopped
without a status write, and the Cloud tab shows "Try again".

Before a create call, the run looks for a live project named
`wandit-<projectId>` (`GET /v1/organizations/{slug}/projects?search=`,
checked in the Supabase OpenAPI on 2026-10-04 as
`v1-get-all-projects-for-organization`). A create call whose answer was
lost leaves such a project on no row; the run adopts it with the password
that it stored before that call. The create call gets no retry after a
timeout or a 5xx; a 429 still retries, because the upstream ran nothing.
An `INIT_FAILED` project of a row that went active before is not deleted:
the run fails and keeps it for an operator.

The enum has no `deleted` value. A `deleting` row without a ref is the
terminal state, so the Cloud tab contract and the web states stay as
they are.

## Activity

`app_backends.last_active_at` is the activity stamp. `touchActive` writes
it, only on an `active` row. Four events stamp it:

- The end of a builder turn, a failed or stopped turn too (`finishTurn`
  in `builder-turn.runtime.ts`).
- A publish or a rollback that went live (`runPublishApp` in
  `publish-app.runtime.ts`).
- A Cloud tab panel read (`CloudService.requireActiveBackend`).
- An agent backend tool call (`resolveActiveBackend`).

A wake (`markRestored`) and provisioning (`markActive`) also set the
stamp. A failed stamp logs `backend.touch-failed` and never fails the
caller.

Limits of the stamp:

- Wandit cannot see the traffic of a published app. A published app with
  real users and no builder activity pauses after the published window.
  The longer window is the only guard.
- A pause stops the `pg_cron` jobs of the project until the next wake.
- A turn that starts after the idle window, or while its payer has no
  credits, and runs across 03:00 UTC can see its backend paused in the
  middle of the turn. The next turn wakes it.

## Windows

| Window | Default | Env override |
| --- | --- | --- |
| Idle days before the sweep pauses an unpublished backend | 7 | `BACKEND_IDLE_DAYS` |
| Idle days before the sweep pauses a published backend (ESTIMATE) | 30 | `BACKEND_IDLE_DAYS_PUBLISHED` |
| Grace days between `deleting` and the Supabase delete | 7 | none |

A backend counts as published when its project has an `active` row in
`deployments`. WANDIT-178 writes that row for a V2 app. A row that never
got a stamp counts from `created_at`: creation alone is no activity. A
row exactly on the window stays until the next run.

## Pause sweep

The Trigger task `backend-pause-sweep` runs every day at 03:00 UTC. It has
its own queue at concurrency 1, so it never takes a slot of the
provisioning queue. It runs one attempt with `maxDuration` 3600 s.

1. It runs every step in the Trigger.dev PRODUCTION and STAGING
   environments. In DEVELOPMENT it runs only the steps that a restore can
   undo: a dev worker can read a database that holds refs of another
   environment. There it never bills, never pauses for no credits, never
   deletes a Supabase project, and never stops the backend of a published
   app. An expired `deleting` row gets the pause of step 10 in place of
   the delete. In another environment it logs
   `backend.pause-sweep.environment-skipped` and does nothing.
2. Without `SUPABASE_PLATFORM_TOKEN` or `SUPABASE_PLATFORM_ORG_ID` it logs
   `backend.pause-sweep.unconfigured` and does nothing.
3. It reads the candidates in one query. Each candidate has a ref:
   - every `active` row: the meter bills it, and the idle rule picks the
     idle ones;
   - every `creating`, `restoring`, and `deleting` row;
   - every `error` row without the stopped mark (`paused_at` null). A
     restore call clears the mark of the idle pause;
   - every row with unbilled hosting time (`compute_billed_through` set);
   - every row of a soft-deleted project.
4. **Orphans.** A backend of a project deleted more than one day ago that
   is not `deleting` moves to `deleting` now (`markDeleting`), and an
   `active` project gets a pause. This catches a failed delete step and the
   projects deleted before WANDIT-184.
5. **Stale restores.** For a `restoring` row it reads the Supabase status
   (a 404 counts as `REMOVED`). `ACTIVE_HEALTHY` moves the row to `active`
   (`markRestored`);
   `RESTORE_FAILED` or `REMOVED` moves it to `error`. Any other status on
   a row that entered `restoring` more than 10 minutes ago also moves it
   to `error` with `backend_restore_failed` (`markRestoreTimedOut`). The
   restore start is `updated_at`: every other write to a `restoring` row
   also moves it out of `restoring`.
6. **Stuck creates.** A `creating` row with no write for 30 minutes moves
   to `error` (`markCreatingTimedOut`), so the next run stops its project.
7. **Failed backends.** A failed provisioning or wake can leave a project
   that runs and costs money. For an `error` row it reads the Supabase
   status; a 404 counts as `REMOVED`. `ACTIVE_HEALTHY`, `ACTIVE_UNHEALTHY`,
   or `PAUSE_FAILED` gets the pause call, after one more read of the row:
   a row that a retry moved since the list read keeps its project. When a
   retry moves the row during the pause call, the sweep sends a restore to
   undo the pause.
   Then the row gets the stopped mark: `paused_at` is set and the row
   stays `error` (`markErrorProjectStopped`), with the audit row
   `backend.paused`. `INACTIVE`, `INIT_FAILED`, `REMOVED`, or
   `RESTORE_FAILED` gets only the mark. Any other status waits for the
   next run. The mark keeps a stopped project out of the next runs; a
   retry clears it.
8. **Hosting meter.** With billing on (`GENERATION_BILLING_MODE` is not
   `off`), in PRODUCTION and STAGING, it bills the hosting of every row
   with a cursor (section "Billing"). It runs before the pauses, so the
   balance read of step 9 holds the debit of the last day.
9. **Pauses.** With billing on, and not in DEVELOPMENT, it first pauses the
   `active` backends of live projects whose payer has a settled balance of
   0 or less. This also applies to a published app, with no grace (G4).
   One balance read per payer: a team can own many backends.
   A failed read logs `backend.pause-sweep.balance-check-failed`, and the
   rows of that payer run until the next day. Then the idle backends. Each
   pause is `POST /v1/projects/{ref}/pause`, then `markPaused`, then the
   audit row `backend.paused` with `reason` `no_credits` or `idle`. When
   the pause call fails, it reads the status: `INACTIVE` or `PAUSING`
   means Supabase paused the project, and the row follows. With billing
   on, the meter then bills the open window up to the pause.
10. **Deleted projects that still run.** A `deleting` row inside the grace
   window without the stopped mark can still run. Two causes: a delete
   during `creating`, `restoring`, or `error`, or a failed pause at delete
   time. The sweep reads the Supabase status and applies the status rule of
   step 7. A running project gets the pause call, then the stopped mark
   (`markDeletingProjectStopped` sets `paused_at`). It also gets the audit
   row `backend.paused` with `reason` `deleted`. A stopped or removed project
   gets only the mark. The mark keeps the row out of the next runs.
11. **Deletes.** In PRODUCTION and STAGING only, it deletes the `deleting`
   backends past the grace window. First it deletes the `project_secrets`
   rows of the project, a second try of the delete step. Then it calls
   `DELETE /v1/projects/{ref}` (a 404 counts as done), then `markDeleted`,
   then it writes the audit row `backend.deleted`. The audit row keeps the
   ref. A throw keeps the ref, so the next run tries again.
12. Each step except the meter takes at most 500 rows (`sweepBatchCap`).
   Above the cap it logs `backend.pause-sweep.capped` with `action` and
   `left`; the next day continues. The rows of a payer with no credits come
   before the idle rows in the pause step. The meter has a time budget of
   30 minutes in place of a cap. A failed row logs and the loop continues.

The completion line `Backend pause sweep completed` carries the counters
`scanned`, `orphaned`, `orphanFailed`, `restored`, `restoreFailed`,
`restoreTimedOut`, `restoreCheckFailed`, `creatingTimedOut`, `errorPaused`, `errorMarked`,
`errorCheckFailed`, `hostingBilled`, `hostingClosed`, `hostingFailed`,
`hostingLeft`, `outOfCredits`, `balanceCheckFailed`, `idle`, `paused`,
`pauseFailed`, `deletingPaused`, `deletingMarked`, `deletingCheckFailed`,
`expired`, `deleted`, and `deleteFailed`. The query has no order, so rows
that fail every run can keep the cap slots of a step (a LIMIT in the code).

Both Supabase paths were checked in the Supabase OpenAPI
(`https://api.supabase.com/api/v1-json`) on 2026-09-25:
`v1-pause-a-project` and `v1-delete-a-project`.

## Wake

- **Turn start.** `runBuilderTurn` reads the backend row before it boots
  the sandbox. A `paused` row gets `POST /v1/projects/{ref}/restore`
  and `markRestoring`. When the restore call fails, one status read
  decides: a project in `ACTIVE_HEALTHY`, `COMING_UP`, or `RESTORING` only
  needs the wait. A `paused` or `restoring` row then gets one status
  read every 5 s. At `ACTIVE_HEALTHY` the row moves to `active`
  (`markRestored`) and the turn writes the Supabase URL and anon key to
  the sandbox `.env`. `RESTORE_FAILED` or `REMOVED` ends the wake at once and
  moves the row to `error`. The turn card shows the `sandbox_waking`
  status with the message `Waking up the database`. A cancel during the
  wake stops it, and the turn ends `canceled` before any sandbox boots.
- **Ceiling.** The status poll runs at most 180 s. The restore call and
  the last status read can each add about 60 s, so a turn waits at most
  about 300 s. After that, or when the restore fails, the turn runs
  without the database and shows the note `Backend not ready yet`. A slow
  database never fails the turn. Without the Supabase platform env no
  wake starts.
- **Cloud tab.** `POST cloud/backend/restore` sends the restore call and
  moves the row to `restoring`. A failed call reads the status the same
  way as the turn wake. `GET cloud/backend` reads the Supabase
  status of a `restoring` row: `ACTIVE_HEALTHY` moves it to `active`,
  `RESTORE_FAILED` or `REMOVED` to `error`, and a wake older than 10
  minutes to `error` too. The Cloud tab then shows "Try again". The daily
  sweep ends a restore that nobody reads.
- The agent backend tools never wake a backend. They answer
  `backend_paused`.

## Project delete

The `delete-app-project` task runs the backend step after the Worker
delete:

1. It moves the row to `deleting` and sets `deleting_at`. This comes
   first, so the sweep deletes the Supabase project also when the pause
   fails.
2. It pauses an `active` project at once, so the grace window costs no
   compute. A `creating`, `restoring`, or `error` project can still run.
   A provisioning run that ends on a `deleting` row pauses its project at
   once. Else the sweep pauses it at its next run (step 10). The user pays
   the hosting up to `deleting_at` only.
3. It deletes every `project_secrets` row of the project.

The audit row `project.deleted` carries `backend` (`paused`, `deleting`,
`skipped`, or `error`) and `secretsDeleted`. A backend that a user
claimed must stay. WANDIT-199 adds the claim flag; until then every
backend goes.

## Entitlement

`BackendsService.provisionBackend` checks the plan before it inserts a
new row or retries an `error` row. The payer is the org of an org
project, else the user. `writeCreatingWithinLimit` runs the project row
check, the count, and the write in one transaction under a Postgres
advisory lock per payer, so two parallel creates cannot both pass the
limit.
`countActiveForOwner` counts the payer's rows in `creating`, `active`,
`paused`, or `restoring`, on projects that are not soft-deleted.

| Payer | Backends (`backendLimitFor`, `BACKEND_DEFAULTS.backendsPerPaidOwner`) |
| --- | --- |
| Free owner | 0 |
| Paid personal owner | 1 |
| Paid team | 10 |

A paid owner has a subscription past its first payment, or one top-up of
10 USD or more. Its net top-up credits must also be 100 credits or more
(`PaidOwnerRepository.isPaidOwner`). A refund of the top-up makes the pool
free again. The meter bills each running minute (section "Billing"). So
the limit only caps the exposure. The task `zero-credit-pause` pauses the
backends of a payer with no credits a short time after the debit. The daily
sweep is the fallback.
`BACKEND_LIMIT_OFF=true` skips the limit on staging and on a local API.

At the limit the call throws `BackendLimitReachedError`: HTTP 403 with
the code `BACKEND_LIMIT_REACHED` and the message `Backend limit reached:
this workspace allows <limit>`. `BackendsService` logs
`supabase.provisioning.limit-reached`. Project creation catches the error
and creates the project without a backend. `POST cloud/backend` answers
the 403 with `details: { plan, limit }`. The Cloud tab shows a text that
names the plan and the limit, with a link to the billing page. The Stripe add-on and the
`extra_backend_slots` column are not built.

## Billing

The payer pays each running minute of a backend at the Supabase cost plus
20 percent (founder rule F2, D3). The operation is `backend_hosting`
(registry mode `measured`, unit `minute`, root only, no reserve). The
rates and the math are in `domain/backend-hosting.ts`. The meter step of
the sweep is `trigger/backend-hosting-meter.ts`.

Rate card (Supabase for Platforms, Nano compute), in USD micros (uUSD,
1 USD = 1,000,000 uUSD):

| Line | Rate | Source of the count |
| --- | --- | --- |
| Compute | 500 uUSD per minute (0.030 USD per hour) | The row clock: the time in `active` |
| Storage | 21,000 uUSD per GB-month, prorated per minute (1 GB = 10^9 bytes, a month of 30 days) | One read-only SQL: the database size plus the Storage objects |
| Edge Functions | 2 uUSD per call | One logs count of the window, only for a project with a function |
| Auth users | 3,250 uUSD per monthly active user | The month-to-date delta: `mau_month` and `mau_billed` |

Price rule: centi-credits = ceil(costUsdMicros x 12 / 10,000)
(`vendorCostToCentiCredits`). That is the cost plus 20 percent at 10
credits per USD. Compute alone gives:

- 1 hour: 30,000 uUSD, 36 cc.
- 1 day: 720,000 uUSD, 864 cc.
- 730 hours: 21,900,000 uUSD, 26,280 cc (262.8 credits, 26.28 USD of
  top-up).

Cursor. `app_backends.compute_billed_through` holds the end of the billed
time. `markActive` and `markRestored` set it when the backend can serve.
`markRestoring` clears it. Migration 0106 set it to the migration time on
each `active` row, so no debit covers the time before go-live. One window
is [cursor, next UTC midnight). A running backend pays complete UTC days
only. A paused or deleted backend pays up to the earliest of its pause,
`deleting_at`, and the project delete. Then the cursor moves to null. One
run bills at most 7 windows of one backend (`HOSTING_WINDOWS_PER_RUN`).
After each debit, a compare-and-set (`advanceHostingCursor`) moves the
cursor to the window end. The window end is a pure function of the
cursor, so a repeat run computes the same key and the same minutes.

Keys. The usage event has the key `backend-hosting:<ref>:<window start
ISO>`. The ledger debit has `settle:<eventId>`, and the evidence row has
`supabase:<ref>:<window start ISO>`. `MeteringService.recordPostpaidUsage`
writes them in one transaction: one `reconciled` event (`provider`
`supabase`, `model` `nano`, `attempt_ref` the ref,
`reconciled_cost_usd_micros` the vendor cost), one debit with overdraft,
and one evidence row with the minutes and the rate. A repeat with the
same key returns the first event and debits nothing. The debit of one
event stops at 100,000 cc. The payer is the organization of a team
project, else the owner. The monthly member limit does not count this
operation.

Not billed. The platform pays these costs (LIMIT marks in the meter):

- Egress and log volume: the Management API gives no data source.
- The time in `creating`, `restoring`, and `error`, and the time after a
  project delete.
- The storage, function calls, and auth users of a window that a pause or
  a delete closes, and of a usage read that failed. These windows bill
  compute only.
- A size above Nano: the meter bills it at the Nano rate. The meter does
  not read the size of a project. The sweep logs
  `backend.hosting.instance-size-not-nano` only when
  `SUPABASE_PLATFORM_INSTANCE_SIZE` names a size above Nano. A backend made
  before go-live is Micro (the old default). See the deploy step below.
- The sign-up code emails through Resend (D41).

A payer with no credits. Each debit and each revoke that leaves a settled
balance of 0 or less starts the Trigger task `zero-credit-pause` for that
payer. It suspends the published apps with the reason `billing`, then it
pauses each `active` backend, with no grace. It reads the balance again
before and after each stop, so a top-up stops the run. When the top-up
lands during a stop, the run takes back that one stop: it lifts the
suspension, or it restores the backend and moves the row to `restoring`.
It skips a backend with a live turn and tries again for about 5 minutes.
The daily sweep pauses each backend that the task missed. A later top-up
does not wake a paused backend: the owner restores it in the Cloud tab, or
the next turn wakes it. The task also starts when a new backend becomes
active, because it skips a `creating` row.
The debit of the last hours stays as a negative balance. `POST
cloud/backend` (a new backend, or a retry of an `error` row) and `POST
cloud/backend/restore` refuse such a payer with 402
(`CreditsService.assertPayerCanSpend`). The turn wake runs after the turn
credit hold.

Log lines: `backend.hosting.debit-failed` (the next run bills the same
windows), `backend.hosting.usage-read-failed` (the window bills compute
only), `backend.hosting.row-moved` (a restore moved the cursor), and
`backend.hosting.budget-reached` (the next day bills the rows left).

Compare with the Supabase invoice. Run this query on the production
database after the invoice of a month arrives. It selects the previous UTC
month. Compare `cost_usd` of each ref with the invoice line of that
Supabase project. The query filters on `windowStart` of the snapshot, not
on `created_at`. The sweep debits a UTC day at 03:00 UTC of the next day.
So the debit of the last day of a month has a `created_at` in the next
month. A catch-up run also debits up to 7 old windows. One window never
crosses a UTC midnight, so `windowStart` gives the month of its minutes.

```sql
select attempt_ref as ref,
  sum(reconciled_cost_usd_micros) / 1e6 as cost_usd,
  sum(final_credits) / 100.0 as credits
from ai_usage_events
where operation = 'backend_hosting'
  and (pricing_snapshot->>'windowStart')::timestamptz
    >= date_trunc('month', now() - interval '1 month', 'UTC')
  and (pricing_snapshot->>'windowStart')::timestamptz
    < date_trunc('month', now(), 'UTC')
group by 1
order by 2 desc;
```

Deploy step (before migration 0106). Change each old backend to Nano.
Before this release, the default size was Micro, and a Micro project never
scales to zero. The meter bills every backend at the Nano rate.

1. Run `SELECT ref, status FROM app_backends WHERE status IN ('active',
   'paused', 'restoring', 'error')` on production.
2. For each ref, read the compute size with `GET
   https://api.supabase.com/v1/projects/<ref>/billing/addons` and the header
   `Authorization: Bearer <SUPABASE_PLATFORM_TOKEN>`. Or read it in the
   dashboard (Project Settings, Compute and Disk).
3. When the size is not Nano, send `PATCH
   https://api.supabase.com/v1/projects/<ref>/billing/addons` with the body
   `{"addon_type": "compute_instance", "addon_variant": "ci_nano"}`. The
   project stops for about 2 minutes.
4. A paused project can refuse the change. Then do the change after its
   next restore.
5. When Supabase refuses the change, record the ref. The platform then
   pays the Micro price of that project.

## Operator steps

Do these steps only on staging first. Never print or paste the platform
token into a ticket or a chat.

**Pause one backend by hand.**

1. Read the row: `SELECT id, ref, status FROM app_backends WHERE
   project_id = '<projectId>'`. Continue only when `status` is `active`.
2. Send `POST https://api.supabase.com/v1/projects/<ref>/pause` with the
   header `Authorization: Bearer <SUPABASE_PLATFORM_TOKEN>`.
3. Write the row: `UPDATE app_backends SET status = 'paused', paused_at =
   now() WHERE project_id = '<projectId>' AND status = 'active'`. The next
   sweep bills the hosting up to `paused_at` and clears the cursor.

**Wake one backend by hand.** Click restore in the Cloud tab, or start a
turn on the project. Both call the restore and finish the wake. Without
the web app:

1. Send `POST https://api.supabase.com/v1/projects/<ref>/restore` with
   the same header.
2. Write `UPDATE app_backends SET status = 'restoring', updated_at = now(),
   paused_at = null, compute_billed_through = null WHERE project_id =
   '<projectId>' AND status = 'paused'`, as `markRestoring` does.
   Without the `updated_at`, the next sweep or Cloud tab read ends the wake
   at once.
3. The next `GET cloud/backend` or turn start moves the row to `active`.
   `markRestored` starts the hosting cursor again.

**Test the sweep on staging.** Set `BACKEND_IDLE_DAYS=0` on the staging
Trigger.dev environment, run `backend-pause-sweep` from the Trigger.dev
dashboard, and check the pause in the Supabase dashboard. Start a turn on
a paused project and watch the wake. Remove the override after the test.

The restore time is UNVERIFIED (expect minutes). Write the measured time
into this file after the staging test; the 180 s wake ceiling depends on it.
