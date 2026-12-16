# App builder (V2)

The V2 app builder produces a full web app inside a persistent sandbox,
driven by a coding-agent harness. V1 page projects never touch this module
(D11). `app.module.ts` loads it only when `V2_BUILDER_ENABLED=true`. On the
Railway environment `production`, `closeV2BuilderInProduction` in
`packages/env/src/server.ts` forces that switch to false. Every
route is additionally gated by `V2BuilderEnabledGuard` (product setting
`v2BuilderEnabled`).

## Stack

- The generated web app is a TanStack Start app (D15).
- Each published app runs as one Cloudflare Worker (D15, WANDIT-200).
- The harness is the Claude Code adapter of the AI SDK `HarnessAgent`
  (D17). `V2_HARNESS` selects it; OpenCode comes later without a code
  change.
- The default model comes from `V2_DEFAULT_MODEL` (D10). Since
  2026-10-17 it can be the Paper Instruments model
  `paperinstruments/ultramarine-1-flash`. A turn on a model that is not
  Claude (Paper, or a gateway model such as DeepSeek or GLM) sends every
  Claude Code call, also helper and subagent calls, to it. The harness
  then turns off the experimental betas and tool search. The native
  WebSearch is off for every model: the LLM proxy does not bill it. The
  `web_search` host tool (Exa) is the one search. The native WebFetch is
  off for every model too: it runs in the sandbox behind the egress policy
  and fails on most hosts. The `web_fetch` host tool (Firecrawl) is the one
  fetch.
- Claude Code compacts the conversation by itself. On a 1M-window model,
  Claude or not, it compacts at 450,000 tokens: the harness adds the `[1m]`
  suffix and sets `CLAUDE_CODE_AUTO_COMPACT_WINDOW`. Haiku 4.5 has a 200K
  window and compacts at 167,000. The LLM proxy drops the 1M beta for a
  model that is not Claude. At each turn end the bridge fork reads Claude Code's own count.
  The task writes it as the `data-turn-context` part. The composer shows it
  as a context ring; the warning tone starts 50,000 tokens before the
  compaction point.
- The turn stream is the Trigger.dev stream `ui`, read by the API and
  relayed as SSE (D20 — one box for the whole stream).
- The durable git store is code.storage (D21).

## Folder map

| Folder | Filled by |
| --- | --- |
| `domain/ports/` | WANDIT-162 (this issue): the interfaces below |
| `domain/errors/` | WANDIT-162: `V2BuilderDisabledError`, `SandboxForkNotSupportedError`; WANDIT-184: `BackendLimitReachedError` |
| `domain/` | WANDIT-184: `backend-lifecycle.ts`, the idle, delete, and entitlement rules; WANDIT-194: `mobile-build.ts`, the build status machine, the EAS identity, and the config plugin check; WANDIT-178: `app-build.ts`, the publish status machine; `app-recipe.ts`, the design recipe sentence of a web project; `app-theme-deal.ts`, the theme deal, the `set_theme` patch, and the web-app@1.1.0 gate; `app-theme-design.ts`, the prompts and the answer rules of the AI theme designer; D29: `isWritableCodePath` in `code-tree.ts`, the write deny list of the MCP `apply_changes` tool; security scan: `security-scan.ts`, the scan prompt, the host check and `findings.json` mappings, and the report sort and cap |
| `infrastructure/env/` | WANDIT-162: `requireV2Env` call-time checks |
| `infrastructure/sandbox/` | WANDIT-164: the Vercel `SandboxProvider`, env builder, template init; WANDIT-192: `template-profiles.ts`, one profile per platform; `app-theme-file.ts`, the read and write of `src/styles/theme.json`; D29: `guarded-file-writes.ts`, the symlink-safe file writes of `apply_changes` |
| `infrastructure/git/` | WANDIT-164: `LoggingRepoRestorer` placeholder; WANDIT-171: code.storage |
| `infrastructure/redis/` | WANDIT-167: the Redis `TurnLock` |
| `infrastructure/git/` | WANDIT-152/171: `CodeStorageGitStore`, `commitTurn`, `CodeStorageRepoRestorer` |
| `infrastructure/trigger/` | WANDIT-166/167: the `ui` stream writer/reader; WANDIT-175: the `delete-app-project` starter; WANDIT-178: the `publish-app` starter |
| `infrastructure/template/` | WANDIT-175: `TemplateVersionService`; WANDIT-192: one version per platform (the web file is required at boot, the mobile file is optional) |
| `infrastructure/mappers/` | WANDIT-175: `mapAppProjectRow` |
| `infrastructure/persistence/` | WANDIT-163: V2 schema spec; WANDIT-164: `sandbox_sessions` repository; WANDIT-175: `audit_events` repository; WANDIT-183: `app_backends` repository; WANDIT-185: `project_secrets` repository; WANDIT-200: `ProjectLivenessRepository`; WANDIT-184: the lifecycle writes of `app_backends` and `deleteAllForProject`; WANDIT-178: `AppPublishRepository`; D29: `McpAccessRepository` (the token user, the consent, and the project owner of one MCP call) and `BuilderTurnsRepository.findCardParts`; security scan: `SecurityScansRepository` (`security_scans`) |
| `infrastructure/supabase/` | WANDIT-183: the Management API client and the rate limiter; WANDIT-187: the interactive form, the Storage API calls, and the shared fake fetch; WANDIT-186: the function deploy, the bulk secrets, and the advisors calls; WANDIT-184: `pauseProject` and `deleteProject` |
| `infrastructure/cloudflare/` | WANDIT-200: the Workers for Platforms client, its fake, and `assetManifest` |
| `infrastructure/eas/` | WANDIT-194: `hostExec`, the EAS runner (eas CLI and GraphQL), and the build workspace |
| `infrastructure/langfuse/` | The OTLP exporter of the LLM proxy generations |
| `infrastructure/secrets/` | WANDIT-185: `secret-crypto.ts` (AES-256-GCM, the key ring) and `rotateProjectSecrets` |
| `presentation/http/controllers/` | WANDIT-162: health; WANDIT-167: turn routes; WANDIT-170: the preview-token route; WANDIT-174: cost caps; WANDIT-175: `POST /api/v2/projects`; WANDIT-185: the secrets routes; WANDIT-187: the Cloud tab routes; WANDIT-271: the Code view routes; WANDIT-178: the publish routes; the model list and the chat cost; D29: `McpController` (`POST /api/mcp`) and `McpTools`, the 12 MCP tools (docs/features/coding-agents-mcp.md); security scan: `SecurityScansController` (`GET .../security-scans/latest`) |
| `presentation/http/guards/` | WANDIT-162: `V2BuilderEnabledGuard`; D29: `McpTokenGuard`, the bearer token check of `/api/mcp`; the shared bucket constants and `findRateLimitDenial`, which the MCP tools also call |
| `application/` | WANDIT-166: the builder-turn task; WANDIT-169: host tools; WANDIT-171: versions; WANDIT-174: money; WANDIT-183: backends; WANDIT-165: the LLM proxy; WANDIT-170: the preview token; WANDIT-185: `ProjectSecretsService`; WANDIT-187: `CloudService`; WANDIT-186: the backend tools in `host-tools/backend/`, `AdvisorsService`, `BackendSecretsService`; WANDIT-271: `CodeService`; WANDIT-184: the activity stamps and the backend entitlement; WANDIT-178: `PublishService`; D29: `McpChangesService`, the `apply_changes` lock, write, and commit flow |

## Ports (`domain/ports/`)

- `SandboxProvider` — one persistent sandbox per project: exec, files,
  ports, preview URL, the harness session.
- `BuilderHarness` — the coding agent: create/resume a session, stream one
  turn (a prompt or a continuation), detach into `HarnessResumeState`,
  and suspend a paused turn with its pending cards.
- `HostToolRegistry` — the host-side tools the agent may call during a
  turn; `HostToolContext` carries the turn hold and the metering subject
  so paid tools bill under the turn.
- `TurnEventWriter` / `TurnEventReader` — the two ends of the `ui` stream
  (D20).
- `TurnLock` — the per-project lock serializing turns.
- `GitStore` / `RepoRestorer` — the code.storage repository and its push
  back into a fresh sandbox (D21). `GitFileReader` reads one committed
  file for the theme GET, and the committed tree and files for the Code view.
- `EasBuildRunner` — starts, reads, and cancels one EAS build (WANDIT-194).
- `MobileBuildTaskStarter` — queues the `mobile-build` Trigger task.

## Sandbox

Each V2 project owns one named sandbox on Vercel Sandbox (D1): region
`cdg1`, 2 vCPU / 4 GB, the vendor default image `vercel/sandbox/node:22`
(`VERCEL_SANDBOX_IMAGE` is unset; `tooling/sandbox-image/` is ready but
not selected). The `sandbox_sessions` row tracks the lifecycle; the
partial unique index guarantees at most one live row per project.

- `getOrCreate` is the only entry: it creates (row `creating` → `running`),
  reuses a live sandbox, and resumes a stopped one from its vendor
  snapshot. `resume` takes the same options — the caller always rebuilds
  the env from the per-run proxy token, and passes `backendUrl` from an
  `active` `app_backends` row; the provider never reads `app_backends`.
- Self-heal: the dev command runs in a restart loop, so a dev server that
  exits (an OOM kill, a kill, a config error) starts again 5 s later. A
  live row that is not `running` while the vendor sandbox runs is a start
  that died after the vendor call. `getOrCreate` then finishes that boot
  like a resume: policy push, dev server, `markRunning`, and a
  `sandbox.lifecycle.finish-boot` warning. A resume or a finished boot on
  a `creating` row also calls `RepoRestorer` first. That row follows a
  dead or failed start, so the disk can lack the repository.
  Limits: a live start in another process looks the same. A publish
  starts without the project lock. During the boot of a turn or a wake,
  it boots the sandbox a second time: a second dev loop, and `running`
  before the first boot ends. A dead rebuild of a `stopped` row finishes
  without the restore. A dead resume of a `running` row stays `running`, so no
  later start finishes its boot.
- `stop` keeps the last snapshot (`keepLastSnapshots: 1`) and marks the
  row stopped. `destroy` deletes sandbox, snapshots, and the live row.
  `fork` throws `SandboxForkNotSupportedError` until P6 (D13).
- Rebuild rule: the vendor snapshot is a disk cache; the git copy on
  code.storage is the source of truth (D21). When the named sandbox or its
  snapshot is gone, the provider boots a fresh one, applies the template
  archive (`ArchiveTemplateInit`), calls `RepoRestorer`, installs the
  packages of the project lockfile, and logs a `rebuild` warning. A deploy
  ships only the current archive, so an older pin gets that archive, and
  the restore puts back the project files. After `RepoRestorer`, and on
  each resume before the dev server starts,
  `TemplateInit.replaceOldTemplateFiles` replaces a
  `vite.config.ts` (WANDIT-281) or a `.claude/settings.json` (WANDIT-180)
  that is byte-equal to an old template version. The next turn commits the
  new file. An older pin keeps its `vite.config.ts`, because the current
  file imports a plugin that the project lacks. `LoggingRepoRestorer` is
  the placeholder until WANDIT-171.
- Template snapshot (first-turn latency): a new or rebuilt sandbox boots
  from a ready Vercel snapshot that already holds the template, its
  `node_modules`, the template commit, and the harness install. The boot
  takes about 4 s instead of about 70 s (template install plus the Claude
  Code install). The `template-snapshot` Trigger task builds one snapshot
  per platform every 10 minutes when none is ready; a failed platform
  fails the run. The name `wandit-template-<framework>-<16 hex>` hashes
  `TEMPLATE_SNAPSHOT_BUILD_VERSION`, the template files
  (`hashTemplateArchive`, file times ignored), the image, and
  `BuilderHarness.bootstrapKey`, so a change of any of them gives a new
  build. Increase the build version when the build steps change. The name
  also hashes the `AGENT_BROWSER_PACKAGE` pin. The builder sandbox is not
  persistent and holds no env. It first installs agent-browser and its
  Chrome: it changes the apt mirrors to `https://` (the vendor firewall
  allows a host only over HTTPS), runs `npm install -g`, then
  `agent-browser install --with-deps`. Only this step reaches
  `TEMPLATE_SNAPSHOT_INSTALL_HOSTS` (the Ubuntu mirrors and Chrome for
  Testing). Then the policy narrows to `registry.npmjs.org` before the
  template and harness installs. The build checks the template commit and takes the
  snapshot on its first session, so a lost disk never becomes the
  snapshot. A snapshot expires 30 days after the last boot from it; a
  project sandbox made from it still resumes after that (checked on the
  vendor). The runtime passes `harnessKey` to
  `getOrCreate`; without it, or when no snapshot is ready, or when the
  vendor refuses the snapshot, the sandbox boots from the image as before.
  The template commit has a fixed date, so the same files give the same
  root commit in every sandbox.
- Template profiles (WANDIT-192): `TEMPLATE_PROFILES` in
  `template-profiles.ts` holds one profile per target platform: the
  `framework` (the archive prefix, `web-app` or `mobile-app`), the dev
  command, the dev port (5173 for Vite, 8081 for Metro), and the version
  file. The builder-turn runtime and `startSandboxWithoutTurn` (restore,
  wake, publish) pick the profile with
  `profileForFramework(project.framework)` and pass its dev command and
  port to `getOrCreate`. The dev port decides `previewHost`.
- Template files in a deploy: the `templates/<framework>-<version>.tar.gz`
  archives are not in git. The server `build` script runs
  `templates/pack-all.mjs` before `tsdown`. It runs `scripts/pack.mjs` of
  every template folder that has one, in name order, and skips a folder
  without one. So the Railway image has the archives under `/app/templates`.
  The Trigger deploy workflow runs `pack-all.mjs` too, and `additionalFiles`
  in `trigger.config.ts` copies `templates/*-*.tar.gz` and
  `web-app/supabase/migrations/*.sql` under `<build>/templates`.
  `TEMPLATE_VERSION_FILE_PATHS` and `TEMPLATE_ARCHIVE_DIR` both resolve from
  the working directory, never from the bundled file.
- Env allow-list: `buildSandboxEnv` emits only `SANDBOX_ENV_ALLOW_LIST`
  names — the per-run proxy values and `WANDIT_PREVIEW_HOST`. `ANTHROPIC_API_KEY`
  is always written empty; `VERCEL_SANDBOX_TOKEN`, signing keys, and
  service-role keys can never enter the sandbox.
- Backend values: `syncBackendEnvFile` writes `VITE_SUPABASE_URL`,
  `VITE_SUPABASE_ANON_KEY`, and their Expo copies `EXPO_PUBLIC_SUPABASE_URL`
  and `EXPO_PUBLIC_SUPABASE_ANON_KEY` to `<workspace>/.env`, only for an
  `active` `app_backends` row. They are not in the process env, because
  Vite and Expo CLI prefer a process value to a `.env` value. Vite restarts
  and Metro sends an HMR update when the file changes, so the running app
  gets the values with no restart code. The builder-turn runtime writes the
  file after `getOrCreate`; `startSandboxWithoutTurn` (restore, wake,
  publish) writes it after a boot; provision-backend writes it after
  `markActive` when the sandbox runs. provision-backend never pushes the
  egress policy: a push from that process deletes the proxy run-token rule of
  the harness session. A turn that started without an active backend adds the
  backend host itself on its keep-alive tick. The writer waits until the dev port answers,
  because a dev server watches `.env` only from then. It writes only when
  the content differs, because each write restarts Vite. git ignores
  `.env`, and the Code view never shows it.
- Egress is deny-by-default. `buildNetworkPolicy` emits the global allow
  list: `registry.npmjs.org`, fonts, `api.stripe.com`, `api.resend.com`,
  `maps.googleapis.com`, and `api.openai.com`. It adds the proxy host of
  `ANTHROPIC_BASE_URL`, the `<org>.code.storage` git host, and the
  `R2_PUBLIC_BASE_URL` host. It adds the project's own Supabase host, the
  hostname of `SandboxCreateOptions.backendUrl`, only while the backend is
  active (WANDIT-283). It adds the per-project hosts of
  `projects.networkAllowedHosts` (layer 3). The list has no
  `*.supabase.co`: it also reaches a Supabase project of an attacker.
  `request_network_host` denies every `supabase.co` and `supabase.com`
  host. The policy rejects a stored one other than the backend host. `SANDBOX_DENIED_RANGES`
  blocks link-local metadata, private, CGNAT, and loopback CIDRs (IPv4
  only — the vendor API rejects IPv6 CIDRs).
- `V2_SANDBOX_EGRESS_MODE` selects the mode: `strict` (default) applies
  the allow list; `open` allows every host but keeps the deny ranges —
  the fallback when the allow list breaks a turn. Every start logs
  `sandbox.network-policy.applied` with mode, host count, and rejected
  names (warn in `open`).
- `handle.setNetworkPolicy` replaces the whole vendor policy on the live
  sandbox without a restart. A resume always re-pushes the policy, because
  the snapshot may hold an old one. A plain reuse of a running sandbox
  compares the SHA-256 of the built policy with
  `sandbox_sessions.networkPolicyHash` and pushes only when they differ
  (WANDIT-253); the row keeps the hash of the last push. A vendor answer
  that carries no policy also gets the push: the harness session reads a
  missing policy as allow-all. The log line is
  `sandbox.network-policy.applied` or `sandbox.network-policy.unchanged`.
  The push has no proxy run-token rule, so it breaks a harness session that
  the harness host keeps between turns. The handle then reports
  `networkPolicyReplaced`, and the turn resumes from the stored state.
- `SandboxCreateOptions.onWake` fires once, before the slow work, when the
  sandbox really boots: a create, a resume, or a rebuild. A new or stopped
  row fires it before the vendor call; a running row fires it only after
  the vendor reports a create or a resume. A plain reuse never fires it.
- `handle.allowHost(host)` adds one host to the live allow list, for the
  `request_network_host` tool. It merges the host into the applied
  policy and routes through the live harness session, so the proxy
  run-token transformation the session added stays in place.
- `keepAliveIfRunning(projectId)` moves the vendor deadline of a running
  sandbox back to a full 30 minutes (WANDIT-164). The preview-token mint
  calls it. It uses the session call, so a stopped sandbox stays stopped.
- On every boot the provider adds `HOST=0.0.0.0` and a fresh
  `WANDIT_PREVIEW_HOST` (the current vendor host of `devPort`) to the dev
  command env; the vendor route only reaches a `0.0.0.0` listener. A
  `mobile-app` project also gets
  `EXPO_PACKAGER_PROXY_URL=https://p-<projectId>.<PREVIEW_DOMAIN>`
  (WANDIT-193): Expo CLI puts this fixed host in every manifest URL, and
  the preview proxy writes the phone host over it.
- Port additions in this slice: `SandboxCreateOptions` carries
  `ownerUserId` and `organizationId` (the provider writes them on the
  `sandbox_sessions` row it creates), and `SandboxLogger` is the narrow
  logger the lifecycle writes through.
- Vendor isolation: only `infrastructure/sandbox/` may import
  `@vercel/sandbox` or `@ai-sdk/sandbox-vercel` or emit a vendor host
  name; `vendor-isolation.spec.ts` enforces it by grep. Callers use the
  domain policy (`allowedHosts`, `deniedRanges`) and `handle.previewUrl`.
- Idle: `sandbox-idle-sweep` (Trigger cron, every 5 min, queue
  `sandbox-maintenance`) stops running rows whose `lastActiveAt` is older
  than `SANDBOX_IDLE_STOP_MINUTES` (20). The turn and each preview-token
  mint call `touchActivity`. An open preview mints every 14 minutes, so an
  old stamp means no turn and no open preview.

## Lock rule

The API sets and releases the Redis key `builder:lock:{projectId}` with a
compare-and-delete; the running task only refreshes it.

## Turn API (WANDIT-167)

Five routes under `/api/v2/projects/:projectId/turns`, all behind
`V2BuilderEnabledGuard`. The two `POST` routes also need the workspace
`project:update` permission; the three `GET` routes are reads, and the
service checks the scope:

- `POST /` creates a turn — the `agent_session` hold first, then the
  session, the lock, the `queued` row, the user message, and the task
  handoff — and answers with the turn's own stream: the
  `data-turn-created` part first, then the relayed chunks. The hold is
  the median of the project's last 10 settled `agent_session` events. A
  project with none gets the fixed 1400 cc. The hold is clamped to
  500..250_000 cc and the per-turn cap. The `data-turn-created` part
  carries the estimate: `credits` in whole credits, `basis` (`fixed`
  or `history`), `modelId`, and `multiplier` (the output-rate ratio
  over the default model). The optional `model` body field can name any
  model with a row in `LLM_MODEL_PRICES`; the plan does not limit it
  (staging and local only, see `docs/v2/runbook.md`). Another id answers
  400 `V2_MODEL_DENIED` (`resolvePickableModel`). So does a model in the
  admin setting `v2DisabledModels`. A default model with no
  price row answers 503 `V2_MODEL_UNPRICED` (a deploy error).
  A payer that is not a paid owner (`PaidOwnerRepository.isPaidOwner`)
  runs only `STANDARD_MODEL_IDS`: another model, picked or locked, answers
  403 `V2_MODEL_NEEDS_TOPUP` before the hold. Its send with no model and
  no lock runs `STANDARD_MODEL_IDS[0]`, not `V2_DEFAULT_MODEL`.
  The first turn of a chat locks its model tier. The lock is the model of
  the newest turn row of the chat that has one (`findLockedModelByChat`).
  `baseModelIdOf` maps a Fast row `<id>-fast` to its tier model `<id>`.
  After the first turn, a body `model` of another tier answers 409
  `V2_MODEL_LOCKED`. A switch to the Fast row or back is allowed: Fast keeps
  its own prompt cache, so the next message pays one cache write. A new
  pick in the tier with no price row answers 400 `V2_MODEL_DENIED`. A body
  with no `model` runs on the lock, and a locked model with no price row
  answers 409 `V2_MODEL_RETIRED`. The optional `thinking` field (`light`,
  `balanced`, or `deep`; absent means `balanced`) can change on each message,
  and the create-project body passes it to the first turn. It goes into the
  spec and the run token. On a Messages body that sends an effort, the proxy
  sets `output_config.effort`: `light` sends "medium", and `balanced` keeps the
  effort of Claude Code. `deep` sends "max" on an Anthropic model, and "xhigh"
  on other models: on Opus 5.5 only "max" changes the thinking. The proxy keeps
  the effort when thinking is off and on a `count_tokens` call.
  Two create-time stops refuse early: a project at its monthly cap
  answers 403 `PROJECT_CREDIT_CAP_REACHED` with `cap: "monthly"`, and a
  user holding three reserved `agent_session` events answers 429
  `TOO_MANY_ACTIVE_TURNS`. A parked `waiting` row streams as soon as
  promotion gives it a run. A turn paused on a `data-approval` card
  answers 409 `BUILDER_APPROVAL_PENDING` until the body carries
  `approval`. A turn paused on a question takes `answers` as the answer:
  one entry per `data-question` card, with `optionIds`, `text`, and
  `files`. Without `answers`, the message text answers the first
  question. Answer files pass the same owner check as attachments. The
  optional `targets` field holds at most 10 elements that the user picked
  in the preview (WANDIT-203). The user row keeps them as a `data-targets`
  part, and the task adds one "The user points at:" line per target to
  the prompt.
- `GET /estimate` answers `{ estimate }`: the hold that the next turn on
  the default model reserves, from the same `estimateTurn` as `POST /`,
  with no write. `estimate` is null when the deploy sets no default
  model. The composer shows it before send.
- `GET /:turnId/stream` relays one turn's stream from the first event. A
  row with no run id streams through the row poll, not `204`. The browser
  reopens this route after a cut (Railway closes each response at 15
  minutes) and drops the chunks it already has, by count.
- `GET /active/stream` is the `useChat` reconnect route: the active
  turn's stream, or `204` when the project has none. A row whose run id
  is not written yet streams through the row poll instead of `204`. The
  stream starts with a `data-turn-created` part with no estimate, so
  the browser knows the turn id after a reload and Stop can cancel.
- `POST /:turnId/cancel` CAS-moves the row to `cancelling`, cancels the
  run best-effort, releases the lock, settles to `canceled`, refunds the
  hold, and promotes the oldest `waiting` turn.

`GET` and `PUT /api/v2/projects/:projectId/cost-caps` (WANDIT-174) sit
behind the same guard and the `limits:manage` permission — an owner or
org admin, never a member. Amounts are centi-credits: `perTurnCapCredits`
defaults to 1_000_000 and accepts at most 250_000; `monthlyCapCredits` null
means no monthly cap. `GET` answers the row or the plan defaults; `PUT`
upserts and answers the row. A non-`v2_app` project answers 404.

`GET /api/v2/models` (`ModelsController`, behind the same guard) answers
`BuilderModelsResponse`: `defaultModel` (`V2_DEFAULT_MODEL` or null) and
`models`, every row of `LLM_MODEL_PRICES`. The builder model slider reads it.

Wire format — the D20 envelope is unwrapped for the browser (the task
keeps writing it on the `ui` stream): one `data:` line of JSON per frame,
no `id:`/`event:` lines, `: heartbeat` comments, `data: [DONE]` to end. A
`part` envelope passes through as the AI SDK chunk it carries;
`status`/`usage`/`error`/`done` become `data-turn-*` parts
(`turnDataPartSchema`), and `error` adds the AI SDK `error` chunk.
Response headers are the SDK's `UI_MESSAGE_STREAM_HEADERS` values plus
CORS. The Trigger read ends after 60 s of silence; the relay then checks
the row — terminal writes `data-turn-done` from the row, otherwise it
reopens the read and skips the event ids already sent.

Rules the code pins:

- One active turn per project. The Redis lock serializes the queue; the
  unique index `builder_turns_active_project_uq` backs it in Postgres.
- `agent_session` holds use `attemptRef = turnId`; every failure path
  refunds the hold before the error leaves the service, checkpoint
  debits included. A stopped turn settles the hold from the proxy rows
  instead. `GENERATION_BILLING_MODE=off` skips the hold.
- The task handoff is idempotent on `builder-turn:{turnId}` (TTL 1 h), so
  a retried create or a promoted requeue can never start a twin run.
- Only `infrastructure/trigger/` may import the Trigger streams API;
  `trigger-isolation.spec.ts` enforces this.
- `TurnStreamRelayService` copies the V1 SSE socket handling: 15 s
  heartbeats and backpressure on `drain`. It listens for `close` on the
  response, because Node destroys the request after its body. A reader
  failure closes the stream with no error frame, and the browser reopens it.

## Projects (WANDIT-175)

Four routes under `/api/v2/projects`, behind `V2BuilderEnabledGuard` and
the same workspace permissions V1 uses (`project:create`, read = any
member):

- `POST /` first reads the template version of `targetPlatform`
  (WANDIT-192): when the API booted without
  `templates/mobile-app/template_version`, a mobile create answers 503
  `MOBILE_TEMPLATE_UNAVAILABLE` and writes nothing. The service reads the
  files once, at boot. Then it checks attachments, the optional `model`
  (the turn rule: 400 `V2_MODEL_DENIED` or 403 `V2_MODEL_NEEDS_TOPUP` before any row), and the settled balance, and writes the project row (`engine = 'v2_app'`), the
  first chat, the first user message, and the `builder_sessions` row in
  one transaction. The first builder turn starts right after the commit
  and adopts that message row — a failed turn still answers 201 with
  `turnId: null`. It also stores one assistant message with a
  `data-turn-error` part, so the chat shows the error card and Retry.
  The title job and `v2_project_created` follow.
- `POST /from-starter-template` creates a project from a starter template
  with no turn. See "Starter templates".
- `GET /:projectId` answers the `AppProject` shape; a `v1_page` row in
  scope answers 404 like a missing one.
- `GET /:projectId/chats/:chatId/cost` answers `ChatCostResponse`: the
  full cost of one chat, so a user can compare models.
  `LlmProxyRequestsRepository.sumByChat` sums the `llm_proxy_requests`
  rows of the chat's `builder_turns`: `usdMicros`, the token counts, and
  `byModel` (`usdMicros` and `requestCount` per model). `credits` is the
  sum of the turns' `credits` (centi-credits), and `turnCount` their
  count. The route runs the scope check of the turn routes. A chat out of
  scope or of another project answers 404.

Deletion rides the V1 route: a `v2_app` soft-delete queues the
`delete-app-project` task. The task is idempotent on `projectId` and
runs one attempt. It uses its own `app-project-cleanup` queue at
concurrency 2, so a delete never waits behind a sweep. The runtime runs
nine steps, each in its own try/catch. It cancels the active turn's
run, destroys the vendor sandbox, and deletes the user Worker
(WANDIT-200). The deployment step (WANDIT-178) deletes the slug pointer,
then marks the live app deployment `unpublished`. The backend step
(WANDIT-184) moves the `app_backends` row
to `deleting`, pauses a running Supabase project, and deletes the
`project_secrets` rows; the pause sweep deletes the Supabase project after
the grace window. Then it drains the six `v2ProjectPrefixes` and deletes
the code.storage repository. The prefixes are `git/<id>/`,
`sites/<id>/assets/`, `sites/<id>/thumbnails/` (the dashboard card
images), `published/<id>/builds/` (the stored publish
outputs), `desktop/<id>/` (the desktop release), and `desktop-temp/<id>/`
(the build input and staged installer), never the whole `published/<id>/` root.
It writes one `audit_events` row with each step's outcome and sends
`v2_project_deleted`. The starter binds null when V2 is off, so a V1
deploy never builds it.

## Starter templates

A starter template is a set of files on top of the web template (D38). A
project that starts from one gets its code with no agent turn and no credit
spend. The catalog is `packages/contracts/src/v2/starter-template-catalog.ts`; the
web and the API import it by subpath. The source and the pack script are in
`templates/starters/` (see its README).

- `POST /api/v2/projects/from-starter-template` has the guards and the
  `project:create` permission of `POST /`, and its own rate-limit bucket
  with the same limits. The body is `{ starterTemplateId, locale, name? }`.
  `name` is the name the user types in the "Use this template" dialog.
- `AppProjectsService.createFromStarterTemplate` answers 404
  `STARTER_TEMPLATE_NOT_FOUND` when the catalog does not hold the id, or
  when the API has no archive `starter-<id>.tar.gz` in
  `TEMPLATE_ARCHIVE_DIR` (it also logs an error: this is a deploy problem).
  Then it runs the settled-balance gate of `POST /`. One transaction writes
  the project (`starter_template_id`, `name` of the body or else the name
  of the starter template, `languages = ['en']`), the chat, one user
  message with the text `<name> - <tagline>` in the request locale, and
  the `builder_sessions` row. Backend provisioning follows, as in
  `POST /`. No title job runs.
- The service then queues the `apply-starter-template` task with the
  idempotency key `apply-starter-template:<projectId>`. A failed handoff
  logs, stores the failed note, and sets `starter_template_id` to NULL. The
  route still answers 201 with `turnId: null`.
- The task runs on the `starter-template` queue, one run per project, with
  3 attempts. Each attempt takes the turn lock with the holder
  `restore:starter-<uuid>` (TTL 2 min, refresh 60 s), so a chat turn
  answers 409 `BUILDER_TURN_ACTIVE`. It starts the sandbox through
  `startSandboxWithoutTurn` with the harness key, so a new sandbox boots
  from the template snapshot.
- `applyStarterTemplateArchive` extracts the archive in `/tmp` and parses
  `manifest.json` with `starterTemplateManifestSchema`
  (`packages/contracts/src/v2/starter-template-archive.ts`). The id must
  be the id of the payload, and each `removed` path must stay in the
  project. Then it copies `files/` over the workspace and deletes the
  `removed` paths with an argument array. The copy source is
  `files/.`, so the workspace gets the content of `files/` and not the
  folder. No install runs.
- `commitTurn` commits with the source `starter`, the chat id, and the id
  of the first user message as the commit message id. The commit is the
  first version of the project, so `hasCodeChanges` becomes true.
- The task stores one assistant message with the id
  `starter-template-<projectId>` and one `data-starter-template` part:
  `{ starterTemplateId, status: "applied" | "failed" }`. The fixed id makes
  a second write a no-op. After the lock release, it schedules the
  dashboard thumbnail of the commit and stamps the sandbox activity.
- A retry is safe. An attempt first reads the versions of the project. A
  `starter` commit means that the files are in: the attempt only stores the
  note. Other versions and no `starter` commit mean that a turn ran first:
  the attempt stores the failed note, sets the column to NULL, and applies
  nothing.
- An archive whose commit changes no file, or only `theme.json`, cannot
  end the wait of the web, because `hasCodeChanges` stays false. The
  attempt stores the failed note, sets the column to NULL, and answers
  `failed` with the reason `empty_archive`. In the two `failed` cases,
  the note goes before the column: a retry after a failed note write then
  comes to the same branch.
- After the last failed attempt, the `onFailure` hook sets
  `starter_template_id` to NULL and stores the failed note. The project then
  behaves as a project from a prompt with no code. The sandbox can still
  hold files of the starter template; the next turn commits them.
- `GET /:projectId` answers `starterTemplateId`. The web shows the "setting
  up" state while it is set and `hasCodeChanges` is false.
- Trigger.dev does not call `onFailure` for a crashed or canceled run, and
  does not retry a hook that throws. So `AppProjectsService.get` has a time
  rule: a project with the id set and no code changes, 35 minutes after its
  create, gets the column NULL and the failed note. The answer then has
  `starterTemplateId: null`. The limit is longer than 3 attempts of 600 s.
- A builder turn of a project whose `starter_template_id` is in the catalog
  gets three more sentences in the session instructions
  (`starterTemplateInstructionOf` in `builder-turn.runtime.ts`): the project
  started from the starter template, this is not a first build, and the
  agent reads `STARTER.md` first. `ensureThemeFile` keeps the theme of the
  starter template, because its `theme.json` has the origin `host`.

## Conversations

One V2 project can hold several conversations. The rules:

- One conversation is one row of `chats`. The table permits many rows per
  project, so no migration exists for it.
- Only one conversation at a time can use the project. A conversation
  holds the project while it has a turn that is not terminal: `queued`,
  `waiting`, `running`, `cancelling`, `waiting_for_answer`, or
  `waiting_for_approval` (`BuilderTurnsRepository.findBusyChatId`). A new
  turn of another conversation answers 409 `BUILDER_OTHER_CHAT_BUSY` with
  `details.chatId`, the conversation that holds the project. It does not
  park. The refusal comes before the credit hold. A turn of the same
  conversation parks behind its active turn, as before.
- A conversation has no stored title. Its title is the text of its first
  user message, cut to 80 characters. The title is null when the
  conversation has no message, or when the first message has no text.
- All members of a project see all its conversations.

All the routes are behind `V2BuilderEnabledGuard`. The two `chats` routes
sit in `AppProjectsController`. A project that is missing, out of scope,
or not `v2_app` answers 404:

- `GET /api/v2/projects/:projectId/chats` (viewer role) answers
  `ProjectChatListResponse`: each conversation with `title`, `createdAt`,
  and `lastMessageAt`. The most recent activity comes first: the date of
  the newest message, else the date of the chat.
- `POST /api/v2/projects/:projectId/chats` (editor role) takes no body and
  answers `CreateProjectChatResponse`. It answers the chat of the project
  that has no message, else it inserts a `chats` row. A second click thus
  adds no row. It writes no `builder_sessions` row: the first turn of the
  chat creates it (`TurnsService.ensureSession`).
- `GET /api/v2/projects/:projectId/messages` (`ChatHistoryController`)
  takes the optional `chatId`. The chat must be in scope and belong to the
  project, else 404. Without `chatId`, the route reads the oldest
  conversation.
- `GET /api/v2/projects/:projectId/turns/active` (`TurnsController`)
  answers `busyChatId`: the conversation that holds the project, or null.

Two conversations can send a turn at the same instant. Both pass the
first check. `TurnsService.create` then reads the active row and the
oldest `waiting` row again after the hold. The loser gets the same 409,
and the catch block refunds its hold.

## Agent browser and thumbnails

- The template snapshot holds the agent-browser CLI and headless Chrome.
  `browserInstructionOf` in `builder-turn.runtime.ts` tells the agent to
  use it through Bash: open `localhost:<devPort>`, read `snapshot -i`,
  `--json console`, and `--json errors`, and save screenshots under
  `/tmp`. The text is in every turn, Plan Mode too, because it is part of
  the CLI process key. A sandbox from an older snapshot has no CLI; the
  agent checks `command -v agent-browser` and skips the browser.
- `buildAgent` sets `AGENT_BROWSER_NO_VERSION_CHECK=1`, because the
  version check reaches a host that the egress policy blocks.
- The chat shows a strip of the step images under the summary line: the
  screenshots the agent reads and the images it makes.
- Dashboard thumbnail: after a `succeeded` turn with a commit,
  `settleTurn` calls `TriggerThumbnailCaptureScheduler.schedule`. It
  triggers `capture-project-thumbnail` with the idempotency key
  `<projectId>:<commitSha>` and never throws. The task runs on the
  `project-thumbnail` queue, one run per project. It skips when a turn is
  active, the branch head moved, or the sandbox stopped. It runs
  agent-browser inside the project sandbox (never on the worker, see
  `docs/v2/security.md` section 12), checks the JPEG bytes and the 5 MB
  cap, uploads to `projectThumbnailKey`, and writes
  `projects.preview_image_url`. The write keeps `updated_at`, so the
  card order does not change.

## Code view (WANDIT-271)

- `GET /api/v2/projects/:projectId/code` answers the file tree, the branch,
  and `defaultFilePath`. `GET .../code/file?path=<path>` answers one file
  as `{ path, content, size, binary }`. Both sit behind
  `V2BuilderEnabledGuard`; read = any member, like `GET /:projectId`.
  The MCP tools `list_files` and `read_file` call the same service.
- `GET .../code/archive` (viewer, 10 per user per minute) answers the stored `main`
  head as `<project-slug>.tar.gz` with the top folder `<project-slug>/`, without
  `.claude/**` and `.env*`. It never reads the sandbox. No head answers 404
  `CODE_ARCHIVE_EMPTY`; more than 50 MB of gzip answers 413 `CODE_ARCHIVE_TOO_LARGE`.
- Committed code first. When `app_branches` has a `main` head,
  `CodeService` reads that commit on code.storage through `GitFileReader`,
  with no sandbox call: a stopped sandbox still shows its code. The tree is
  one page of `GET /repos/files` (blobs only, at most 5000 paths). The
  prefetched files come from one `POST /repos/archive` tar.gz without
  `.claude/**`, read in parallel with the tree. The archive read makes one
  attempt of at most 5 s, with no retry. The archive is a speed-up
  only: a failure, a bad tar header, more than 4 MB of gzip, or more than
  16 MB of tar logs a warning and answers `files: []`. An entry after a pax `x` header has a
  cut path and is skipped. One file is `GET /repos/file` with a 512 KB
  ceiling: a larger Content-Length or body answers 413 before the API
  holds the bytes. The path rule runs before any call. The Code view shows
  the last commit: files of a running turn show after its commit.
- The committed tree answers `ETag: "code-v<format>-<sha>"` and
  `Cache-Control: private, no-cache`. An If-None-Match that holds the tag
  (also `W/` or in a list) answers 304 with no body and no code.storage
  call, after the scope check and the head read. A tree whose archive read
  failed, and a sandbox tree, answer `no-store` with no ETag. A tree whose
  archive is over a ceiling keeps the ETag: that fact does not change for one sha. Bump
  `SNAPSHOT_ETAG_VERSION` when a deploy changes the answer for one sha.
- Sandbox fallback. A project with no stored head (before its first
  commit), or a head that code.storage answers 404 for, reads a running
  sandbox through `SandboxProvider.findRunning`, which never wakes, boots,
  or changes it; a stopped sandbox answers 409 `SANDBOX_NOT_RUNNING`. With
  a head, when code.storage has no file at a path, `file` reads the running
  sandbox. With no running sandbox, it answers 404 `CODE_FILE_NOT_FOUND`. The
  sandbox tree comes from
  `git ls-files --cached --others --exclude-standard`, so ignored files
  never show; it holds at most 5000 paths and 2 MB. A `.env*` file and `.git` are
  never listed or read, also not through a symlink: the real path must stay
  inside the worktree. The agent files `.claude/`, `CLAUDE.md`,
  `CLAUDE.local.md`, `AGENTS.md`, `STARTER.md`, and root `template_version` are hidden the same way, on both paths,
  in the Download archive, and in the MCP `list_files` and `read_file` tools. Legacy internal template `README.md` copies
  (matched by SHA-256) are also hidden from `snapshot` and `file`, and replaced on sandbox start by `replaceOldTemplateFiles`. A bad path answers 400 `CODE_PATH_INVALID`, a
  missing file 404 `CODE_FILE_NOT_FOUND`, and a file above 512 KB 413
  `CODE_FILE_TOO_LARGE`. The read runs `head -c` in the sandbox, so the API
  never holds more than 512 KB of one file. Reads never take the turn lock.
- On the sandbox path, one file read is one sandbox command. The script
  opens the file, reads the real path of the open descriptor from
  `/proc/self/fd`, and prints
  bytes only for a file inside the worktree that is not `.git` or `.env*`.
  TS checks the same rule again. A file that the sandbox user cannot open
  answers 404.
- `GET .../code` also answers `files`: small files that the web shows
  with no request. On the sandbox path, one more command reads them with
  the tree. On the committed path, they come from the archive.
  `pickPrefetchPaths` picks the default file first, then `src/`, then the
  rest, at most 300 paths. Both paths keep at most 64 KB
  per file and 512 KB in total. The sandbox script uses the same path rule
  as a file read. A failed prefetch logs a warning and answers `files: []`.
  The tree answer never fails because of it. `code-scripts.linux.spec.ts`
  runs both scripts on a real worktree in CI (Linux only).

## Backend provisioning (WANDIT-183)

`BackendsService.provisionBackend` is the single entry of provisioning (D18):
`AppProjectsService.create` calls it after the create transaction and before
the first turn. `POST cloud/backend` calls it for a project without a row
(for example a project made while provisioning was unconfigured) and for a
failed (`error`) row, which it provisions again with a new request key.
`TurnsService.create` calls it without a wait for each new chat message (no
`existingMessageId`). An `error` or missing row then gets a new run. For a
`BackendLimitReachedError`, only the `supabase.provisioning.limit-reached`
warn goes to the log. `provisionBackend` writes the `creating` row and starts the task with
idempotency key `provision-backend:<requestKey>`; a second call answers the
row and starts nothing.
Without `SUPABASE_PLATFORM_TOKEN` or `SUPABASE_PLATFORM_ORG_ID` it writes no
row, logs one `supabase.provisioning.unconfigured` warn, and creation still
succeeds. `SUPABASE_PLATFORM_REGION` overrides `pickSupabaseRegion`; an
invalid value logs `supabase.provisioning.region-override-invalid` and the
picked region wins. A task-start failure never throws: the row is marked
`backend_provision_start_failed` and the project keeps working.
The task (`backend-provisioning` queue, concurrency 10, one attempt) claims the row by `requestKey`.
Every row write of the task applies only while the row holds that key, so a run of an old key cannot change a retried row.
A row with a `ref` (a retry or a replay) reuses its project; an `INIT_FAILED` project is deleted first, and a `REMOVED` one (or a 404) is replaced. A replay or a retry never leaves a second paid project.
It stores the database password as the `system` secret `SUPABASE_DB_PASSWORD` before the create call, and sets `db_password_secret_id`.
It creates the Supabase project when the row has no `ref`, with one fetch only: a retry after a lost answer could create a second paid project.
It polls `GET /projects/{ref}` every 5 s until `ACTIVE_HEALTHY` or a 10-minute timeout. A paused (`INACTIVE`) or `RESTORE_FAILED` project of a retried row gets one restore call.
It reads the anon key and the service-role key, stores the service-role key as the `system` secret `SUPABASE_SERVICE_ROLE_KEY`, and sets `service_role_secret_id`.
It applies `templates/web-app/supabase/migrations/0000_base.sql`; the file is platform-neutral, serves both templates, and can run twice. A reused project that was active before keeps its schema and auth config: the run skips this step and the next one.
The file also creates the table `public.app_access` and the schema `private`: the access rule of the generated app.
The first account with a confirmed email is the owner. Each later account waits until the owner approves it.
An account gets its `app_access` row when its email is confirmed, not at the insert. On a backend that sends no code email, Supabase confirms the email at sign-up, so the row comes at once.
With the row `audience = 'public'` in `private.app_config`, each later account is approved at once.
No task applies the file again to a backend that became active before this change.
The builder agent applies it with `apply_destructive_migration` when the access gate of the web app fails (`templates/web-app/CLAUDE.md`, "Sign-in").
The file then gives a row to each account with a confirmed email. The oldest of them is the owner when the table is empty.
Because of this `insert ... select`, `isDestructiveMigration` is true for the file, so the user approves that call.
It sets the auth `site_url` to the preview apex with the `previewAuthRedirectPattern` allow list (`r-` plus 12 hex characters, never `*`: a `*` also matches `@` and lets a login token go to another host).
`BackendAuthUrlsService` (Trigger task `sync-backend-auth-urls`) replaces both URL fields after a publish, an unpublish, and a custom domain change: `site_url` becomes the primary domain, else the slug host, and the allow list keeps the preview pattern and adds each live host.
It sets `external_email_enabled` to true and chooses the sign-up mode of the backend (D41). The mode never changes after provisioning.
- Code email: the worker has `APP_AUTH_EMAIL_FROM` and `RESEND_PLATFORM_API_KEY`, and `supportsEmailCode(project.templateVersion)` is true (`web-app@1.2.0` and later, `mobile-app@1.3.0` and later). The same PATCH sets `mailer_autoconfirm` to false, the Resend SMTP sender (`smtp.resend.com`, port `"465"`, user `resend`, the key as `smtp_pass`), the sender name, the subject "Confirm your email", the HTML body, 100 emails per hour, and a 6-digit code that works for 1 hour. Sign-up then sends the code, and the person types it in the app. The same PATCH gives the recovery, magic link, and email change emails one static body and the subject "No action is needed" (`APP_AUTH_NO_LINK_HTML`). That body holds no template value, so no link and no code leaves the backend. One GET of a default Supabase link confirms an account with no code.
- No email: in each other case the PATCH sets `mailer_autoconfirm` to true, and sign-up gives a session at once. The run logs the warning `supabase.provisioning.email-confirmation-off` with the reason.
The lines of the task go to the Trigger.dev logger. An operator reads them in the run log of the `provision-backend` task, not in Sentry. The Sentry client of the worker drops log lines.
The sender name is the project name after `appEmailSenderName` (`domain/app-auth-email.ts`): no control character, none of `< > " { }`, no `=?`, at most 60 characters, and "Your app" for an empty name, a name with a phishing term, or a name that holds "Wandit". `confirmationEmailHtml` builds the body. Its only template values are `{{ .Token }}` and `{{ .Email }}`; it holds no link.
The key is a secret in the request body. When this PATCH fails, the error holds a fixed text and never the answer of Supabase, so the key cannot reach `failure_provider_message`, a log, or Sentry.
When Supabase refuses the code email PATCH with a 4xx (not 429), the run logs `supabase.provisioning.email-confirmation-refused` in the run log, sends the error to Sentry as an event, and sends the PATCH of the mode without email. The backend still becomes active.
`BackendAuthUrlsService` also keeps the sender name. When the auth config has the host `smtp.resend.com` and another `smtp_sender_name` than the project name gives, it PATCHes the name and the HTML body of the code email. It never sends `smtp_pass`. A backend that is not active gets no PATCH: its code email keeps the old name until the next publish or rename. `ProjectsService` starts the task after a manual rename and after the title job writes a name, for a `v2_app` project.
Without `PREVIEW_DOMAIN`, the task still sends the email settings, but it skips the two URL fields and logs `supabase.provisioning.auth-urls-skipped`.
It marks the row `active`.
A failure writes `status = error`, the `failure_*` columns, and a Sentry event: `backend_provision_failed`, `backend_provision_timeout`, `backend_provision_unconfigured`, `backend_base_schema_missing`.
When the sandbox runs, the run then writes the backend values to its `.env` (see "Backend values" above).
Before the insert, `BackendsService` checks the paid-owner backend limit of the payer (see "Backend lifecycle").

## Backend lifecycle (WANDIT-184)

The windows and limits are in `BACKEND_DEFAULTS` (`domain/backend-lifecycle.ts`);
the idle windows are provisional D3 defaults. The hosting rates are in
`domain/backend-hosting.ts`. The full description and the operator steps
are in `docs/v2/backend-lifecycle.md`.

- Activity: `touchActive` stamps `last_active_at` of an `active` row at
  every turn end, every publish that went live, every Cloud tab panel
  read, and every agent backend tool call. A failed stamp only logs.
- Pause sweep: the Trigger task `backend-pause-sweep` (03:00 UTC, own
  queue at 1, one attempt, `maxDuration` 3600 s). With billing on, it
  first bills the hosting (`trigger/backend-hosting-meter.ts`, a 30 minute
  budget). With billing on, it also pauses the `active` backends of a payer
  with a settled balance of 0 or less, also of a published app. Then it
  pauses the backends idle for 7 days (30 days with a live `deployments`
  row; env `BACKEND_IDLE_DAYS`, `BACKEND_IDLE_DAYS_PUBLISHED`). It calls
  `POST /v1/projects/{ref}/pause`, then the CAS `markPaused`, then the
  audit row `backend.paused` with the reason `no_credits` or `idle`. Each
  capped step takes at most 500 rows (`sweepBatchCap`). In DEVELOPMENT it
  runs only the steps that a restore can undo. There it pauses idle
  backends, but it never bills, never pauses for no credits, never
  deletes, and never stops the backend of a published app. PREVIEW runs no
  step.
- Delete: the project delete moves the row to `deleting` and pauses the
  project. The sweep pauses a `deleting` project that still runs and marks
  the row (`markDeletingProjectStopped`). In PRODUCTION and STAGING it
  deletes at most 500 `deleting` backends 7 days later:
  `DELETE /v1/projects/{ref}` (404 counts as done), `markDeleted`
  (the row keeps `deleting` and loses its ref: the terminal state), and
  the audit row `backend.deleted`. The sweep also moves the backend of a
  project deleted more than a day ago to `deleting` when the delete step
  missed it, ends a stale `restoring` row (also one stuck for more than
  10 minutes), and pauses the running project of an `error` row.
- Wake: the turn start restores a `paused` backend and waits for a
  `paused` or `restoring` one (a 180 s poll; with the restore call and the
  last read, about 300 s at most), with the `sandbox_waking` status
  `Waking up the database`. After the ceiling the turn runs with
  `Backend not ready yet`. `markRestored` moves `restoring` back to
  `active`; `GET cloud/backend` and the sweep also call it.
  `RESTORE_FAILED` or `REMOVED` moves the row to `error`
  (`backend_restore_failed`); `GET cloud/backend` and the sweep do the same
  for a wake older than 10 minutes.
- Entitlement: `provisionBackend` counts the payer's `creating`,
  `active`, `paused`, and `restoring` backends on live projects and
  refuses at the paid-owner limit (`backendLimitFor`: free owner 0, paid
  personal owner 1, paid team 10) with 403 `BACKEND_LIMIT_REACHED`. The count and the
  insert run under one advisory lock per payer. Project creation then goes on without a
  backend. `BACKEND_LIMIT_OFF=true` skips the limit; set it only on staging or on a local API for tests; production forces it off.
- Billing: the operation `backend_hosting` bills each running minute at
  the Supabase cost plus 20 percent (`vendorCostToCentiCredits`). The
  meter writes one `reconciled` event per backend and UTC day through
  `MeteringService.recordPostpaidUsage`. Its key is
  `backend-hosting:<ref>:<window start ISO>`. The cursor is
  `app_backends.compute_billed_through`. A Nano hour costs 36 cc. `POST
  cloud/backend` and `POST cloud/backend/restore` answer 402 to a payer
  with a settled balance of 0 or less.

## Project secrets (WANDIT-185)

`project_secrets` holds the secret values of a V2 app: the Supabase keys
(`system` rows, written by server code) and the user's own keys (`user`
rows, written from the Cloud tab). Each value is AES-256-GCM ciphertext:
a random 12-byte IV, the 16-byte auth tag, and the data, base64 in one
column. The additional authenticated data is `projectId:name`, so a
ciphertext copied to another row fails to decrypt. The unique index
`project_secrets_projectId_name_uq` gives one name per project; the
check `project_secrets_name_ck` pins the name pattern
`^[A-Z][A-Z0-9_]{0,63}$`.

The key ring is `APP_SECRETS_ENCRYPTION_KEY`, in the form
`v1:<base64 32 bytes>,v2:<base64 32 bytes>`. The highest version
encrypts every new write; every listed version decrypts. The row stores
its version in `key_version`. `ProjectSecretsService` parses the value
at call time through `requireV2Env`, so an unset key is a 503
`V2_ENV_MISSING` on the first write, not a boot failure.
`pnpm secrets:rotate` re-encrypts the rows below the current version in
pages of 100 with a compare-and-set on `key_version`; a user write during
the run wins. The operator steps are in `docs/v2/runbook.md`.

Three routes under `/api/v2/projects/:projectId/secrets`, behind
`V2BuilderEnabledGuard` and the workspace `project:update` permission
(an owner, an admin, or a member). The service answers 404 for a
missing, out-of-scope, or V1 project, like the turn routes.

- `GET /` answers `{ secrets: [{ name, kind, createdAt, updatedAt }] }`,
  sorted by name. Never a value.
- `PUT /:name` with `{ value }` (at most 8 KB of UTF-8) sets or replaces
  a `user` row and answers 204. A `user` write over a `system` row
  answers 409 `PROJECT_SECRET_SYSTEM`; the guard is a `setWhere` on the
  upsert, so no read races the write. A name that starts with `SUPABASE_`
  or `WANDIT_` answers 400 (`userSecretNameSchema`): the Supabase keys and
  the app AI gateway key use these names.
- `DELETE /:name` removes a `user` row and answers 204. A `system` row
  answers 409; a missing row answers 404.

`ProjectSecretsService.readValue(projectId, name)` decrypts one row for
server code only; no controller calls it. Its callers are WANDIT-186
(`set_secret`) and WANDIT-189 (the connectors). `readSystemValue` reads
only a `system` row, so a `user` row with the same name never acts as a
platform key; the Cloud storage routes call it.
`set(projectId, name, value, kind, actor)` answers the row id. The
provisioning task (WANDIT-183) and the Cloud storage routes pass
`kind: "system"` for `SUPABASE_SERVICE_ROLE_KEY` and
`SUPABASE_DB_PASSWORD`; the actor scope comes from the `app_backends` row
or the request.

Every set and delete writes one `audit_events` row (`secret.set`,
`secret.deleted`) with the actor, the client IP, the project, and the
name in `metadata`; never the value. The API request log carries no
body. The Sentry `beforeSend` (`scrubEvent`) masks the `value` field of
a captured body and replaces every string that holds `sk_live_`,
`rk_live_`, `sb_secret_`, `service_role`, `whsec_`, or `wnd_ai_`.

## Cloud tab API (WANDIT-187)

Routes under `/api/v2/projects/:projectId/cloud/*` answer the panels of
the Cloud tab. `CloudController` parses and delegates; `CloudService`
holds the rules. Every route sits behind the global AuthGuard,
`V2BuilderEnabledGuard`, `RedisRateLimitGuard`, and the workspace
permission `project:update` on the whole controller (owner, admin, and
member all hold it). A project outside the scope, or a V1 project,
answers 404. The contracts live in `packages/contracts/src/v2/cloud.ts`,
with `cloudRoutes` and the SQL classifier `classifySql`.

The API holds the keys. The browser never sees the platform token or the
service-role key. The module factory `createCloudSupabaseClient`
composes the interactive `SupabaseManagementClient` (token
`SUPABASE_MANAGEMENT_CLIENT`): no wait on a full bucket, one retry (none
for a SQL write), and
a 429 at once. Without `SUPABASE_PLATFORM_TOKEN` the factory answers
null and every route answers 503 `V2_ENV_MISSING`. The storage routes
read the service-role key from its `system` row in `project_secrets`. A
backend from before that store has no row: the first storage call reads
`GET /projects/{ref}/api-keys?reveal=true` once, stores the key, and sets
`service_role_secret_id`. The key never leaves the process.

Backend state:

- `GET backend` answers `status`, `ref`, `region`, and `failureCode`;
  `status: "none"` without a row. A `restoring` row reads the Supabase
  status and moves to `active` at `ACTIVE_HEALTHY` (WANDIT-184), or to
  `error` when the wake is older than 10 minutes. A `creating` row with no
  write for 30 minutes moves to `error` (`backend_provision_timeout`,
  `markCreatingTimedOut`), and the Cloud tab then shows "Try again".
- `POST backend` calls `BackendsService.provisionBackend` and answers the
  row: no row gets one, an `error` row gets a new run, and any other row
  starts nothing. Unconfigured provisioning answers 503
  `V2_ENV_MISSING`; a payer with a settled balance of 0 or less answers
  402 (`CreditsService.assertPayerCanSpend`, only for no row or an `error`
  row); a plan without a free slot answers 403
  `BACKEND_LIMIT_REACHED` with `details: { plan, limit }`.
- `POST backend/restore` calls `POST /projects/{ref}/restore`, then moves
  the row `paused` → `restoring` with the CAS `markRestoring`. A row in
  another state answers as it is. A payer with a settled balance of 0 or
  less answers 402, and the row stays `paused`. A failed upstream call
  leaves the row `paused`.
- Every other route needs an `active` row with a ref: `paused` answers
  409 `BACKEND_PAUSED`, every other state 409 `BACKEND_NOT_READY`. An
  active row gets the activity stamp (`touchActive`).

Every SQL call goes through `SupabaseManagementClient.runQuery`
(`POST /projects/{ref}/database/query`, Beta) with `read_only: true`,
except the confirmed console write. The rows come back as ISO text
through `to_char` so the answers parse with `isoDateTimeSchema`.

- `GET tables[?exact=<table>]`: the `public` base tables with their
  columns from `information_schema.columns` and the live-row estimate
  from `pg_stat_user_tables.n_live_tup`; `exact` runs one `count(*)` on
  that table. The list is cached 30 s per ref.
- `GET tables/:table/rows?page&pageSize&sort&dir`: `table` and `sort`
  must be names in the cached list (else 400 `INVALID_IDENTIFIER`) and
  enter the SQL quoted. `pageSize` caps at 100. `total` is an exact
  `count(*)` in the same statement.
- `POST sql { query, confirmWrite }`: `classifySql` sorts the text. A
  read runs at once; a write without `confirmWrite: true` answers 409
  `WRITE_NEEDS_CONFIRM`. The answer keeps the first 500 rows and sets
  `truncated`. The fetch times out after 15 s. A refused statement
  answers 400 `QUERY_FAILED` with the Postgres message. A write leaves an
  `audit_events` row `cloud.sql_write` with the SHA-256 of the text and
  the row count, never the text.
- `GET auth/users?page&pageSize`: `auth.users` newest first with the
  provider from `raw_app_meta_data`. `GET auth/signups`: one count per
  UTC day for the last 30 days, cached 30 s.
- `GET storage/buckets`: `GET /projects/{ref}/storage/buckets`.
  `GET storage/buckets/:bucket/objects?prefix&cursor`: the project
  Storage API `POST /object/list/{bucket}` with the service-role key,
  100 per page, the cursor is the next offset; each file carries a signed
  download URL valid 10 minutes from one batch `POST /object/sign/{bucket}`
  call. `POST .../objects/upload-url { path }` answers a signed upload
  URL (Supabase keeps it valid two hours). `DELETE .../objects { paths }`
  removes up to 100 paths and leaves an `audit_events` row
  `cloud.objects_deleted` with the bucket and the counts.
- `GET logs?source&start&end&level&search`: the analytics endpoint
  `GET /projects/{ref}/analytics/endpoints/logs` with the window as
  `iso_timestamp_start` and `iso_timestamp_end`. It takes ClickHouse SQL
  over one `logs` table (Supabase removed `logs.all` on 2026-09-23).
  Sources map to the `source` values `edge_logs`, `postgres_logs`, and
  `function_edge_logs`; the level reads `log_attributes['response.status_code']`
  or `log_attributes['parsed.error_severity']`. A window above 24 hours
  answers 400 `WINDOW_TOO_LARGE`. At most 100 lines, newest first. The
  field names were verified against the live API on 2026-10-03.
- `GET functions`: `GET /projects/{ref}/functions` plus one logs query
  over the last 24 hours for the call counts; cached 30 s.
- `GET jobs`: `to_regclass('cron.job')` first (`installed: false`
  without pg_cron), then `cron.job` with the last 20 rows of
  `cron.job_run_details` per job.

Rate limits: every upstream call takes the `SupabaseRateLimiter` bucket
of its ref (120 per minute; the logs endpoint has its own bucket
`supabase:rl:logs:<ref>` at 30). A full bucket or an upstream 429
answers 429 `RATE_LIMITED`; `RetryAfterInterceptor` sets `Retry-After`
from the bucket wait. `POST sql` adds the per-user `@RateLimit` bucket
`cloud-sql` at 30 per minute. Any other upstream failure answers 503
`UPSTREAM_UNAVAILABLE`. The caches (tables, functions, sign-ups) live in
the API process; two processes may differ for 30 s.

## Workers for Platforms (WANDIT-200)

A published V2 app runs as one Cloudflare Worker in a Workers for
Platforms dispatch namespace (D15). The edge Worker dispatches to it with
the `DISPATCHER` binding (`apps/edge/README.md`, "V2 apps"). The API talks
to the namespace through `WorkersForPlatformsClient` in
`infrastructure/cloudflare/`. The publish task (WANDIT-178) is its first
real caller.

- **Namespace:** `production` for production, `staging` for staging. The
  API reads the name from `CLOUDFLARE_W4P_NAMESPACE`. The edge binds the
  same name in `wrangler.jsonc`.
- **Worker name:** `app-<projectId>` (`appWorkerName` in
  `packages/contracts/src/v2/publish.ts`). The name never changes, so a
  domain pointer keeps its target. Every project call takes
  `{ projectId, scriptName }` and checks `isAppWorkerOf` before any fetch:
  a project touches only its own Worker.
- **Tags:** `project:<projectId>` and `customer:<workspaceId>`
  (`appWorkerTags`). The client builds them from `WorkerDeployInput`, so
  no caller can drop the project tag. Cloudflare allows 8 tags per script.
- **Assets:** `assetManifest(projectId, files)` hashes each file as the
  first 32 hex characters of
  `sha256(projectId + "\0" + contentType + "\0" + bytes)`. Cloudflare
  shares an asset between all scripts of a namespace by hash, so the
  project id keeps two projects apart. One asset has one content type, so
  equal bytes under two types (an empty `.js` and an empty `.css`) get two
  hashes. Paths start with `/`; a
  `..` segment, a backslash, or a duplicate path throws. The upload runs in
  three calls: `createAssetUploadSession` (manifest in, jwt and buckets
  out), `uploadAssets` (one request per bucket with the session jwt, base64
  bodies, split only past 50 MiB; answers the completion jwt), then
  `deployScript`.
- **Bindings:** `deployScript` sends the env values of the app as
  `plain_text` bindings and the app secrets as `secret_text` bindings. A
  secret never goes into a file of the build, a log line, or an error
  message.
- **Limits:** `WorkerDeployInput.limits` (`AppWorkerLimits`) goes out as
  `limits: { cpu_ms, subrequests }`. The edge applies the same values per
  request from the host pointer.
- **Retries:** at most 5 attempts. A 429 waits `Retry-After` (at most
  60 s); a 5xx or a network failure backs off 1, 2, 4, 8 s. Another 4xx
  throws `WorkersForPlatformsError` at once, with the status, the `cf-ray`
  id, and the Cloudflare errors.
- **Versions:** the namespace API has no versions endpoints. Each PUT
  replaces the one script of a project, so nothing needs pruning. A
  rollback in WANDIT-178 uploads the old build again. `deployScript`
  answers the `etag` (the content hash), not a version id.
- **Cleanup:** `delete-app-project` deletes `app-<projectId>` with
  `force=true`; a 404 with the code 10007 (script not found) counts as
  done, any other 404 is a failure. The daily `w4p-orphan-sweep` task
  (04:00 UTC) runs only in the Trigger.dev PRODUCTION and STAGING
  environments: a dev run reads a local database and would see every
  Worker as an orphan. It lists the namespace, keeps the scripts whose
  uuid project tag matches their name, and deletes at most 50 whose
  project row is gone or soft-deleted (`deletedAt`). The list call has no
  pagination; one call answers every script.
- **Env values:** `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_W4P_NAMESPACE`, and
  `CLOUDFLARE_V2_DEPLOY_TOKEN` (scope "Account: Workers Scripts: Edit"
  only), on the API service and in the Trigger.dev environment. Without
  all three, `WORKERS_FOR_PLATFORMS_CLIENT` is null, the delete step
  answers `skipped`, and the sweep does nothing. The operator steps are in
  `docs/v2/runbook.md`.

## Publish (WANDIT-178)

A V2 web app goes live as its user Worker `app-<projectId>` (see the
section above) on `{slug}.{SITES_DOMAIN}`. A mobile app publishes through
the mobile builds below.

Routes under `/api/v2/projects/:projectId/publish`, behind
`V2BuilderEnabledGuard` and `RedisRateLimitGuard`. The writes need
`publish:manage`, like the V1 routes. Publish and "Publish anyway" share
one bucket: 10 per user and 30 per trusted client IP per hour. Rollback
and unpublish take 10 per 10 minutes per user. A V1 project, a mobile
app, or a project of another workspace answers 404.

Rate limits (WANDIT-181): `RedisRateLimitGuard` counts per user and, with
`ipLimit`, per client IP that `TRUSTED_PROXY_CIDRS` confirms (the Better
Auth rule; without a trusted IP the IP key is skipped). Project create:
10 per user and 30 per IP per day. Turn create: 30 per user and 90 per
IP per 10 minutes. Publish: 10 per user and 30 per IP per hour. A Redis error lets the request through with a Sentry
warning. Every audit row of these routes goes through `AuditEventsService`
(`audit_events`, action names in `packages/contracts/src/v2/audit.ts`).

- `POST /override` ("Publish anyway"): only the project creator, only for
  the newest `blocked` attempt, and only when every `block` finding is an
  RLS probe finding or a WARN lint. It writes `publish.gate_override`
  first, then queues a build of the same commit with `gate_override`.

- `GET /` answers `live` (the active row and its URL), `latestBuild`, and
  the 20 newest app deployments. Every route first ends a live row with no
  change for 30 minutes and a pending deployment older than 35 minutes: a
  run that Trigger stopped from outside never ends its row. A run whose
  row ended this way uploads nothing.
- `POST /` with `{ requestKey }` answers 202 and a `queued` build of the
  head of `main`. Without the W4P client or R2 it answers 503
  `V2_ENV_MISSING`; without KV (and without `ALLOW_PUBLISH_WITHOUT_KV`)
  503 `PUBLISH_UNAVAILABLE`; with a settled balance of 0 or less 402; with no
  saved version 409 `PUBLISH_NO_VERSION`; with a live build 409
  `PUBLISH_ACTIVE`. The publish action costs no credits. The hourly
  `app-hosting` task bills a live app after the fact. It debits one
  `app_hosting` event per live app and UTC day, at the Cloudflare cost
  plus 20 percent (`docs/v2/runbook.md`, "Hosting meter"). When a debit
  leaves a balance of 0 or less, the task `zero-credit-pause` suspends the
  app at once with the reason `billing`. The hourly task is the fallback.
  It gives 7 days of grace, or none when the newest billed day cost 1
  credit or more. A publish of that app answers 403 `PROJECT_SUSPENDED` with a text
  that asks for credits. After a top-up, the next hourly run lifts it.
- `POST /rollback` with `{ deploymentId, requestKey }` answers 202 and a
  `queued` build whose `sourceBuildId` names the stored output to upload
  again. Only a `superseded` or `unpublished` row comes back (409
  `PUBLISH_ROLLBACK_INVALID`).
- `DELETE /` deletes the slug pointer (its error reaches the client),
  deletes the Worker (best effort), and marks the live row `unpublished`.
  A live build answers 409. The Supabase project keeps running: the
  builder preview uses it.

`app_builds` holds one row per attempt: `queued` → `building` →
`uploading` → `published`, or `blocked` / `failed`. The partial unique
index `app_builds_live_project_uq` allows one live row per project, so a
publish and a rollback never upload at the same time. A `deployments` row
of kind `app` names its build and its commit; `version_id` is null on it.
The V1 routes answer 404 for a `v2_app` project.

The `publish-app` task (queue `publish-app`, `concurrencyKey` = project,
one attempt, key `publish-app:<buildId>`, `maxDuration` 900 s):

1. Claims the row (`queued` → `building`). A replay skips.
2. Build from source: wakes the sandbox, adds a git worktree of the
   commit under `/tmp/wandit-publish/<buildId>`, runs `pnpm install
   --frozen-lockfile --prefer-offline` (3 min) and `pnpm run build` (5 min)
   with the public `VITE_SUPABASE_*` values, then removes the worktree. A
   running turn neither blocks the build nor changes its files.
3. Reads `dist/`: the `.js`, `.mjs`, and `.wasm` files of `server/` are the
   modules (`server/wrangler.json` names the main one), the files of
   `client/` minus `.assetsignore` are the assets. A symlink, more than
   2,000 files, more than 100 MB, or an asset above 25 MiB fails the build.
4. Checks the slug with the phishing rules (`domain/publish-gate/phishing-rules.ts`),
   then runs the publish gates in order: the secret scan
   (`domain/publish-gate/secret-scanner.ts`) and the backend gate
   (`application/services/backend-publish-gate.ts`: Supabase security
   advisors and the anonymous RLS probe). A `block` finding moves the row
   to `blocked`, stores every finding in `app_builds.gate_findings`, and
   uploads nothing. The owner "Publish anyway" route builds again with
   `gate_override`: then RLS probe findings and WARN lints pass; a secret,
   a phishing name, and an ERROR lint never pass. A gate that cannot run
   fails the row with `gate_unavailable`. A suspended project fails with
   `suspended`, and the API refuses it with 403 `PROJECT_SUSPENDED`.
5. Stores the output as gzip JSON at
   `published/<projectId>/builds/<buildId>.json.gz`. A rollback skips steps
   2 to 5 and reads this object of its source build.
6. Uploads: asset session, assets, then the script with the bindings. The
   user `project_secrets` rows go as `secret_text`, the public Supabase
   values as `plain_text`. A `system` row never goes. No secret enters a
   file of the build.
7. Promotes the pending row, then writes `appHostPointer` on the slug host
   and on every active custom domain. The promote comes first: the
   unique slug index then holds the slug, so the pointer never overwrites
   another project. The live slug stays; a first publish takes a free slug
   of the project name with the V1 rules. Every plan gets
   `DEFAULT_APP_WORKER_LIMITS` today. Then it reads the suspend state again:
   a suspend during the run rewrites every pointer as suspended. It writes
   the `publish.done` audit row and queues `sync-backend-auth-urls`.

A failed upload keeps the previous Worker live. A first publish that fails
after the script upload deletes the Worker again (and ends its row when
the pointer write failed), so no app stays reachable without a live row. A
re-publish whose pointer rewrite fails stays published: the stored pointer
already names the project. The project delete deletes the
slug pointer, ends the live row, and drains `published/<id>/builds/`.

## Mobile builds (WANDIT-194)

The Android card of the publish popover builds an APK of a mobile app on
EAS. iOS joins with WANDIT-284 (D22). The price is 50 credits
(`MOBILE_BUILD_ANDROID_CREDITS`, D23), a fixed value price (founder answer
G3). The hold needs a spendable balance that covers the full price (G6).
The settle records the EAS cost of 1 USD
(`EAS_ANDROID_BUILD_COST_USD_MICROS`) for the admin. A failure after the
EAS start records the same cost on its refund.

Routes under `/api/v2/projects/:projectId/mobile-builds`, behind
`V2BuilderEnabledGuard`, `RedisRateLimitGuard`, and the workspace permission
`project:update`. A V1 project, a web app, or a project of another workspace
answers 404.

- `POST /` with `{ platform: "android", requestKey }` answers 201 and the
  build. A retried `requestKey` answers its first build. Without
  `EXPO_TOKEN` or `EXPO_ACCOUNT` it answers 503 `V2_ENV_MISSING`; without a
  saved version (no `app_branches` head) 409 `MOBILE_BUILD_NO_VERSION`; with a
  live build 409 `MOBILE_BUILD_ACTIVE`. The hold `mobile_build:<buildId>`
  (`mobileBuildHoldKey`) comes first, so a 402 writes no row. Then the
  `queued` row, the task start, and the audit row `mobile_build.started`. A
  task that does not start leaves the row `failed` with `start_failed` and
  refunds the hold. Rate limit: 10 per 10 minutes per user.
- `GET /` pages the builds, newest first (cursor, at most 50). `GET /:buildId`
  answers one build.
- `POST /:buildId/cancel` moves a live row to `canceled` with a
  compare-and-set, cancels the EAS build over GraphQL, refunds the hold, and
  writes `mobile_build.canceled`. A build that already ended answers as it
  is.

`mobile_builds` holds one row per build. The partial unique index
`mobile_builds_live_project_platform_uq` allows one `queued` or `building` row
per project and platform. Every status change is a compare-and-set in
`MobileBuildsRepository.transition`: only one of the API and the task ends a
build, and only that side moves the credits.

The `mobile-build` task (queue `mobile-builds`, `concurrencyKey` = project,
one attempt, idempotency key `mobile-build:<buildId>`):

1. Claims the row (`queued` → `building`). A canceled or replayed run skips.
2. Leases the hold (`LEASE_TTL_MS`, 40 min, in `build-credit-hold.ts`), so
   the stale-hold sweep skips it during the build.
3. Prepares the workspace in a temp folder (`prepareMobileBuildWorkspace`):
   a read-only credential, `git fetch` of the commit (fallback: `main`), the
   app.json checks, the wandit EAS identity, the trusted `eas.json` with the
   backend env, a fixed `.easignore`, and the trusted template install. See
   `docs/v2/security.md` section 12.
4. Runs `eas init --account <EXPO_ACCOUNT>` and `eas build -p android
   --profile apk --no-wait`, then removes the temp folder before any wait.
5. Polls the build over GraphQL every 30 s with `wait.for`, for at most 2 h.
   FINISHED stores `artifactUrl` and settles 5000 cc. ERRORED, a timeout, or
   any other error fails the row and refunds. A failed DB read or EAS read
   only waits for the next poll. A row that left `building` ends the run:
   the API canceled it, and the run asks EAS to cancel once more. A
   soft-deleted project cancels EAS and the row and refunds. A hold that the
   stale-hold sweep or a cancel refunded stops the build (like builder-turn).

A run that Trigger stops from outside (OOM, `maxDuration`) leaves the row
`building`. The user Cancel is the exit, and the sweep refunds the hold when
the lease expires. The operator steps are in `docs/v2/runbook.md`.

## Desktop apps

The desktop card of the publish popover builds and releases a `desktop-app`
project for Windows (setup exe) or macOS (disk image and update archive).
One build makes the files of one platform. macOS builds stay off until
`DESKTOP_MACOS_BUILDS_ENABLED` is true. The contract of every part is
`docs/v2/desktop-apps.md`.

- `application/services/desktop-builds.service.ts`: overview, create,
  cancel, and release. It holds the credits, starts the task, and writes
  `latest.json` (Windows) or `latest-macos.json` (macOS) on R2.
- `presentation/http/controllers/desktop-builds.controller.ts`: the routes
  under `/api/v2/projects/:projectId/desktop`. Each needs the project role
  `editor`, as the mobile builds do.
- `infrastructure/persistence/desktop-builds.repository.ts`: `desktop_apps`
  and `desktop_builds`. Each status change is a compare-and-set.
- `infrastructure/persistence/desktop-migrations.repository.ts`: reads the
  frozen `desktop_migrations` rows.
- `domain/desktop-build.ts`: the status machine, the version, the
  identifier, the binary name, and the hold key.
- `domain/desktop-migrations.ts`: the gate rules for file names, sizes,
  frozen files, and the statement allow list.
- `infrastructure/sqlite/desktop-migration-gate.ts`:
  `checkDesktopMigrations`, the sql.js dry run of the gate.
- `application/host-tools/add-local-migration.host-tool.ts`: the
  `add_local_migration` host tool.
- `infrastructure/desktop/github-desktop-build-runner.ts`: dispatches,
  polls, and cancels `build.yml` (Windows) or `build-macos.yml` (macOS) in
  `DESKTOP_BUILD_REPO`. A project with the Electron engine
  (`projects.desktop_engine`) uses `build-electron.yml` and
  `build-electron-macos.yml`.
- `infrastructure/desktop/updater-signature.ts`: the Ed25519 key pair of an
  app and the signature of each update file: minisign for the Tauri engine,
  `wandit-ed25519-v1` for the Electron engine.
- `infrastructure/desktop/desktop-build-input.ts`: writes
  `desktop-input.tar.gz`, the input of the CI, and exports the tar writer.
- `infrastructure/desktop/macos-update-archive.ts`: checks the `.app.tar.gz`
  of the macOS CI with strict ustar rules and re-packs it. The server signs
  only its own re-pack.
- `infrastructure/desktop/theme-fonts.ts`: puts the theme fonts into
  `dist/wandit-fonts/` of the app.
- `infrastructure/trigger/trigger-desktop-build-task-starter.ts`: queues the
  `desktop-build` task by id.
- `infrastructure/secrets/rotate-desktop-updater-keys.ts`: re-encrypts the
  updater keys in `pnpm secrets:rotate`.
- `src/trigger/desktop-build.task.ts` and `desktop-build.runtime.ts`: the
  `desktop-build` task, from the sandbox build to the signed build files.
- `src/trigger/build-credit-hold.ts`: the lease, heartbeat, settle, and
  refund of the desktop and mobile holds. It takes the payer from the hold row.

## Builder turn

The `builder-turn` Trigger task (WANDIT-166) runs one turn end to end.
`builder-task-queues.ts` gives it the `builder-turn` queue
(`concurrencyLimit: 1`); `builder-turn.task.ts` wires the production
dependencies; `builder-turn.runtime.ts` holds the step list and runs on
fakes in `builder-turn.runtime.spec.ts`. The API takes the project lock
and queues the run; the task only refreshes and releases the lock under
the turn id.

One run does this, in order:

1. Claims the row (`builderTurns.claimRunning`, a `queued` → `running`
   CAS under the run id); a lost claim ends the run quietly. Then loads
   the turn row and the project row (`TurnProjectRepository`); a
   non-`v2_app` project or a missing framework/template version fails the
   turn before any sandbox work; a framework without a template profile
   fails it `project_template_unknown`. The model is `turn.model ??
   V2_DEFAULT_MODEL`; a missing one fails the turn `model_missing`. A turn
   that answers waiting cards runs on the session row `model` instead: it
   continues the paused Claude Code process, which keeps its start model.
2. Reads the cost caps (`ProjectCostCapsRepository`) and the plan. The
   pre-start stop rules throw into `failTurn`: the builder flag off →
   `stopped_disabled`, a settled balance at 0 → `stopped_no_credits`,
   the monthly cap already reached → `stopped_project_cap`. Then it
   computes `capUsd` for the token claims: the lower of
   `perTurnCapCredits` (the row value or `DEFAULT_PER_TURN_CAP_CREDITS`,
   1_000_000 cc) and the settled balance at the start. On a tie the
   balance wins. With billing off, the per-turn cap only.
3. Mints the scoped proxy token (`mintLlmProxyToken`) with the run, turn,
   user, project, workspace, plan, and model claims. The chat binding
   carries the same claims.
4. Wakes a `paused` or `restoring` backend first (WANDIT-184, a 180 s
   poll, see "Backend lifecycle"). Then it builds the allow-listed env
   (`buildSandboxEnv`): the run token becomes
   `ANTHROPIC_AUTH_TOKEN`, the proxy URL `ANTHROPIC_BASE_URL`, the run id
   `ANTHROPIC_CUSTOM_HEADERS`; the real `ANTHROPIC_API_KEY` is forced to
   an empty string. An `active` `app_backends` row gives `backendUrl` for
   the egress policy; any other row, or no row, adds the note
   `Backend not ready yet` to the first status of the turn
   (`session_starting` on a cold session, `running` on a warm turn).
5. Wakes or creates the sandbox (`sandboxes.getOrCreate`, with the dev
   command and port of the template profile) and touches
   `sandbox_sessions` activity so the idle sweep leaves it alone. The
   `sandbox_waking` status is written from `onWake`, so a running sandbox
   (a warm turn) shows no waking step on the card. Then it reads the
   `app_backends` row again and, for an `active` row, writes the backend
   `.env` (`syncBackendEnvFile`). The second read covers a row that turned
   `active` while the sandbox booted.
6. Loads the `builder_sessions` row (`findByChatId`) the API created at
   turn create, then creates or resumes the `HarnessAgent` session
   through `createBuilderHarness`; a stored `resumeState` means resume, a
   harness mismatch is a failure. The session instructions give the UI
   language as a hint for the app language, the `ask_user` rule (scope
   questions before a vague first build), the description language, the
   CLAUDE.md work rules (plan, checks, a final answer of at most 100
   words), the `generate_image` rule, and the rule that online payment is
   not available. An old project keeps the CLAUDE.md of its template
   version, so these rules reach it only here. A mobile project adds the
   Expo sentence. A web project adds the app design recipe (`domain/app-recipe.ts`): one stable
   sentence per project id, so the warm CLI and the prompt cache stay
   valid. The sentence gives 3 ranked homes, one KPI form, and one chart
   form. The theme is not in it: the host writes `src/styles/theme.json`
   (see "Theme file"). Claude Code loads the template `CLAUDE.md` from the workspace root. The `session_starting` status is
   written only for a cold session: no stored state, or a resume that
   failed (`Starting a fresh session`). A warm turn goes to `running`
   directly, and that status carries the `Backend not ready yet` note
   when it applies. A `waiting_for_*` row of the same conversation
   moves to `succeeded` first — this run is its answer. A paused row of
   another conversation stays as it is, with one warning. When the stored
   state holds pending cards, the turn streams a `continue` input. For an
   `ask_user` card, `askUserOutputOf` builds the tool result: a
   `spec.answers` entry wins. Without one, the message text answers the
   first question (an exact option label picks that option). A built-in
   `askUserQuestions` card from an older pause reads the same typed
   answers (`builtinQuestionResultOf`). After the sandbox is ready, each answer file is copied to `public/uploads/` (at
   most 15 MB, `ANSWER_FILE_MAX_BYTES`). A failed copy keeps
   `path: null`, and the agent gets the URL. `spec.approval` answers the
   approval card (an unnamed approval counts as denied). A session that
   cannot resume starts fresh and hears the answers as plain text. After
   a sandbox stop, the bridge and its open tool calls are gone: an
   `ask_user` answer then resumes the same thread between turns
   (`dropPausedTurn`) and goes as the same plain text. An approval keeps
   the `continue` input.
   Two conversations share the one bridge of the sandbox. When another
   conversation ran the turn before this one
   (`BuilderTurnsRepository.findPreviousRunChatId`), the runtime uses the
   rules of a sandbox stop: `bridgeDead` is true, and the harness starts a
   new bridge that resumes the conversation by its `claudeSessionId`. A
   stored state without that id does not resume: the turn starts fresh
   with the chat recap. A resumed turn gets `otherChatNoteOf` in front of
   the user text: the files can differ from the memory of the agent. A
   chat with no stored session on a project that has code gets
   `freshSessionNoteOf`.
   A new sandbox has no transcript, so the turn that created it clears
   the resume state of every other chat of the project.
7. Starts the timers: a 60 s keep-alive (`TURN_KEEPALIVE_MS`: lock
   refresh, `sandbox.keepAlive`, `touchActivity`) and the 30 s pulse
   (`STREAM_HEARTBEAT_MS`). The pulse runs the 4 min stall watchdog
   (`TURN_STALL_MS`; a silent harness ends the turn `stalled`) and the
   `Working` heartbeat. For billing it reads
   `llm:spend:run:<runId>`; each $0.25 of spend past what the hold
   covers lands a `checkpoint:<id>:<n>` debit on the hold. It writes a
   `usage` stream event from the `llm_proxy_requests` sums. A failed
   checkpoint logs
   `builder-turn.checkpoint-failed` and the stop rules still run; a
   non-finite counter reads 0 with a
   `builder-turn.spend-counter-invalid` warn. Then the stop rules: a
   settled balance at 0 → `stopped_no_credits`, the per-turn or
   monthly cap → `stopped_project_cap`, `v2BuilderEnabled` off →
   `stopped_disabled`. Each stop commits a wip and settles the spend
   from the rows. Each stop writes the `error` event (`code` = the
   terminal status, `retryable: false`), then the `done` event with
   that status. `GENERATION_BILLING_MODE=off` skips the checkpoint and
   the balance and cap checks. The harness can end on a proxy 402
   `V2_RUN_CAP_REACHED` or `V2_DAILY_CAP_REACHED` before the next tick.
   So at the stream end and in the failure path, the task reads the
   first `cap_rejected` row of the turn. Reason `run_cap` stops the turn
   as `stopped_no_credits` when the balance set `capUsd`, else as
   `stopped_project_cap`. Reason `daily_cap` also stops it as
   `stopped_project_cap`, but its `error` code is `daily_cap`: the web
   then shows the reset time at 00:00 UTC and no Retry.
8. Streams harness parts: each `part` goes to the `ui` Trigger stream
   (`TriggerTurnEventWriter`) and to a `readUIMessageStream`
   reconstruction. A harness `error` chunk stays off the `ui` stream:
   `useChat` stops at it, and the `data-turn-error` card comes later.
   Harness `usage` events only feed the
   `builder-turn.harness-usage` log line; the money path never reads
   them. After each `reasoning-end`, the task writes a `data-thought`
   part (`reasoningId`, `seconds`, at least 1) to both streams. The UI
   shows it as "Thought for Ns".
9. On stream end `hasUnfinishedTurn` picks the path. A paused turn runs
   `suspendTurn` instead of `detach`: one `data-question`, `data-approval`,
   or `data-plan` stream part and message part per pending card, the row
   completes as `waiting_for_answer` (`waiting_for_approval` when a
   card is an approval), and the suspended state lands on the session
   row. A finished turn completes as `succeeded`. Both paths share the
   same tail: `commitTurn` commits the workspace (a commit failure only
   costs the commit, not the turn), one `data-turn-summary` part carries
   the numstat and the work seconds on the stream and in the stored
   message, `insertTurnAssistantMessage` persists the assistant message with
   usage (the proxy row sums) and commit metadata, and the resume state
   is saved on the session row. A `detach` in the middle of a turn (a
   cancel, a stall) keeps that turn in the state too, with its cards in
   `pending`, so the next message answers them. When a resumed session
   still holds an unfinished turn and no card exists to answer, the
   runtime starts a fresh session: the SDK refuses a new prompt on it.
10. Settles the hold from the `llm_proxy_requests` rows
    (`settleHoldFromRows` reads `LlmProxyRequestsRepository.sumByTurn`,
    the billed rows: `ok`, `client_aborted`, and `upstream_error` with
    the reason `stream_failed`). Each proxy row bills the cost that the
    AI gateway reports; the price table is the fallback for a row without
    a gateway cost (F5). `pricing` is `"direct"`, `finalCredits`
    the `usdMicros` sum through `usdMicrosToCentiCredits`, at the anchor
    of the hold snapshot. The snapshot
    carries `source: "llm_proxy_rows"`, `table: "llm-model-prices@8"`
    (`HARNESS_PRICE_TABLE_VERSION`), `checkpoints`, `modelId`, and
    `usdMicrosPerCredit`, and `rawUsage` the per-model sums. A
    turn with no spend (`isZeroSpend`: no row cost, no checkpoint, and no
    row that waits for its gateway cost) refunds in full instead.
    `recordUsage` and the assistant metadata take the row token sums.
    The `done` frame carries the receipt: `credits` (cc), `modelId`,
    `inputTokens`, `outputTokens`, `cacheReadTokens`,
    `cacheWriteTokens`, and the payer's settled `balanceCredits` after
    the settle.
    A failure settles at the proxy-row sum like a stop (D42), for every
    failure code (`closeHoldFromRows`). Only a turn with no spend, or a
    dead run (`run_lost`, `host_lost`, the API cancel of a dead run, the
    stranded-hold sweep), refunds the reserve and every
    `checkpoint:<id>:<n>` debit. A user Stop (cancel) keeps the file work,
    so it settles at the proxy-row sum (D39), before the wip commit. A
    Stop with no spend refunds in full. Before their last stream
    events, failure and cancel also store the assistant message with
    null metadata: the partial parts plus the `data-turn-error` part
    (failure) or the canceled `data-turn-done` part (cancel). A reload
    then shows the error card and Retry, or the Stopped line. When the
    fail CAS loses (another path ended the row), the task writes no
    `error` event: it reads the row and writes one `done` event with the
    real status.
    `GENERATION_BILLING_MODE=off` skips the settle and logs
    `billing.off` once. `builderTurns.complete`/`fail` mark the row
    terminal with a compare-and-set, so a stale task can never
    overwrite a newer turn.
11. Each terminal path ends with `finishTurn`: `counters.revokeRun` kills
    the token, the lock releases, `promoteNext` hands the slot to the
    oldest `waiting` turn, `touchActivity` runs once more, and the backend
    activity stamp (`touchActive`) runs. The
    runtime `finally` stops the timers, closes the host tools, and writes
    the `builder-turn.timing` line; the task `finally` closes the event
    writer, the two Redis clients, and the pool.
12. `builder-turn.timing` (WANDIT-253) is one log line per run that
    passes the claim and the chat check, failures included, with the ms of
    each step: `queueMs` (row create → run
    start), `prestartMs` (row reads, money checks, token mint),
    `sandboxMs`, `hostToolsMs`, `sessionMs`, `firstPartMs` (stream start
    → first harness part), `firstModelCallMs` (run start → the first
    `llm_proxy_requests` row's start, from `firstRequestStartedAtMs`),
    `streamMs`, `commitMs`, `settleMs`, `totalMs`. `sandbox` is `woke` or
    `warm`, `session` is `resumed` or `created`; a step that did not run
    is null.

Warm turns (WANDIT-253): the SDK keeps the bridge alive between turns.
`detach` only suspends the socket (`channel.suspend()`), and
`createSession({ resumeFrom })` first tries to attach to the running
bridge through its stored port and token; it spawns a new bridge only
when the attach fails. The Claude Code process inside the bridge still
starts one `query()` per turn, so the model call waits for its startup on
every turn; that cost sits inside the SDK. The runtime never caches a
session object across runs: the proxy run token rotates per run and lives
in the vendor request transformation the SDK installs at session start.

## Plan Mode

In Plan Mode the agent does not build. It interviews the user with
`ask_user` rounds, then shows a plan with `present_plan` (D27).

- Mode: `POST /api/v2/projects` and `POST .../turns` take an optional
  `mode`, `plan` or `build`. An absent value is `build`.
  `TurnsService.create` writes it to `builder_turns.spec.mode`. A body with
  `approval` is always `build`: it answers a paused build call. An old spec
  parses as `build`. The `data-turn-created` and `data-turn-summary` parts
  carry the mode, so the web knows it after a reload.
- Tools: a plan turn gets only `ask_user`, `present_plan`, `web_search`,
  and `web_fetch` (each with its key) from `BuilderHostToolRegistry`. The
  harness also blocks the built-in tools
  that write, run, or start an agent (`PLAN_MODE_BLOCKED_TOOLS`). This is a
  hard block, not only prompt text.
- Rules: the session instructions do not change. `PLAN_MODE_PROMPT`
  (`domain/plan-mode.ts`) goes in front of each plan prompt. A `continue`
  input gets no rules: the agent keeps them from the earlier prompt.
- Plan card: a paused `present_plan` call becomes a `plan` pending card and
  one `data-plan` part, id `plan-<toolCallId>`. The row completes as
  `waiting_for_answer`, so a typed message gets no 409. A typed message in
  a plan turn continues the call with `{ feedback }`: the text, the
  attachment URLs, and the preview elements that the user picked. After a
  sandbox stop, the plan and the changes go as text (`planFeedbackPromptOf`).
- Mode switch: each saved resume envelope stores the turn mode. The SDK
  fixes the tool list when a session starts. So when cards wait and the new
  turn has the other mode, the paused call cannot continue. The runtime
  resumes with `dropPausedTurn` on the same bridge: the new start replaces
  the paused call there, so a second bridge does not try to use the same
  port. A text prompt goes instead (`modeSwitchPromptOf`):
  - a build after a plan card gets the approved plan as Markdown;
  - a build with open questions gets `BUILD_NOW_PROMPT` and the answers;
  - a plan turn gets the answers after the Plan Mode rules.
- Process: the tool list is in the bridge query key, so a mode change
  starts a new Claude Code process on the same conversation. On the
  harness host, a kept session serves only the turns of its own mode and
  its own model.
- Cost: a plan turn pays its real LLM usage from the proxy rows, like each
  other turn. The hold rules do not change.

## Host tools (WANDIT-169)

Host tools run in the task process, not inside the sandbox: platform and
partner secrets never enter the VM. `BuilderHostToolRegistry` assembles
the per-turn `HostToolSet` the harness hands to the agent; `build` gets
the `builder-turn:<turnId>` hold id and the metering subject, so a paid
tool reserves a measured child event under the parent hold. `close`
releases per-turn clients (none today — connectors land in a follow-up).

- `generate_image` reuses the V1 `generateBuildImage` pipeline (R2
  upload, renditions) and writes the bytes into the sandbox project. The
  gateway models are fixed in `builder-turn.deps.ts`, not read from
  `AI_IMAGE_MODEL`: GPT Image 2.5 Flare for a new image, GPT Image 2.5
  Sunburst for an edit of the user's photos. Rules it pins: the `path`
  must stay under `public/` or `src/assets/` (checked before any credit moves); at most 30 calls per
  turn (`BUILDER_MAX_IMAGES_PER_TURN`; V1 keeps `MAX_IMAGES`, 6 per build); the file extension follows the stored media type;
  a child hold is reserved per call (`builder-turn-image:<turnId>:<n>`),
  gateway evidence is captured before settlement, a provider failure
  refunds, and a `failed`/`unavailable` result returns to the agent
  instead of throwing. `null` `holdEventId` answers `failed` — a paid
  tool never runs unbilled.
- `web_search` searches the web through Exa (`POST /search`) to confirm
  a current doc, API, version, or error text. The registry adds it only
  when `EXA_API_KEY` exists, in build and Plan Mode turns, never in a
  security scan. The input `depth` picks the Exa type: `standard` sends
  type `auto` (30 s timeout); `deep` sends type `deep` with a text
  `outputSchema` (60 s timeout) and returns the Exa `output.content` as
  `answer`, cut to 4,000 chars. Each call holds the documented worst
  case of its type as a `web_search` child under the turn hold
  (`WEB_SEARCH_CREDITS`, 21 cc: 10 results with text, $0.017; or
  `DEEP_WEB_SEARCH_CREDITS`, 27 cc: $0.022; key
  `builder-turn-web-search:<turnId>:<n>`). A success settles it at the
  Exa `costDollars.total` plus 20 percent (`vendorCostToCentiCredits`).
  Without a cost from Exa, or with a cost of 0, it settles at the
  documented price of the returned pages (`exaDocumentedCostUsdMicros`:
  the search price of its type plus the text of each returned page)
  plus 20 percent.
  `rawUsage.exaSearchType` records the type. A failure or a throw
  refunds it. A refund keeps the cost of a search that Exa billed
  (`refundWithProviderCost`). At most 20 calls per turn
  (`BUILDER_MAX_WEB_SEARCHES_PER_TURN`), of which at most 5 are deep
  (`BUILDER_MAX_DEEP_WEB_SEARCHES_PER_TURN`); the text of each result is
  cut to 2,000 chars. The log line holds no query text. A result keeps
  the Exa `favicon` only when it is an `https:` URL.
- `web_fetch` reads one public web page as markdown through Firecrawl
  (`POST /v2/scrape`). The registry adds it only when `FIRECRAWL_API_KEY`
  exists, in build and Plan Mode turns, never in a security scan. The
  input is `publicWebUrlSchema`: a public http(s) URL of at most 500
  chars. A page in the Redis cache (`RedisWebPageCache`, 24 h, shared by
  all users) costs nothing and does not count. Each other call holds the
  documented worst case as a `web_fetch` child under the turn hold. The
  hold is `WEB_FETCH_CREDITS`, 18 cc: a PDF of 5 pages, 6 Firecrawl
  credits. Its key is `builder-turn-web-fetch:<turnId>:<n>`. A success
  settles it at the Firecrawl cost plus 20 percent: `creditsUsed` x
  `FIRECRAWL_USD_MICROS_PER_CREDIT` (2,500 uUSD). Without a cost, or with
  a cost of 0, it settles at the hold. Sometimes Firecrawl reads and bills
  a page that is not readable (an error page, an empty page). That call
  also settles at its cost plus 20 percent. A read with no bill, or a
  throw, refunds it. At most 20 provider calls per turn
  (`BUILDER_MAX_WEB_FETCHES_PER_TURN`). One answer holds 20,000 chars
  (`WEB_FETCH_PAGE_CHARS`), and `offset` gives the next part; the tool
  keeps at most 200,000 chars of a page. The log line holds only the host.
- `capture_site` captures one public page for a site clone: screenshot
  bands at 1440 px and 390 px, the page HTML, the style sheets, the
  computed styles, and the image and font files. The registry adds it only
  when `FIRECRAWL_API_KEY` exists, in a build turn of a web app. Firecrawl
  opens the source site; the sandbox gets only files, under
  `/tmp/wandit/clone/<captureId>` and `public/clone/`. Each call holds
  the documented worst case as a `site_capture` child under the turn hold
  (`SITE_CAPTURE_CREDITS`, 12 cc: 2 viewports of at most 2 Firecrawl
  requests; key `builder-turn-site-capture:<turnId>:<n>`). A capture
  settles it at the Firecrawl cost of its scrapes plus 20 percent. When a
  scrape sends no cost, or the sum is 0, it settles at the hold. A failure or a throw
  refunds it. A failed capture keeps the cost of the scrapes that
  Firecrawl billed (`refundWithProviderCost`). The tool clones any public page, also a sign-in or payment page:
  the users are business owners, and the audit row finds a user who abuses it. At most 3 calls per turn
  (`BUILDER_MAX_SITE_CAPTURES_PER_TURN`), and one capture stops after
  190 s. The worker downloads each file with `fetchPublicBytes`
  (`docs/v2/security.md` section 15). A capture writes one `site.captured`
  audit row. The result holds the clone rules (`SITE_CLONE_RULES`).
- `compare_clone` compares a full-page screenshot of the preview with a
  capture and returns the mismatch percent of each band. It comes with
  `capture_site`: a build turn of a web app, with the key. It is free. At
  most 8 calls per turn (`BUILDER_MAX_CLONE_COMPARES_PER_TURN`). A band
  above 5 % (`CLONE_BAND_PASS_PERCENT`) gets a diff image in the capture
  folder.
- `suggest_follow_ups` shows 2 or 3 next ideas under the answer, in
  build turns only (not Plan Mode, not a security scan). It is
  `"not-applicable"`, free, and its execute only answers `{ status: "ok" }`.
  The chat reads the streamed tool input; a click sends one idea as the
  next message. The project instructions ask for one call per build turn.
- `ask_user` asks the user 1 to 4 questions in one call. It is
  `"not-applicable"`, has no execute, and pauses the turn. The harness
  cuts the input to the card limits (`askUserQuestionsOf`). The built-in
  `askUserQuestions` is inactive. An option with `recommended: true` gets
  a badge on the card.
- `present_plan` shows the plan for approval, in Plan Mode only. It is
  `"not-applicable"`, has no execute, and pauses the turn like `ask_user`.
  The harness cuts the plan to the card limits (`presentPlanOf`). See
  "Plan Mode".
- `request_network_host` (WANDIT-180) asks to reach one extra egress
  host. It is `"user-approval"`, so the user approves first; the body
  runs only on approval. It checks the host with `isValidNetworkHost`.
  Then one transaction appends it to `projects.networkAllowedHosts` (a
  deduping write), writes a `network.host_allowed` audit row, and calls
  `SandboxHandle.allowHost` last to apply it with no restart. `allowHost`
  routes through the live harness session, so the proxy run-token
  transformation survives. A bad host, a `supabase.co` or `supabase.com`
  host (WANDIT-283), or a failed step answers `denied`. A failed step
  rolls back both rows, so the next start does not allow the host.
  See `docs/v2/security.md` section 5.
- Approval state comes back in `toolApproval`; a tool with
  `"user-approval"` pauses the stream on an approval request the same
  way `ask_user` pauses for an answer. `generate_image` is
  `"not-applicable"` — it never asks.
- `set_theme` changes the app theme on the user's words. Only a build
  turn of a web-app@1.1.0+ project gets it (`supportsAppTheme`). It is
  `"not-applicable"`. The input is all optional strings, parsed with
  tolerance (`parseThemePatch`). A bad value changes nothing, and the result
  text lists the allowed values. See "Theme file".
- MCP connector tools are out of scope here: they need the Nest
  container, and the task has none (follow-up issue).

## Theme file

A web-app@1.1.0+ project keeps its theme in `src/styles/theme.json`. The
template reads it at load and refuses a file that fails its schema. Only
the host writes the file, always with `buildAppThemeFile` and
`appThemeFileText` (JSON with tabs). The template settings deny Edit and
Write on it to the agent. The writers:

1. The pre-turn fallback (`ensureThemeFile` in `builder-turn.runtime.ts`).
   After the sandbox is ready, it reads the disk file and the HEAD file
   (`git show`). A theme.json in HEAD that parses wins over a different
   disk file (a dead worker ran no guard). A HEAD file with origin
   `template` gets card 1 of the deal for business `other`, with origin
   `host`. With no HEAD file, a missing, broken, or `template` disk file
   gets the same card.
2. The theme question. An `ask_user` question with `theme: { business }`
   and no options gets the 3 cards of `dealThemeCards` as options when the
   turn pauses. Each tray option carries its whole file in `theme`. The
   answer turn (`themeOfAnswer`) builds the picked card again from its
   look id (the deal has no state) and writes it (origin `user`) before
   the agent resumes. "You choose" writes card 1 (origin `host`). A skip,
   or text without a pick, writes card 1 too, but keeps a theme with
   origin `user`. The answer gets the host note "Theme set: <name>." or
   "Theme kept: <name>.", then "Do not edit src/styles/theme.json."
3. The `set_theme` host tool (`applyThemePatch`). A business-only call
   never replaces a theme that the user picked. A reroll keeps the mode
   of a theme that the user picked. A call that keeps the same source
   keeps the file name, so the name of an AI theme survives "make it dark".
   A name with a control character takes the default name, because the
   commit message "Theme: <name>" must not get a fake git trailer.
4. The turn-end guard (`restoreThemeFile`). Before each commit (success,
   stop, and cancel) and at the end of a failed turn that is not stale,
   the runtime compares the file with the last file that the host knows in
   this turn. On a difference it writes the host file back and logs
   `builder-turn.theme-file-restored`. This undoes a write from a script or
   `biome --write` that the deny rules do not see. A failed turn has no
   turn commit. When the host file differs from HEAD, the failed turn
   commits only `src/styles/theme.json` (source `wip`, message
   "Theme: <name>"). So the next pre-turn fallback keeps that theme.
5. The Save of the builder Thème sheet: `PUT /api/v2/projects/:id/theme`
   (`AppThemeService.save`) with `{ selection, expectedHeadSha, name? }`.
   `name` is the name of an AI theme draft. It takes
   the turn lock (holder `restore:theme-<uuid>`, so a turn submit answers
   409), builds the file with origin `user`, writes it, and commits only
   `src/styles/theme.json` (`commitTurn` with `paths`) with source `theme`
   and the message "Theme: <name>". It never boots a sandbox. 409 codes:
   `BUILDER_TURN_RUNNING` (lock held), `BUILDER_TURN_WAITING`,
   `PREVIEW_NOT_RUNNING`, and `THEME_HEAD_MOVED` (the sandbox HEAD is not
   `expectedHeadSha`, or the head CAS fails). A failed git command or push
   resets HEAD to `expectedHeadSha` and writes the old file back. After a
   later failure, code.storage can hold the commit, so the sandbox keeps the
   commit and the new file. 10 saves per user per minute (`@RateLimit`).
6. The AI theme designer of the Thème sheet:
   `POST /api/v2/projects/:id/theme/design` (`AppThemeDesignService`) with
   `{ prompt, current: { name, selection } }`. One `generateObject` call on
   `AI_THEME_MODEL` (LLM task `theme_design`) answers three seeds, two
   fonts, and the style axes (`appThemeDesignSchema`).
   `domain/app-theme-design.ts` holds the prompts and turns the answer into
   a seeds selection (the structure axes stay the user's) and a safe name.
   The route answers `{ theme }`, a draft with origin `user`, and writes
   nothing: the Save above commits it. Each design holds
   `THEME_DESIGN_RESERVE_FLOOR_CREDITS` (usage operation `theme_design`,
   token-priced) and settles from the tokens. A failed design costs the
   user 0: a call that ended settles at 0 with a `refunded_failure` ref,
   and a hold with no call is refunded. Answers: 404 (scope, V1, or before
   web-app@1.1.0), 503 `THEME_DESIGN_UNAVAILABLE` (no provider key), 402
   `INSUFFICIENT_CREDITS`, 502 `THEME_DESIGN_FAILED`, 429 above 10 designs
   per user per minute.

`GET /api/v2/projects/:id/theme` answers `{ theme, world, headSha,
editable }`. It reads the file and HEAD of the running sandbox, else the
file at the stored `main` head through `GitFileReader` (code.storage
`GET /repos/file`, `git:read` token). A missing or broken file answers the
pre-turn fallback file (`fallbackThemeSelection`). Without a sandbox and a
stored head it answers 409 `PREVIEW_NOT_RUNNING`. `editable` is false before
web-app@1.1.0; `theme` is then the template default
(`APP_THEME_TEMPLATE_SELECTION`, origin `template`).

A web-app@1.0.0 project has no theme file and gets none of these steps.
`infrastructure/template/app-theme-drift.spec.ts` keeps the template
`theme-options.ts` equal to `APP_THEME_OPTIONS` and the template
`theme.json` equal to the host build of `APP_THEME_TEMPLATE_SELECTION`.

Run a turn locally: from `apps/server`, start the worker with
`npx trigger.dev@4.5.3 dev`, then create a turn through
`POST /api/v2/projects/:projectId/turns`. The handoff queues the run by
task id `builder-turn`; watch it in the Trigger dev dashboard. The
worker needs `DATABASE_URL`, `REDIS_URL`, `TRIGGER_SECRET_KEY`,
`V2_DEFAULT_MODEL`, `LLM_PROXY_SIGNING_KEY`, the sandbox envs
(`VERCEL_SANDBOX_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID`), and the
code.storage envs.

Switch `V2_HARNESS`: `claude-code` is the default and only built harness
(D17). The task calls `createBuilderHarness(env.V2_HARNESS)`; an unknown
value throws `HarnessNotBuiltError` before the sandbox starts. OpenCode
joins the same enum later; the runtime only sees the `BuilderHarness`
port.

## Backend tools (WANDIT-186)

Eight host tools act on the hidden Supabase project of the app. They live
in `application/host-tools/backend/` and run in the `builder-turn` task.
They call the interactive `SupabaseManagementClient`: a full rate-limit
bucket answers `rate_limited` with `retryAfterSeconds` at once. A
`run_sql_write` query gets one fetch and no retry. The migration text can
retry once, and the unique sha stops a second run. The schemas and
`backendToolNames` live in
`packages/contracts/src/v2/backend-tools.ts`. The worker needs
`SUPABASE_PLATFORM_TOKEN` and `SUPABASE_PLATFORM_ORG_ID`; `set_secret` and
`enable_ai` also need `APP_SECRETS_ENCRYPTION_KEY`.

- No tool creates or wakes a backend. `resolveActiveBackend` answers
  `backend_paused` for a paused row and `backend_not_ready` for every other
  row that is not `active` with a ref, before any upstream call. An active
  row gets the activity stamp. Without `SUPABASE_PLATFORM_TOKEN` every
  tool answers `failed`.
- `runBackendTool` is the body of every `execute`. It parses the input
  with the tool schema first: the harness passes the raw model JSON to
  `execute` and does not parse it. It turns each error into a typed
  failure (`mapClientError`), so a tool never throws to the agent. It
  writes one `host-tool.backend` log line per call with the tool, the ref,
  the status, and `durationMs`.
- Approval: the harness reads `toolApproval` per tool name; the AI SDK
  `needsApproval` option of a custom tool is not read
  (`resolveCustomToolApproval` in `@ai-sdk/harness`). So each write the
  user approves is its own tool with `"user-approval"`.

| Tool | Approval | Does | Audit action |
| --- | --- | --- | --- |
| `apply_migration` | not-applicable | Applies an additive migration. A destructive one (`isDestructiveMigration`) answers `needs_approval`. | `backend.migration_applied` (`name`, `sha256`, `destructive`) |
| `apply_destructive_migration` | user-approval | Applies any migration. | `backend.migration_applied` with `destructive: true` |
| `run_sql` | not-applicable | A read (`classifySql`) with `read_only: true`, first 200 rows. A write answers `needs_approval`. | none |
| `run_sql_write` | user-approval | Runs the statement with `read_only: false`. | `backend.sql_written` (`queryHash`, `returnedRows`: the rows the endpoint answered), never the text |
| `deploy_function` | not-applicable | Deploys `supabase/functions/<slug>/` as one multipart request: one folder level, at most 50 files and 5 MB, `index.ts` required. Answers the slug and the function URL. | `backend.function_deployed` (`slug`, `version`) |
| `set_secret` | not-applicable | Pushes one `project_secrets` value to the Edge Function secrets. | `secret.synced` (`name`, `source`) |
| `get_advisors` | not-applicable | The Supabase advisors plus the wandit RLS check. | none |
| `enable_ai` | user-approval | Mints the app AI gateway key when it is absent and pushes `WANDIT_AI_API_KEY` and `WANDIT_AI_GATEWAY_URL`. Answers the chat models, the media models of each kind, and the speech voices. Its description teaches the chat and media routes. See App AI gateway. | `secret.synced` (`name`, `source`) |

Migration ledger: `wandit.migrations (name primary key, sha256 unique,
applied_at)`, created on the first call. `apply_migration` sends the ledger
insert first and the migration SQL after it in one text. The Management
API runs one text as one implicit transaction (UNVERIFIED for the Beta
endpoint). So the row and the migration commit together. A retry after a
commit fails on the unique sha. The audit row follows the commit, before
the file write. A known sha answers `skipped` and writes the file again
from the stored name and `applied_at`. The file is
`supabase/migrations/<yyyymmddHHMMSS>_<name>.sql` in the sandbox; the turn
commit takes it. The RLS check reads `public` only, so the `wandit` schema
never counts.

Secrets: `set_secret` reads the value with `ProjectSecretsService.readValue`;
no row answers `missing`, and the web app shows the Cloud tab secret input.
`generate` stores 32 random bytes (base64url) as a `user` row only when no
value exists, so a repeated call never rotates a key. After the push,
`project_secrets.synced_to_backend_at` holds the time of the read; a value
written after the read keeps no stamp. A new value through `upsert` sets
the stamp back to null. The value never reaches an output, a log line, an
audit row, or an error. A refused `bulkCreateSecrets` call carries a fixed
detail, because the upstream message can echo the value. An Edge Function
reads a secret with `Deno.env.get`; TanStack server functions do not get it.

Two services serve later callers. Both take the resolved `BackendRef`, so
the caller runs `resolveActiveBackend` first.

- `AdvisorsService.run(backend)` answers `GateFinding[]`. It holds the
  Supabase security and performance lints, without `INFO`. It adds one
  `wandit_rls_missing` error for each `public` table with RLS off or
  without a policy. The `get_advisors` tool calls it; the publish gate
  reads the advisors itself.
- `BackendSecretsService.push(backend, name)`: one push and the sync
  stamp. The connectors of WANDIT-189 call it.

The tool cards in `apps/web` are a follow-up (UI); they read the same
contracts.


## Versions and the git store

Every turn ends in one git commit on the project's code.storage
repository (WANDIT-152/171, D21). The sandbox disk is temporary; the
repository is the durable copy.

- Repository name: `wandit/<projectId>`. The remote URL is
  `https://<org>.code.storage/wandit/<projectId>.git` — never with a
  token inside.
- Credentials are ES256 JWTs minted locally with the org's private key
  (`CODE_STORAGE_PRIVATE_KEY`, `CODE_STORAGE_ORG`). Claims: `iss` = org
  slug, `sub` = `wandit-api`, `repo` = the repository name, `scopes`,
  `iat`, `exp`. A JWT is for one repository only, so a project token
  cannot touch another project's code (a live probe confirmed it).
- A restore or mobile-build credential carries `git:read` only. A push
  credential carries `git:read` + `git:write` and the `refs` claim
  `[["refs/heads/main", ["no-force-push"]], ["*", ["no-push"]]]`: no force
  push, no other branch, no tag. code.storage still accepts a delete of
  `main` and a new `main` (the LIMIT at `PUSH_MAIN_REFS`).
- A push or restore credential lives 120 s, and each push mints a new
  JWT. A mobile-build credential lives 600 s on the Trigger worker. A
  repository-admin call carries `repo:write` (TTL 300 s).
- The git URL passes the JWT as `https://t:<jwt>@<org>.code.storage/...`.
  `redactRemoteUrl` masks it for logs; errors never carry it.
- One commit per turn: `git add -A`, `commit --allow-empty` with the
  trailers `Wandit-Message: <messageId>` and `Wandit-Chat: <chatId>`, then
  `git tag -f msg/<messageId>`. The trailer is the idempotency key: a
  retried call does not add a second commit for the same message.
- The patch (`git show`, capped at 1 MB) and the numstat go to R2 under
  `git/<projectId>/patches/<sha>.diff` and `.numstat`.
- Write order: R2 objects, then `git push <url> HEAD:main`, then the
  `app_commits` row, then the `app_branches` `main` head as a
  compare-and-swap on the previous head. When no `main` row exists, the
  write creates it for any previous head. The template init commits
  outside `commitTurn`, so the first turn has no row. A head mismatch
  answers 409 `VERSION_CONFLICT`.
- A fresh sandbox restores the code through `RepoRestorer`: `fetch` +
  `reset --hard FETCH_HEAD` when `.git` exists (the template commit of a
  new sandbox can have another root than the project, so `git pull` can
  refuse), and else an in-place `init` + `fetch` + `reset --hard` +
  `clean -fd`. No `git clone`: it stores the URL with the JWT in
  `.git/config`.
- A restore is copy-forward: `git read-tree -u --reset <sha>` sets the
  worktree to the old content and a NEW commit lands on top
  (`source = 'restore'`, `restored_from_sha` points at the target).
  History never rewinds. Before the reset, uncommitted files become a
  `wip` version "Before restore"; a failed save stops the restore. After
  the restore commit, `pnpm install --frozen-lockfile --prefer-offline`
  runs, and a failed install only logs a warning. The restore lock lives
  2 min, and the restore refreshes it every 60 s.
- Routes: `GET /api/v2/projects/:id/versions` (cursor, max 50),
  `GET .../versions/:sha/diff`, `POST .../versions/:sha/restore` (409
  `BUILDER_TURN_ACTIVE` while a turn runs).
- `GET /api/v2/projects/:id` answers `hasCodeChanges`: true when one
  `app_commits` row has a null numstat, or a numstat with a path that is
  not `src/styles/theme.json`. The host can write `theme.json` before a
  turn, so a text-only turn commits `[]` or only that file. The template
  commit has no row. While the flag is false, the web preview never
  shows the template app: a running turn shows the build step, and no
  turn shows the "waiting for your next step" note. A stopped turn writes
  its wip commit before `done`, so the refetch at the stream end sees it.

## LLM proxy

`POST /api/v2/llm/v1/messages` and `POST /api/v2/llm/v1/messages/count_tokens`
forward Anthropic Messages API traffic to the configured upstream. The
sandbox holds only a run token; the real provider key never leaves the API.
The token check, caps, and usage-row code live in `LlmProxyService`, not in
the controller. The service reads the Anthropic Messages format and the run
token only. The OpenAI-compatible route of the apps has its own service (see
App AI gateway).

Check order, per request:

1. **Token.** `Authorization: Bearer <run token>` is the only auth (the
   route is `@Public()`; session guards do not run). The token is
   `base64url(json).base64url(hmac-sha256)`, signed with the first key of
   `LLM_PROXY_SIGNING_KEY`; verification accepts any key in the list, so
   rotation adds the new key, then swaps minting. Claims: `runId`,
   `turnId`, `userId`, `projectId`, `workspaceId`, `plan`, `capUsd`,
   `model` (the turn model; absent on an older token), `exp`
   (mint + 65 minutes: a 60-minute turn never loses its token). A bad or
   expired token gets 401 `V2_TOKEN_INVALID` and writes no row. A token
   whose run was revoked (`llm:revoked:run:{runId}` exists — the turn
   ended) gets the same 401 and also writes no row.
2. **Model.** The body's `model` must be `V2_DEFAULT_MODEL` or have a
   row in the price table (pricing v8 D10: every priced model for every
   user). The proxy does not read the token `plan`. A dated bare id like
   `claude-haiku-4-5-20251001` — what Claude Code sends for its aliases —
   is normalized to `anthropic/claude-haiku-4-5` before the check. An
   absent model means the default. A denied model gets 403
   `V2_MODEL_DENIED` and a `model_denied` row. When the token `model` is
   not a Claude model, a body model with another base id also gets 403
   `V2_MODEL_DENIED` (reason `turn_model:<id>`). This pin keeps a pool
   with no top-up on its standard turn model.
3. **Rate limit.** Redis `llm:rl:run:{runId}`, `INCR` + `PEXPIRE`, fixed
   60 s window, 120 requests per minute (ESTIMATE). Over the limit: 429
   `V2_RATE_LIMITED` with `retry-after: 60` and a `rate_limited` row.
4. **Run cap.** Redis `llm:spend:run:{runId}` micros vs `capUsd`. Over:
   402 `V2_RUN_CAP_REACHED` and a `cap_rejected` row. At the turn start,
   the runtime mints `capUsd` as the lowest of three values: the per-turn
   cap, the pool budget, and the rest of the monthly member limit. The pool
   budget is the spendable balance of the payer plus the unspent hold of
   this turn (`MeteringService.reportLiveSpend`). When the
   pool sets the cap, the turn stops as `stopped_no_credits` at the first
   request over it, and the chat shows the upgrade banner. When the member
   limit sets it, the turn stops as `stopped_project_cap` with the failure
   code `member_limit`. Else it stops as `stopped_project_cap`.
   `GENERATION_BILLING_MODE=off` skips this check.
5. **Daily user cap.** Redis `llm:spend:user:{userId}:{yyyymmdd}` micros vs
   `LLM_PROXY_DAILY_USER_CAP_USD` ($50, ESTIMATE until
   WANDIT-174). Over:
   402 `V2_DAILY_CAP_REACHED` and a `cap_rejected` row. The builder-turn
   runtime then stops the turn as `stopped_project_cap` with the failure
   code `daily_cap`. The chat shows the reset time and no Retry.
   `GENERATION_BILLING_MODE=off` skips this check. `LLM_DAILY_CAP_OFF=true`
   skips only this check; set it only on staging for tests.

Then the forward. `upstreamFor(modelId, env)` picks the upstream and key.
A `paperinstruments/` model always goes to `https://api.paperinstruments.com`
with `PAPERINSTRUMENTS_API_KEY` (Bearer) and the id without the prefix,
whatever `V2_LLM_UPSTREAM_BASE_URL` names. Other models get
`AI_GATEWAY_API_KEY` when the upstream host is `ai-gateway.vercel.sh`,
`OPENROUTER_API_KEY` for `openrouter/` model ids or an `openrouter.ai`
host, `ANTHROPIC_API_KEY` otherwise. Anthropic gets `x-api-key`; the
gateway and OpenRouter get `Authorization: Bearer`. A missing key is a 503
`V2_ENV_MISSING` naming the value. The upstream gets
`anthropic-version`, `anthropic-beta`, `X-Wandit-Run`, the query string,
and the body bytes unchanged — except `model`, rewritten to the upstream's
id when the two differ (api.anthropic.com gets the bare id the client
sent, a gateway gets the normalized `anthropic/...` id). A Paper request
also gets `x-session-id` when the Claude Code session id is a UUID (for
cache reads). Each `document` (PDF), `thinking`, and `redacted_thinking`
block, also one inside a `tool_result`, becomes a text block: Paper
answers 400 to them, and they stay in the chat history. Paper answers an
empty balance with 429 `insufficient_quota`; the proxy reports it to
Sentry and answers 402, so Claude Code does not retry it. The body
cap is 4 MiB, set in `main.ts` at the route level.

The answer streams through without buffering; each chunk also feeds the
SSE usage parser (`message_start` → input/cache counts, `message_delta` →
output). A client abort writes a `client_aborted` row with the counts seen
so far. Every request ends in one `llm_proxy_requests` row: token claims,
provider, normalized model id, token counts, `usdMicros` from
`LLM_MODEL_PRICES`, status, and latency. A model with no price row fails
closed: 503 `V2_MODEL_UNPRICED` before the forward, no row. WANDIT-151
adds the price row of the default model before the first turn. The row
lands before the Redis counters, so a failed insert never inflates
spend. The rows are the billing source of truth for a turn; the
`llm:spend:run:<runId>` counter only drives the mid-turn checkpoints.
With the Langfuse keys set, the parser also rebuilds the answer, and
`finish` sends one generation for each Messages call
(`docs/observability.md`).

Two sweeps maintain the money records. `reconcile-agent-sessions`
(Trigger cron `*/15 * * * *` UTC, queue `meteringMaintenanceQueue`)
reprices settled `agent_session` events. Each run takes events 10
minutes to 48 hours old, 200 at a time.
`MeteringService.reconcileAgentSession` reprices one under ledger key
`reconcile:<id>` and marks it `reconciled`. An event whose turn has no
`ok` row is skipped with a `reconcile.agent-session.no-rows` warn. The
rows are the truth only when they exist. `recover-stranded-metering`
(the stranded-hold sweep) gives `agent_session` holds a 180-minute stale
window (`AGENT_SESSION_STALE_AFTER_MS`); other operations keep 40
minutes. The window only matters for a queued turn: the runtime takes an
execution lease on the hold at start and renews it on every 30 s pulse,
so the sweep never refunds a running turn. The lease token is a random
uuid per run (`execution_lease_token` is a uuid column; the Trigger run
id is not one). A turn that finds its hold
`refunded` at start fails instead of running without a hold. The `sandbox` operation sits in the registry — measured per
minute, rate zero, `customerBillable: false` — and has no writer before
WANDIT-196.

Token revocation: the builder-turn task (WANDIT-166) calls `revokeRun`
when the turn completes or fails; the API calls it on cancel and on the
stream end.

Env: `LLM_PROXY_SIGNING_KEY`, `V2_DEFAULT_MODEL`,
`V2_LLM_UPSTREAM_BASE_URL` (unset → `https://api.anthropic.com`),
`ANTHROPIC_API_KEY`, `AI_GATEWAY_API_KEY`, `OPENROUTER_API_KEY`,
`PAPERINSTRUMENTS_API_KEY` (API only), `REDIS_URL`, `GENERATION_BILLING_MODE` (`off` skips the hold, the
checkpoints, the settle, and the proxy run and daily spend caps; the env
schema refuses `off` when `NODE_ENV=production`), `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`
(both unset: no Langfuse export), `LANGFUSE_BASE_URL` (unset →
`https://cloud.langfuse.com`, the EU region). Logs carry ids, tokens
counts, micros, and status — never a body, a token, or a provider key.
Langfuse gets the bodies; logs still never do.

## App AI gateway

A V2 app can call AI models. The Supabase Edge Function of the app sends an
OpenAI chat completions request to the API. The API checks the request,
forwards it to the Vercel AI Gateway, streams the answer back, and bills the
payer of the project (metering operation `app_ai_gateway`). The same base
URL also makes images, speech, transcripts, and videos (see Media routes).
All kinds use the same operation. The builder agent turns the feature on
with the host tool `enable_ai`. The user sees the usage in the AI panel of
the More view. The shared names and schemas are in
`packages/contracts/src/v2/app-ai.ts` (key, chat, tool, panel) and
`packages/contracts/src/v2/app-ai-media.ts` (media models and bodies, video
token claims).

### Key

- Format: `wnd_ai_`, the project id as 32 hex digits without dashes, `_`,
  and 32 random bytes as 43 base64url characters (`APP_AI_KEY_PATTERN`).
  256 random bits stop a brute force. `domain/app-ai-key.ts` mints, parses,
  and compares the key.
- The key is one `system` row of `project_secrets` with the name
  `WANDIT_AI_API_KEY`, encrypted like every secret. No other table holds it.
  The gateway is on while the row exists.
- `userSecretNameSchema` refuses the `WANDIT_` prefix, so a `user` row never
  takes the name.
- Enable inserts the row only when it is absent. Two concurrent enables then
  agree on one key. A repeated enable keeps the key, so a running app never
  breaks. Rotate replaces the row. Turn off deletes the row.
- Each enable and rotate pushes `WANDIT_AI_API_KEY` and
  `WANDIT_AI_GATEWAY_URL` to the Edge Function secrets in one
  `bulkCreateSecrets` call. Then it writes one `secret.synced` audit row. The
  URL is `/api/v2/ai/v1` on `V2_LLM_PROXY_PUBLIC_URL`, or on
  `BETTER_AUTH_URL` when that is unset.
- Enable and rotate need an `active` backend. The check runs before the mint,
  so a paused or missing backend never gets a new key. When the push fails
  after a rotate, the app keeps the old key, and the gateway refuses it. A
  later enable pushes the stored key.
- The key never goes to the sandbox env, the sandbox `.env`, the Worker
  bindings, a tool answer, a log line, an audit value, or an HTTP answer.
  The publish secret scan blocks it (rule `wandit_ai_api_key`, also in
  `server/`). The Sentry scrubber replaces each string that holds `wnd_ai_`.
- The pause sweep (`deleteAllForProject`) deletes the row with the backend.
  A later `enable_ai` mints a new key.

### Request flow

`POST /api/v2/ai/v1/chat/completions` is `@Public()`: no session guard runs.
No CORS rule allows it, because a browser never calls it. The body cap is
4 MiB (`main.ts`), for images as data URLs. `APP_AI_MODELS` holds 21 chat
models. The default (`APP_AI_DEFAULT_MODEL`) is `google/gemini-3-flash`:

- Google: `google/gemini-3-flash`, `google/gemini-3.1-flash-lite`,
  `google/gemini-4-neon`, `google/gemini-4-carbon`,
  `google/gemini-4-hydrogen`, `google/gemini-4-argon`,
  `google/gemini-3.8-flash`, `google/gemini-3.7-flash`.
- OpenAI: `openai/gpt-5.4-mini`, `openai/gpt-5.4-nano`, `openai/gpt-5.4`,
  `openai/gpt-6.1-sol`, `openai/gpt-6.2-sol`, `openai/gpt-6.2-astra`,
  `openai/gpt-6.1-terra`.
- Anthropic: `anthropic/claude-haiku-4.5`, `anthropic/claude-sonnet-5.5`,
  `anthropic/claude-haiku-5.5`, `anthropic/claude-opus-5.5`.
- Other: `deepseek/deepseek-v4.1-flash-1017`, `zai/glm-5.3`. `zai/glm-5.3`
  takes text input only.

The base input rate goes from 0.10 USD (`anthropic/claude-haiku-5.5`) to
8 USD (`openai/gpt-6.2-astra`) for 1M tokens (seed of 2026-11-19). Thus the
`enable_ai` text tells the agent to keep the default model unless the app
needs a stronger one. `AppAiGatewayService`
(`application/services/app-ai-gateway.service.ts`) runs these steps. Steps
1, 2, 4, the upstream key, and the reserve run in the shared
`AppAiAdmission` (see Shared admission):

1. **Auth.** It parses the key, reads the `system` row of that project, and
   compares the SHA-256 digests with `timingSafeEqual`. A bad format answers
   401 before a database read. An unknown, deleted, or V1 project, or no row,
   gets the same 401 `invalid_api_key`. No step writes a row before this.
2. **Project.** A suspended project answers 403 `project_suspended`.
3. **Body.** `appAiChatCompletionRequestSchema` keeps only the allowed
   fields. It drops `models`, `providerOptions`, and `service_tier`: they
   change the billed model or the price. A bad body answers 400
   `invalid_request` with the issue paths, never the values. A content part
   must be text or `image_url` (detail `auto`, `low`, or `high`): a file or
   audio part bills a cost that the reserve cannot estimate. `cache_control`
   on a message, a content part, or a tool answers 400: an Anthropic 1-hour
   cache write costs 2 times the input rate, and the hold and the token
   fallback bill input at most at the 1.25 times write rate. A model
   outside `APP_AI_MODELS` answers 400
   `model_not_allowed`. No model means `APP_AI_DEFAULT_MODEL`.
4. **Rate limit.** Redis fixed window `builder:rate:app-ai:<projectId>`
   (`rateLimitKey` and the `RateLimitStore` of `RedisRateLimitGuard`), 60
   requests per 60 s (ESTIMATE). Over: 429 `rate_limited` with `retry-after`. A Redis
   error answers 503 `gateway_unavailable`: a money path fails closed.
5. **Price and key.** `ModelPricingService.quoteTokenUsage` prices the
   estimate: body bytes / 4 input tokens, plus 5,000 tokens for each image
   part (ESTIMATE), plus the output cap. Each estimated input token bills at
   the cache write rate when the model has one, else at the input rate.
   `priceAtPromptSize` (`metering/domain/model-pricing.ts`) picks the tier
   rate that the estimated prompt reaches, from the `*_tiers` lists of the
   catalog row. For example, `anthropic/claude-haiku-5.5` costs 5 times the
   base rate from 100,001 input tokens, and the gpt-6 models 2 times from
   272,001. `quoteTokenUsage` uses a tier only when the caller gives the
   prompt size of one upstream call (`promptTokens`). A usage that sums
   many steps (a V1 chat turn, a page build) bills the base rates. The
   hold is an estimate, not a money limit: the settle can be above it. An unpriced model or no `AI_GATEWAY_API_KEY` answers 503
   `gateway_unavailable`.
6. **Reserve.** First the standard-model rule: when the project owner is
   not a paid owner, a model outside `STANDARD_MODEL_IDS` answers 403
   `model_not_allowed`, also with billing off. One check in
   `AppAiAdmission.hold` covers chat, image, speech, transcription, and
   video. Then `MeteringService.reserve("app_ai_gateway", ...)` for the
   payer of the project, with the key `app-ai:<requestId>`, at least 1
   centi-credit. No credits or the member credit limit answers 402
   `insufficient_credits`. The hold also stops at the monthly app AI
   budget of the project: `appAiMonthlyCapCredits`, or
   `APP_AI_DEFAULT_MONTHLY_CAP_CREDITS` (100 credits) when the owner set
   no value. Above it, the answer is 402 `insufficient_credits`.
   `GENERATION_BILLING_MODE=off` skips the reserve and the settle.
7. **Forward.** The upstream body is the parsed object. `model` is set,
   `max_tokens` is clamped to `APP_AI_MAX_OUTPUT_TOKENS`, and a stream gets
   `stream_options.include_usage: true`. Without it, a stream carries no
   usage. Only our `authorization` and `content-type` go upstream, never an
   inbound header. The timeout is 300 s.
8. **Upstream error.** The reserve is refunded. 400, 404, 413, and 422 keep
   their status as `invalid_request`, with the upstream message (at most 500
   characters). 429 is `rate_limited`. 401, 402, and 403 (our account) are
   503 `gateway_unavailable`. A 5xx or a network error is 502
   `upstream_error`. Both go to Sentry.
9. **Answer.** A JSON answer is buffered, and its `usage` is parsed. A
   stream relays each chunk at once and parses `usage` from the SSE frames.
   The last usage wins. When the client disconnects, the API stops the
   writes. It still reads the upstream to its end, so the call is billed.
   The controller closes a socket that is still open after 300 s, so a
   client that stops reading cannot keep the hold open.
10. **Settle.** The answer usage gives the bill (`appAiUsageFromJson`,
    `createAppAiSseUsageParser` in `domain/app-ai-request.ts`):
    - **Gateway cost first.** The cost is the highest of `usage.cost`,
      `usage.market_cost`, `usage.cost_details.upstream_inference_cost`, and
      the choice-level `provider_metadata.gateway.cost` and `marketCost`.
      `market_cost` is the list rate, also on a provider key (BYOK). A cost
      above 0 settles `direct` with that USD cost, rounded up to whole micros,
      at the credit anchor of the hold. It holds the tier, the reasoning,
      the cache write, and the provider rate.
    - **Token fallback.** No cost above 0 sends one alert ("App AI answer had
      no gateway cost") and settles the tokens with `quoteTokenUsage`.
      `appAiMeteredUsage` bills `cached_tokens` at the cache read rate and the
      rest of `prompt_tokens` at the cache write rate when the model has one.
      Output is `completion_tokens` plus `reasoning_tokens`. The tier of
      `prompt_tokens` (one call) applies to every token. This bill can be above the cost.
      It is never below the catalog rate.
    - Zero tokens and no cost: refund. A 2xx answer without usage settles the
      reserved credits and goes to Sentry. A settle error is logged and
      reported. The stranded-hold sweep refunds the hold after 40 min, so
      that call is free.
11. **Log.** One `app-ai.request` line: request id, project id, model,
    status, token counts, credits, and latency. Never a body, a key, or a
    header value.

Each error body has the OpenAI shape `{ error: { message, type, code } }`,
with `code` from `appAiErrorCodes`. The message is short English for the
developer of the app.

Accepted ceilings (`LIMIT:` marks in the service and in
`domain/app-ai-request.ts`): each call takes the payer
lock twice (reserve and settle). The reserve stacking floor and the rate
limit bound the overdraft of concurrent calls. An image data URL counts
twice: its bytes count, and its image part adds 5,000 tokens. A lost settle (a DB
error, or an API restart during the call) becomes a free call. A client
that stops reading can make the upstream timeout end the drain, and the call
then costs its full hold. The token fallback bills the catalog base rate
of a `varies_by_provider` model. Some providers cost more: `zai/glm-5.3` up
to 1.24 times input, 1.32 times output, and 2.2 times cache read;
`deepseek/deepseek-v4.1-flash-1017` only on a cache read, up to 4.3 times.
The gateway cost bills them exactly, so only an answer without a cost can
bill below the cost. Upgrade: pin providers with
`providerOptions.gateway.only`, or read the cost with `GET /v1/generation`.

### Shared admission

`AppAiAdmission` (`application/services/app-ai-admission.ts`) holds the
generic steps of every gateway call. The chat service and the media
services call it in the same order:

1. **Key and project.** The key check (step 1 of the chat flow) and the
   project check (step 2).
2. **Rate window.** A Redis fixed window of 60 s in one of three buckets
   (`APP_AI_RATE_WINDOWS`). `app-ai`: 60 calls for each project, for chat
   and for each media generation call (image, speech, transcription, video
   create). `app-ai-poll`: 120 calls for each project, for the video status
   and content routes. `app-ai-video-content`: 6 content reads for each
   video job (key: the hold event id). A Redis error answers 503
   `gateway_unavailable`: all buckets fail closed.
   The video reads also take one open slot (`APP_AI_VIDEO_READ_SLOTS`,
   `takeVideoReadSlot`): at most 4 reads in progress for each project,
   because a read of a job with inline bytes holds the full video in memory.
   Above the limit the read answers 429 with `retry-after: 10`. The slot frees
   in a `finally` when the read ends, or when its 300 s window ends.
3. **Upstream key.** No `AI_GATEWAY_API_KEY` answers 503
   `gateway_unavailable`.
4. **Hold.** `MeteringService.reserve("app_ai_gateway", ...)` with the key
   `app-ai:<requestId>`. 402 `insufficient_credits` as in chat.
   `GENERATION_BILLING_MODE=off` keeps the hold null.

It also holds the answer helpers `sendFailure` and `writeWhole`, the Sentry
`alert`, and `upstreamFailure`, which maps an upstream status to the app
failure. The chat service keeps its body parse, its token quote, its
forward, its stream relay, and its token settle. So the chat steps and
their order do not change.

### Media routes

All routes are below `/api/v2/ai/v1`, the value of `WANDIT_AI_GATEWAY_URL`.
Each one takes `Authorization: Bearer <WANDIT_AI_API_KEY>`. Each one is
`@Public()` and `@SkipResponseEnvelope()`, in `AppAiGatewayController`, and
answers errors in the OpenAI body of the chat route. The JSON routes keep
the default body cap of 1 MiB. The multipart route has the global 15 MiB
file cap. Each body is a zod schema of `app-ai-media.ts`. `z.object` drops
unknown fields, so no extra field changes the price.

| Route | Body | 200 answer |
| --- | --- | --- |
| `POST /images/generations` | JSON `model?`, `prompt` (1 to 4000), `n?` (1 to 4, default 1; 1 on a Google model), `size?` (`1K` or `2K` on a Google model with that price) | `{ created, data: [{ b64_json }] }` |
| `POST /audio/speech` | JSON `model?`, `input` (1 to 10,000), `voice` (`/^[A-Za-z0-9_-]{1,64}$/`), `response_format?` (`mp3`) | MP3 bytes, `audio/mpeg` |
| `POST /audio/transcriptions` | multipart `file` (one audio file; the part content type names the format) and `model?`, in any order | `{ text, language, duration }` |
| `POST /videos` | JSON `model?`, `prompt` (1 to 2000), `seconds`, `resolution?` (default `480p`; see the capability table), `aspect_ratio?` (`16:9`, `9:16`), `audio?` (default false; Seedance only) | `{ id, status: "queued", model, seconds }` |
| `GET /videos/status?id=<job id>` | none | `{ id, status, error? }` |
| `GET /videos/content?id=<job id>` | none | video bytes, the upstream media type (default `video/mp4`) |
| `POST /videos/callback?token=<billing token>` | the Vercel webhook body | 200 |

The two video read routes take the job id in the query string. Fastify
limits a path parameter to 100 characters (`maxParamLength`), and a job
token is longer. A zod schema bounds the `id` length.

Model lists (the first id of each list is the default). `enable_ai` answers
them in `mediaModels`, and the AI panel status shows them:

- Image (`APP_AI_IMAGE_MODELS`): `google/gemini-nano-banana-2.1`,
  `google/gemini-3.1-flash-image`, `google/gemini-2.5-flash-image`,
  `bytedance/seedream-5.5`, `meta/muse-image-1.0`. The three Google ids are
  catalog type `language`: they bill a price for each image plus their
  tokens (Google image flow, below). Seedream and Muse bill a flat price for
  each image. `openai/gpt-image-*` stays out: it bills only tokens.
- Speech (`APP_AI_SPEECH_MODELS`): `elevenlabs/eleven-flash-v2.5`,
  `elevenlabs/eleven-v4-turbo`, `elevenlabs/eleven-v4`,
  `elevenlabs/eleven-multilingual-v2`. Priced for each input character.
- Transcription (`APP_AI_TRANSCRIPTION_MODELS`): `elevenlabs/scribe-v2`,
  `openai/gpt-transcribe`. Priced for each audio second.
- Video (`APP_AI_VIDEO_MODELS`): `heygen/heygen-video-1`,
  `bytedance/seedance-2.5-flash`, `bytedance/seedance-2.5`,
  `minimax/minimax-h3-max`. Priced for each output second by resolution.
  `APP_AI_VIDEO_CAPABILITIES` holds the allowed lengths, resolutions, and
  audio rule of each model (table below). The request schema refuses
  another value. Every model takes `16:9` and `9:16`. The default resolution
  is `480p` for every model: each model has it, and it is the cheapest tier.
- Voices (`APP_AI_SPEECH_VOICES`): four ElevenLabs voice ids with a name,
  in the `speechVoices` field of `enable_ai`. The app can send any voice
  id that matches the pattern.

Video capabilities and rates for one second (catalog of 2026-11-19, USD).
The Seedance rates come from the token rule below:

| Model | Seconds | Resolutions and rate | Audio |
| --- | --- | --- | --- |
| `heygen/heygen-video-1` | 5 to 14 | `480p` 0.01, `768p` 0.018, `1080p` 0.05, `2k` 0.05 | `fixed` (no flag) |
| `bytedance/seedance-2.5-flash` | 4 to 15 | `480p` 0.069271, `720p` 0.155736 | `optional` |
| `bytedance/seedance-2.5` | 4 to 15 | `480p` 0.105885, `720p` 0.238054, `1080p` 0.585679 | `optional` |
| `minimax/minimax-h3-max` | 5 to 15 | `480p` 0.05, `768p` 0.08 | `fixed` (no flag) |

- Seconds stop at 15 for every model. This bounds the hold and keeps a job
  inside the 40 minute hold sweep. HeyGen stops at 14: its catalog rows for
  clips "over 15 s" have no documented edge at exactly 15 s.
- `fixed` means that the model decides the sound. `audio: true` answers
  400. Audio does not change the price of any model.
- The largest job is `bytedance/seedance-2.5` at `1080p` for 15 s:
  8,785,185 USD micros, about 8.79 USD, or 25,101 centi-credits at
  0.035 USD for one credit.

### Media flow

Image, speech, and transcription run these steps in one request:

1. **Key and project.** Shared admission step 1.
2. **Body.** The zod schema of the route. A bad body answers 400
   `invalid_request` with the issue paths. A model outside the list of the
   kind answers 400 `model_not_allowed` with the model list. Transcription
   parses its multipart fields with the file, in step 4.
3. **Rate.** Shared admission, bucket `app-ai`.
4. **File (transcription only).** The server reads the `file` part only
   now, so it buffers no file before the key, project, and rate checks
   pass. `request.parts()` reads the whole form, so the `model` field can
   come before or after `file`. The form takes one file and at most 20
   text fields of 16 KiB. `readAudioDurationSeconds`
   (`generation/application/services/audio-duration.ts`) reads the length
   of WAV (`audio/wav`, `audio/x-wav`), M4A or MP4 with AAC (also the
   fragmented MP4 of Safari MediaRecorder), and WebM or Ogg with Opus. MP3
   and raw AAC (ADTS) answer 400. It picks the reader from the
   content type of the `file` part, not from the file name. The reader
   stops after 250,000 element reads for the full file
   (`MAX_AUDIO_ELEMENTS`: boxes, EBML elements, chunks, pages, packets, and
   sample entries), so a file of tiny elements cannot block the event loop.
   A file above the limit has no length. An unknown length answers 400
   `invalid_request` with the list of formats. A length above
   `TRANSCRIPTION_MAX_DURATION_SECONDS` (5 minutes) answers 400. A file
   above 15 MiB answers 413.
5. **Quote.** One `ModelPricingService` method for each kind (DB row
   first, then the seed): `quoteImageEstimate`, `quoteSpeechEstimate`,
   `quoteTranscriptionEstimate`, `quoteVideoEstimate`. Each one returns a
   `MeasuredCostEstimate` or null. A null quote for an allowed model sends
   a Sentry alert and answers 503 `gateway_unavailable` before any hold.
6. **Upstream key and hold.** Shared admission steps 3 and 4.
7. **Call.** The AI SDK with a provider from `createGateway({ apiKey:
   AI_GATEWAY_API_KEY, fetch: LLM_PROXY_FETCH })`, with no retry
   (`maxRetries: 0`, or `doGenerate`). Image: two flows, picked by the
   catalog type of the price row (see Image flows). Speech: the
   gateway speech model with the text, the voice, and the MP3 format.
   Transcription: `transcriptionModel(id).doGenerate` with the media type
   of `normalizeAudioMediaType`. The timeout is 300 s. A client abort does
   not stop the upstream call, so the call is billed. An upstream warning
   of an image or speech call goes to Sentry, because a size or a voice
   that the upstream ignores can make the charge wrong. The charge does not
   change.
8. **Upstream error.** The hold is refunded. The status rules of
   `upstreamFailure` apply: 400, 404, 413, and 422 give `invalid_request`
   with the upstream message (at most 500 characters). 429 gives
   `rate_limited`. 401, 402, and 403 give 503 `gateway_unavailable` and an
   alert. `GatewayModelNotFoundError` also gives 503 and an alert: the model
   id comes from the Wandit allow list, so an operator must act. All others
   give 502 `upstream_error`. The app never sees text about the Wandit
   upstream account.
9. **Settle.** `MeteringService.settle(eventId, { pricing: "direct", ... })`
   with `finalCredits = usdMicrosToCentiCredits(costUsdMicros, <anchor of
   the quote>)`, the provider `vercel-ai-gateway`, and a measured
   `pricingSnapshot` (mode, unit, units, unit rate, cost, USD micros for
   one credit, model id). The cost is the units times the unit rate, or
   the full cost of a Google image. An empty answer refunds the hold and
   answers 502. A refusal after paid work settles and answers 400: a
   Google answer with no image, or a transcription above 5 minutes. Each path
   after the reserve ends in exactly one settle or one refund
   (`try`/`finally`, as in chat). A settle or refund error sends an alert
   and never reaches the client.

Billing by kind (`domain/model-pricing.ts`):

| Kind | Rate | Hold | Charge |
| --- | --- | --- | --- |
| Image (Seedream, Muse) | Flat price for each image. No `size`. | Images asked for | Images delivered |
| Image (Google) | Price for each image of the size, plus the token rates | One image plus the token quote of the prompt bytes and 8,192 output tokens | The gateway cost, else images x image price + token cost (with an alert) |
| Speech | `pricing.speech_input_character_cost` (USD for one character) | `input.length` (UTF-16 units, never below the provider count) | Same as the hold |
| Transcription | Price for each audio second | Container length | Provider `durationInSeconds` when it is a finite number above 0, else the container length. A provider length above 5 minutes bills that real length and answers 400 with no text |
| Video | `videoUnitUsdMicrosPerSecond`: a `video_duration_pricing` row, or the Seedance 2.5 token rule | `seconds` | Same as the hold, at completion |

The speech and video rates are only in `ModelPrice.raw`. zod parses them
with named fields. A missing rate, no matching row, or more than one
matching row gives null, so an unclear price never bills.

Video rate rules (`metering/domain/model-pricing.ts`):

- A `video_duration_pricing` row matches on the resolution, on the mode
  `text_to_video` or no mode, and on audio when the row has an audio key.
  The MiniMax row with no resolution is the provider default tier. Wandit
  always sends a tier, so that row never matches.
- A row with `duration_over_seconds` below the request length gives null.
  No document says if that rate bills every second or only the seconds
  above the edge.
- Seedance 2.5 (`video_token_pricing`): one second costs
  `ceil(framePixels x 24 fps x rate for 1M tokens x 1.03 / 1024 / 1,000,000)`
  USD micros. `framePixels` is 854x480, 1280x720, or 1920x1080. The rate is
  `no_video_input`. The 3 % margin covers the token count: the one
  documented real count is 1.58 % above the estimate. A model outside the
  Seedance 2.5 frame table gives null.

Image size rule: a `size` must match one priced size of the model
(`imageGenerateSizes`), case-insensitive. Another size answers 400
`invalid_request` with the list of sizes. No `size` bills the default
price.

- Seedream and Muse: their rows have no named size, so a `size` answers
  400.
- Google: only `1K` and `2K`, and only when that row is not below the
  default row. A dropped `imageSize` makes the default size, so a size must
  never cost less than the default. Thus `512` and `4K` answer 400 before
  any hold. `google/gemini-2.5-flash-image` has only a default row and
  takes no size.

### Image flows

`createImages` reads the price row first. The catalog type picks the
flow. The hourly price refresh can change the type; the rate checks of the
Google flow then fail closed.

1. **Image models (type `image`: Seedream, Muse).** `generateImage` with
   `n` and no size. A `size` answers 400. The hold pays `n` images. An
   extra image is not sent, because the hold pays only `n`.
2. **Google models (type `language`).** `n` must be 1, else 400 before any
   hold: Google takes no image count. `generateText` with the gateway
   language model, `maxOutputTokens` 8,192, and `providerOptions.google`:
   `responseModalities: ["TEXT", "IMAGE"]` (the value of the Vercel docs),
   plus `imageConfig.imageSize` only when a size is sent. The images come
   from `result.files`.
   - Hold: the image price of the size, plus `quoteTokenUsage` of the prompt
     bytes as input tokens and 8,192 output tokens.
   - Charge: the highest of `providerMetadata.gateway.cost` and
     `marketCost` when it is above 0. Else one alert ("App AI image answer
     had no gateway cost"), and the image price x the images of the answer
     plus the token cost of the usage. Without token counts, the token part
     of the hold bills.
   - An answer with no image settles that charge and answers 400 with the
     finish reason. Google bills the tokens, so it is not a free refund.
     An answer with no image and a charge of 0 is empty: refund and 502.
   - Each image of the answer goes to the app, because Google bills each one.
     A file with no bytes is not an image.

### Video job

A video takes minutes. An Edge Function must answer in 150 s. So the job
has no table and no background task. The signed token carries the state.

1. **Create.** `POST /videos` runs shared admission (bucket `app-ai`), the
   exact quote (`seconds` times the rate of the resolution and audio), and
   the hold. Then `experimental_startVideo` of the package `ai` starts the
   job with prompt, `n` 1, the aspect ratio, the duration, and the tier
   fields of `appAiVideoUpstreamFields` (`domain/app-ai-video-job.ts`).
   A Seedance prompt with `--` answers 400: BytePlus also reads
   `--rs`, `--dur`, and `--rt` in the prompt, and the hold bills only
   the body fields.
   Each provider reads the tier from another field, and a wrong field runs
   the provider default tier at another price:
   - Seedance: top-level `resolution` as `WIDTHxHEIGHT` (`864x480`, the key
     of the `@ai-sdk/bytedance` tier map, for 480p; `1280x720`;
     `1920x1080`) and `providerOptions.gateway.only: ["bytedance"]`. The
     price is the bytedance token rate, and the pin keeps the job off the
     `tencent` endpoint. The docs prove `only` for text models only; the
     gateway can ignore it. Both orientations send the landscape size, and
     `aspectRatio` sets the orientation.
   - HeyGen: `providerOptions.heygen.resolution` (`480p` to `2k`), no
     top-level size. HeyGen throws on a top-level size outside its frame
     sizes.
   - MiniMax: `providerOptions.minimax.resolution` (`480P` or `768P`). An
     unknown value runs at 768P, which costs more than 480P.
   - `generateAudio` goes only to a model with `audio: "optional"`
     (Seedance), explicit, because the provider default is on.
   An upstream warning goes to Sentry. A start error refunds the
   hold and answers the mapped failure. A start success answers the job
   token as `id`. The hold stays reserved while the job runs.
2. **Job token.** The format and the key of the LLM proxy run token
   (`llm-proxy-token.service.ts`): `base64url(json).base64url(hmac-sha256)`
   with `LLM_PROXY_SIGNING_KEY`. The first key signs, all keys verify,
   with `timingSafeEqual` on the base64url text of the signature. A byte
   compare after a lenient decode would let many strings pass as one job id.
   The claims (`appAiVideoJobClaimsSchema`) have
   the literal `kind: "app_ai_video_job"`, so a run token or a billing
   token never passes as a job token. They hold the project id, the event
   id (null when billing is off), the model, the seconds, the resolution,
   the audio flag, the USD cost of the hold, the price terms of the
   snapshot, the opaque upstream operation (JSON, at most
   2,048 characters), and `exp` (24 hours).
3. **Status.** `GET /videos/status?id=` checks the key, the project, the
   bucket `app-ai-poll`, and the token, then takes one read slot. A token of project A never works
   with the key of project B: the route compares `claims.projectId` with
   the project of the key. A bad, expired, or foreign job id answers 404. Then `experimental_getVideoStatus` reads the
   operation:
   - `pending` answers `in_progress`.
   - `error` or `cancelled` refunds the hold (reason
     `app_ai_video_failed`) and answers `failed` with a fixed message. The
     upstream error text goes only to the log line `app-ai.video-failed`,
     because it can name the Wandit upstream account.
   - `completed` with no usable entry (no video, an empty video, or a URL
     that is not https) also refunds and answers `failed`. Thus no bad
     entry is billed.
   - `completed` first settles the hold with the token values, then
     answers `completed`. A repeated settle with the same values is a
     no-op. When the settle throws `MeteringStateConflictError` with the
     status `refunded`, the stale sweep refunded the hold after 40 min.
     The answer is then `expired`, and the app gets no video. Another
     settle error alerts and answers 503.
4. **Content.** `GET /videos/content?id=` runs the same checks, the bucket
   `app-ai-video-content` (6 reads of one job in 60 s), and the same
   settle-first rule. 409 when the job is not completed or failed,
   410 when it expired. A base64 entry is decoded. A URL entry is fetched with the
   injected fetch over https only, with no redirect, because the URL comes
   from the upstream JSON, and piped to the app. The app never gets the upstream
   URL. When the download stops after the status line, the socket closes
   without the end of the body. Thus the app sees a failed read, not a cut
   video.
5. **Webhook.** When the public base URL of the API is https (the base of
   `WANDIT_AI_GATEWAY_URL`), the start passes
   `webhookUrl = <base>/videos/callback?token=<billing token>`. The billing
   token has the same signed claims without the operation, and the literal
   `kind: "app_ai_video_billing"`. So the webhook can settle the hold, but
   it cannot read the video. `POST /videos/callback` verifies the token
   (401 on a bad token) and parses the body with zod (`{ type }`; other
   fields drop, so a change of the `data` form never blocks a settle). On `video.generation.completed`, it settles the
   hold with the token values. It does nothing for a failed or cancelled
   event: the status route and the stale sweep refund those. It answers
   200 at once. When the settle fails, it answers 503, so that the gateway
   sends the event again (the settle is idempotent). Reason: an app that
   never polls must still pay for a finished video.

The callback token and the job id are in the query string. `main.ts`
gives these three routes a request log serializer that keeps only the
method and the path, so no token goes to the request log. The Nest Sentry
setup (`packages/observability/src/nestjs.ts`) removes the query string
of every URL from error events, transactions, spans, and breadcrumbs, on
all routes. An unknown error of a video route answers 503
`gateway_unavailable` in `AppAiVideoService`. Thus it never reaches the
Nest exception filter, which logs the URL.

### Media ceilings and scope

Accepted ceilings (`LIMIT:` marks in the media services):

- A lost webhook plus no poll for 40 minutes makes the video free: the
  stale sweep refunds the hold. Upgrade: a Trigger.dev task that follows
  the job.
- A job that the webhook settled stays paid when its entry is not usable:
  the refund fails on a settled event. Upgrade: refund a settled event, or
  check the entry in the webhook.
- Each media call takes the payer lock twice (reserve and settle), as
  chat does.
- A lost settle (a DB error, or an API restart during the call) becomes a
  free call, as in chat.
- The transcription charge trusts the container length when the provider
  sends no length. A false container length then bills, and it can be
  below the real length. Upgrade: read the length from the audio frames.
- The image answer is fully in memory: at most 4 base64 images, or on a
  Google model usually one image of 2K or less. Upgrade: write each image
  to the reply when it is encoded.
- A Google image hold pays one image, and the settle bills each image of
  the answer. A prompt that asks for more images can take the payer below
  0. Upgrade: hold more images, or send only the images that the hold pays.
- The Seedance 2.5 rate is exact only for 16:9 and 9:16: it is the public
  token estimate plus 3 %. Upgrade: settle from the real
  `completion_tokens`.
- Each status or content read of a job with inline bytes (base64 or
  binary) holds the full video in memory. The 4 read slots of each project
  bound it. Upgrade: store the video one time, or keep the completed state
  in a job table.
- A read slot that a killed API never released frees only when its 300 s
  window ends. A read that outlives its window releases into the next
  window, so the cap is soft there. Upgrade: one key for each read.
- The rate window counts transcription starts, not uploads in progress. One
  key can hold 60 uploads of 15 MiB each minute, each for at most 300 s,
  before a hold (about 4.4 GiB). Upgrade: a cap on uploads in progress for
  each project, or a Fastify `requestTimeout`.

Out of scope: image edits with input images, image to video, music and
sound effects, realtime and websocket voice, image models priced only by
tokens (`openai/gpt-image-*`), token-priced transcription models, video
lengths above 15 s, and media storage on Wandit. The Edge Function of
the app stores the bytes in the Supabase Storage of the app.

### Tool and panel

- `enable_ai` (`application/host-tools/backend/enable-ai.host-tool.ts`)
  needs `user-approval`: the user agrees that the app spends credits. It
  mints the key when it is absent, pushes both secrets, and answers
  `enabled` with `defaultModel`, `models`, `mediaModels` (the models of
  each media kind), and `speechVoices`. It never answers the key. Its
  description teaches the agent the Edge Function rules and the media
  routes, so old projects learn them too. New projects also get the
  `## AI features` section of the template `CLAUDE.md`. Its short
  subsection `### Media features` tells the agent to load the template
  skill `ai-media` (`.claude/skills/ai-media/SKILL.md` of each template).
  The skill holds one Edge Function example for each media kind. The image
  and video examples store the file in the private bucket `ai-media` of the
  app and answer a signed URL. The web speech example answers the MP3
  bytes. The mobile speech example stores the MP3 in `ai-media` and answers
  a signed URL. The transcription examples answer the text.
- `AppAiKeys` and `AppAiKeysService` (`application/services/app-ai-keys.service.ts`)
  hold the mint, rotate, push, and turn-off code. The tool and the panel
  routes both use them.
- The panel routes live under `/api/v2/projects/:projectId/ai`, behind
  `V2BuilderEnabledGuard` and the project role `editor`, like the secrets
  routes. A foreign, V1, or deleted project answers 404.
  - `GET /` answers `AppAiStatus`: `enabled`, `keyUpdatedAt`, and the
    `monthCredits` (centi-credits) and `monthRequests` of the billed
    `app_ai_gateway` events since the UTC month start.
  - `PUT /key` turns the gateway on and keeps a live key. `POST /key/rotate`
    makes a new key. Both push and answer the status. No active backend
    answers 409 `BACKEND_NOT_READY` or `BACKEND_PAUSED`, like the Cloud tab.
  - `DELETE /key` deletes the row and answers 204, also when no row exists.
  - The three writes share one limit: 10 per user per 10 minutes.

Env: `AI_GATEWAY_API_KEY` (the upstream key, API only),
`V2_LLM_PROXY_PUBLIC_URL` (the host of `WANDIT_AI_GATEWAY_URL`; unset →
`BETTER_AUTH_URL`), `REDIS_URL`, `GENERATION_BILLING_MODE`,
`APP_SECRETS_ENCRYPTION_KEY`, `SUPABASE_PLATFORM_TOKEN` (the push), and
`LLM_PROXY_SIGNING_KEY` (signs the video job and billing tokens; without
it each video route answers 503).

The `enable_ai` description has 4,076 characters. It holds the image and
video rules of each model, because old projects have no `ai-media` skill.
Claude Code 2.1.281
cuts each MCP tool description at 2,048 characters, so
`claude-code.harness.ts` sets `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` to
4096. Keep the description below 4,096 characters.

### Deploy

`ModelPricingService.get` reads the `model_prices` row before the seed. The
old refresh code wrote a null transcription rate for `elevenlabs/scribe-v2`
(0.000061112 USD has more than 6 decimals). Until a new refresh, the
default transcription model answers 503 `gateway_unavailable` with the alert
"App AI model has no price". The chat tiers and the video rates read
`raw` of the row, and `gatewayModelToPersistedPrice` did not change for
the new model lists. So the lists add no step. Do these steps in this
sequence:

1. Deploy the Trigger worker first, or with the API.
2. Run the task `model-price-refresh` one time.
3. Deploy the API. If the API started before step 2, restart it, or wait 1
   hour for its price cache to end.

## Preview

`GET /api/v2/projects/:projectId/preview-token` mints the signed token
that opens the app preview on the preview domain `wanditpreview.app`
(D5, WANDIT-170). The route sits behind `V2BuilderEnabledGuard` and
`RedisRateLimitGuard` (30 requests per user per minute, key
`preview-token`). The project scope and `v2_app` engine checks are the
same as the versions routes: a missing, out-of-scope, or V1 project
answers 404. Minting is a read, so the route carries no
workspace-permission decorator.

The token is `base64url(JSON payload).base64url(HMAC-SHA256)`, minted by
`signPreviewToken` in `@wandit/contracts` with
`PREVIEW_TOKEN_SIGNING_KEY` and valid for 15 minutes
(`PREVIEW_TOKEN_TTL_SECONDS`). Claims: `pid` (project id), `rid`
(`sandbox_sessions.id`), `uid` (user id), `up` (the sandbox origin, for
example `https://x-5173.vercel.run`), `exp`, `jti`. The answer carries
`token`, `previewUrl`, `tabUrl`, and `expiresAt`.

The preview URL is
`https://f-<frameId>--p-<projectId>.<PREVIEW_DOMAIN>/?wt=<token>`.
`frameId` is `previewFrameIdFor`: 104 bits of an HMAC over `pid`, `rid`,
and `uid` with the signing key, in 21 base32 characters. So one run and
one user keep one frame host, and a renewal keeps the app storage. The
Worker in `apps/preview-proxy` parses that host, verifies the `wt` token,
checks the frame id, and stores the claims in the `PreviewFrame` Durable
Object of the frame id. Later requests need no cookie: iOS WebKit drops
every cross-site cookie in an iframe, also a `Partitioned` one in WebKit
26.5.
`tabUrl` is `https://r-<rid12>--p-<projectId>.<PREVIEW_DOMAIN>/?wt=<token>`,
the run host, where `rid12` is the first 12 hex characters of the run id.
That host keeps the `__Host-wandit_preview` cookie exchange. "Open in a
new tab" opens it: the frame host label is a bearer secret, so no address
bar may show it. `?client=phone` answers the run host in `previewUrl` too.

A `creating` or `stopped` sandbox row, or a running row without
`previewHost`, answers 409 `SANDBOX_NOT_RUNNING`. Each mint also calls
`sandbox_sessions.touchActivity`, so an open preview keeps the idle
sweep away. It also calls `SandboxProvider.keepAliveIfRunning`, because
the vendor timeout is absolute. A vendor failure there only logs
`preview.keep-alive.failed`; the token still answers.

`POST /api/v2/projects/:projectId/sandbox/wake` (`SandboxController`)
boots a sleeping sandbox without a turn, so the asleep note needs no paid
message. It needs `project:update` and has a `RedisRateLimitGuard` bucket
of 6 wakes per user per 10 minutes (key `sandbox-wake`). The scope checks
are the same as the versions routes. It answers 202 at once:
`running` (no boot), `starting` (a background boot started), or `busy`
(a turn, a restore, or a wake holds the project lock and boots the
sandbox). The boot holds the turn lock with a `wake:` holder, so a turn
submit during the boot answers 409 `BUILDER_TURN_ACTIVE`. The lock TTL is
2 minutes, and the boot refreshes it every 40 s for at most 10 minutes.
An API restart during the boot blocks the project for at most 2 minutes.
A boot step that hangs blocks it for at most 12 minutes. The boot goes through
`startSandboxWithoutTurn`, like a restore and a publish: the egress
inputs of a turn, no proxy token, and the backend `.env` after a boot.
A failed boot logs `sandbox.wake-failed` and goes to Sentry. The route
does not report it, so the web shows a failure after a 3-minute wait.

`?client=phone` (WANDIT-193) mints the same token for the phone link of
Expo Go. It takes an optional `expoUsername` (`expoUsernameSchema`:
letters, digits, `.`, `_`, `-`, at most 64), which becomes the
`expoUsername` claim. Each phone mint logs `preview.phone-token.minted`
with `projectId` and `userId`. The web app then POSTs the token as a
plain-text body to `https://<run host>/__wandit/phone-link`. The Worker
writes `phone:<id>` to `PREVIEW_KV` for 60 minutes and answers
`{expoUrl: "exps://m-<id>--p-<projectId>.<PREVIEW_DOMAIN>", expiresAt}`.

Env: `PREVIEW_DOMAIN`, `PREVIEW_TOKEN_SIGNING_KEY`. The same
`PREVIEW_TOKEN_SIGNING_KEY` is the Worker secret; set it with
`wrangler secret put`. The two values must match, or every token fails
the signature check of the Worker.

## Device preview (WANDIT-196)

`POST /api/v2/projects/:projectId/device-sessions {platform}` starts an
Appetize device that runs the store Expo Go on the project. It sits behind
`V2BuilderEnabledGuard`, `RedisRateLimitGuard` (10 starts per user per
minute), and `@RequireWorkspacePermission("project", "update")`.
`DeviceSessionsService.start` checks, in order:

1. The project is a V2 `mobile-app` project in scope, else 404.
2. `APPETIZE_IOS_PUBLIC_KEY` or `APPETIZE_ANDROID_PUBLIC_KEY` is set, else
   503 `V2_ENV_MISSING`.
3. The payer has minutes left this UTC month (`deviceMinutesPerMonth`:
   free owner 0, paid personal owner 60, paid team 180; a cap, not free
   minutes), else 402 `DEVICE_MINUTES_EXHAUSTED`. `device_sessions` rows
   count their billed minutes, or their elapsed minutes before the bill.
   With billing on, the start holds the full 15 minutes
   (`DEVICE_SESSION_HOLD_CREDITS`, 1,080 cc, key
   `mobile-preview:<sessionId>`) with an execution lease of 92 minutes.
   No credits answers 402. A failed start refunds the hold.
4. The user holds no open session: Redis `SET NX PX` on
   `mobile_preview:user:{userId}` for 17 minutes, else 409
   `DEVICE_SESSION_OPEN`.
5. A phone preview token mints a 60-minute phone link through the Worker,
   and Metro answers `/status` through it, else 409 `SANDBOX_NOT_RUNNING`
   or `METRO_NOT_READY`. A failure here frees the lock.

The answer is the Appetize client config: `publicKey`, `device`,
`osVersion`, `launchUrl` (`exps://<phone host>`), the Expo Go `params`,
and `timeLimitSeconds` (900). `POST .../device-sessions/:id/end` stores
the Appetize `session.token` once and frees the lock; a token that another
row holds answers 409 `APPETIZE_SESSION_TAKEN`.

The `device-minutes` Trigger task runs every 5 minutes on
`meteringMaintenanceQueue` (concurrency 1). It bills each ended or stale
row once from the Appetize session log (`closeTime - startTime`, rounded
up), or from its own clock when the log is missing. Each minute costs
`DEVICE_MINUTE_CENTI_CREDITS` (72 cc, 0.72 credit): the Appetize rate of
$0.06 plus 20 percent. The task settles the session hold at the measured
minutes, with one `appetize` evidence row (the Appetize session token as
the provider id). A hold with 0 minutes is refunded. A hold that the
stale sweep already refunded gets the evidence and no charge. A row with
no hold (billing off at start) still writes one zero-credit `mobile_preview`
event through `MeteringService.recordFreeUsage`. `pnpm appetize:upload-expo-go` uploads the Expo Go builds. See
`docs/v2/spikes/P5-02-appetize.md`.

Env: `APPETIZE_API_TOKEN` (server and Trigger.dev),
`APPETIZE_IOS_PUBLIC_KEY`, `APPETIZE_ANDROID_PUBLIC_KEY`.
