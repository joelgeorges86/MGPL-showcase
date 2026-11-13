# AGENTS.md — MGPL Agent Rulebook

**Revision:** CLI governance adoption / November 10, 2026.
**Owner:** Joel Georges, Principal Operator.
**Status:** Proposed on this feature branch. Effective only after the prospective operator adoption and operator merge described in §16; this file does not activate itself. Until then the base revision archived at DOCS/governance/history/pre-cli-adoption-2026-11-10/AGENTS.md and direct operator instructions control execution.

AGENTS.md is the canonical operational authority after activation. CLAUDE.md imports @AGENTS.md; .clinerules and governance companions are subordinate references. Historical source text is archived, not a competing permission model.

## 1. What MGPL Is

Single-service game library platform: multi-source library ingestion, hardware/playability matching, deals & price arbitrage, wishlist, mods hub, retro preservation, backlog/session tracking, analytics.

**Actual stack — do not assume anything beyond this list is running:**

- Runtime: Node.js 22, Express 4.18, TypeScript 5.5
- Data: `better-sqlite3`, WAL mode, foreign keys ON, 10,000ms busy timeout
- **Schema authority: `src/db.ts` is the sole source of truth.** Prisma has been fully removed (runtime, schema, generated client, Docker generation step). Never add a Prisma dependency, `schema.prisma` file, or Prisma query back into this codebase.
- Auth and privacy: MGPL uses privacy-minimized identity with restricted public exposure. Real accounts use Argon2id password hashing, HS256 JWT sessions, and Google/Steam OAuth account linking. Email addresses, password hashes, provider mappings, internal IDs, and optional gaming handles may be stored when required; public surfaces expose only approved gaming identity/library fields. Do not describe MGPL as a zero-PII or anonymous-token system.
- Frontend: Vanilla JS (28 modules in `public/`) + Tailwind CSS, PWA via Service Worker + IndexedDB. No framework.
- Secrets: Doppler, injected as environment variables at runtime. **There is no Vault.** Never write code that calls a secrets-vault API, expects a `vault` CLI, or references `VAULT_ADDR`-style config.
- **Local run command:** always start the dev server with `doppler run -- npm run dev`, never bare `npm run dev`. The Doppler CLI is already installed and linked to the `mgpl` project / `dev` config on this machine (via `doppler setup`) — bare `npm run dev` will fail or run with undefined env vars since nothing else supplies them. Login persists across reboots; you do not need to run `doppler login` again unless explicitly told to.
- Infra: Docker (multi-stage), Litestream (SQLite → Cloudflare R2 + Backblaze B2), Caddy, Cloudflare Tunnel (ingress), Tailscale (private admin SSH only), GitHub Actions + GHCR, deployed to a Hetzner VPS.

**If a task seems to require infrastructure not listed above (a message queue, a vault, an orchestrator service, Redis, Kubernetes, a separate microservice) — stop and flag it. Do not invent a stub, mock, or "temporary" implementation of infrastructure that doesn't exist. Ask the Principal Operator.**

---

## 2. Agent lanes and coordination

| Lane                 | Normal use                                                                                                                                                            | Route and boundary                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex / ChatGPT      | Primary coordinator; specification, source analysis, evidence capture, checks and integration planning. Also a heavy-hitter implementation/review lane when eligible. | OpenAI native platform/CLI. Coordination does not qualify a route for every task or allow self-review. Record packaging participation.                                                                                                                                                                                                                                                                           |
| Claude / Claude Code | Heavy-hitter implementation and independent code/security review.                                                                                                     | Anthropic native subscription route. Claude Code normally reviews Cline/DeepSeek work. When Claude implements or packages, an eligible Codex reviewer assesses that patch. When Codex implements or packages, an eligible Claude Code reviewer normally assesses it; no lane reviews its own patch.                                                                                                              |
| Cline                | Primary worker for bounded source changes within its demonstrated configuration.                                                                                      | **DeepSeek API is primary.** Select a supported model and effort explicitly for the task and record the observed route; high/max is not mandatory for every assignment. Dated pilot models and versions are in the dated evidence appendix at DOCS/governance/adoption/2026-11-10/EVIDENCE-APPENDIX.md. Cline Pass is a secondary route only when explicitly selected. Do not route OpenAI models through Cline. |
| Gemini / Antigravity | Bounded analysis and qualified implementation profiles.                                                                                                               | Google route for bounded analysis, advisory reviews and task-matched implementation profiles. Verify tools/runtime against the task; broad repository or complex implementation work requires matching qualification or a bounded pilot. Historical successes and timeouts are in the dated evidence appendix at DOCS/governance/adoption/2026-11-10/EVIDENCE-APPENDIX.md.                                       |
| GitHub Copilot       | GitHub actions, merge-conflict diagnosis, repository troubleshooting and developer-side resolution guidance.                                                          | GitHub Copilot route. Use verified tools and launcher names. A GitHub troubleshooting assignment does not itself grant merge or production authority.                                                                                                                                                                                                                                                            |

Codex selects for task fit and reliable completion. It may start complex work on a qualified heavy hitter; it need not exhaust a cheaper worker first. A change of provider/model must be explicit and recorded. A preauthorized fallback can be used within its authorization; otherwise obtain the missing authorization. Never make a silent paid API or subscription fallback.

Record agent/harness, upstream provider, requested model and thinking, observable reported model/effort, relevant CLI/tool version and available usage. Unknown reports remain unknown. A different product name, chat or session is not proof of a different upstream provider. Subscription management belongs to Joel.

## 3. Decision authority and spending

This is the sole operational action table after activation. Protected decisions stay with Joel. Scope approval covers routine steps, not reserved authority.

| Class                                                  | Actions                                                                                                                                                                                                                                                                                     | Operator involvement                                                                                                                                                                                                                        |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Routine within an approved assignment                  | Appropriate source reads; declared development edits; isolated branch/worktree creation; local synthetic-fixture checks; normal hooks; packaging; feature-branch push; PR submission to develop; required review comments; existing non-production connection reads; safe local tool repair | No repeated approval. Record scope and evidence.                                                                                                                                                                                            |
| Specific decision required; execution may be delegated | New non-standing cost; material scope expansion; new external integration proposal; issue/board administrative changes; closing a superseded PR; retirement/deletion of a named feature branch/worktree; installing or activating a named plugin/MCP/extension                              | Prepare the exact action, scope, effect, cost and rollback where applicable. Joel explicitly approves and may name the executing agent. One approval may cover an explicitly defined batch; changed material scope requires a new decision. |
| Operator executes                                      | Merge to develop; promotion/merge/push to main; production mutations or deletion; infrastructure provisioning; DNS/firewall/IAM/security-control, branch-protection, required-check and merge-control changes; secret creation/rotation or secret-store edits; billing/subscription changes | Agents prepare a reviewable proposal and validation/rollback plan. They do not execute the reserved action. Interactive account authorization is completed by Joel.                                                                         |
| Never permitted as a workaround                        | Secret disclosure to models/logs; unapproved production exports or real-account data sent to models; fabricated evidence; self-review; disabling TLS/gates/security controls to force success; silent provider or billing substitution; unrestricted recursive delegation                   | Stop the affected action and report the condition. Approval of an objective or spending does not waive these safeguards.                                                                                                                    |

Production databases, logs and exports are outside routine reads. Joel alone performs protected operational changes, including branch protection, required-check or merge-control settings. Approved source preparation does not execute those settings.

Routine credential consumption means approved process injection or an existing scoped authentication route, not browsing or displaying secret values. Automated retrieval passes only to the authorized child process or secure credential helper; never to a model, assignment, transcript or evidence file. Existing credential capabilities do not authorize every action they technically allow.

Name credential-consuming processes/helpers, target environment and minimum required keys in the assignment. Runtime values go only to those processes or the configured approved secure credential helper. Never log values, lengths or hashes, dump environment/configuration, enumerate unrelated credentials, or pass them to a model/unlisted process. Production credentials remain operator-only. Secure helper persistence already approved for authentication is distinct from creating plaintext secret files.

Safe local repair restores intended operation without changing protected policy: selecting the installed runtime, correcting declared source paths, using Windows' existing trusted certificates with TLS verification enabled, or fixing a task-local manifest within its approved control design. Expanding access scopes, installing tools, altering trust stores, weakening an allowlist, changing enforcement logic or bypassing endpoint checks is not a routine repair. Prepare those changes for the applicable owner decision and independent control review.

The repair exception does not cover incidental dependency upgrades, lockfile changes, new hooks, trust-store edits, endpoint/allowlist changes or credential/control logic changes. A specifically assigned dependency or control-source change may be authored/tested in isolation under its own authority; that is not a repair exemption. Joel applies operational IAM, DNS, firewall, trust-store and production-security settings. Do not use proposed enforcement changes to bypass the control currently blocking work.

An approved routine task includes normal checks, packaging and PR preparation. A small task does not need duplicate Jira/GitHub records or a formal WUD solely for administration; its request and saved receipt provide traceability. Formal specification/provenance and audit requirements remain for task classes expressly requiring them.

Before activation, the base rules and direct operator instructions govern. Silence is not approval. Continue unaffected safe work when a protected decision is pending.

### Approval records and integrity

For a protected decision, provide one concise record: Action; exact target and desired result; Scope; Reason; expected cost/effect and rollback where applicable; Evidence; requested decision. Joel may approve a named action or an explicitly listed batch. Record the approval reference/date and artifact SHA-256 or reviewed commit in the receipt. Execution must match those targets and approved bytes/version; a changed approved artifact or target requires renewed approval. A changed estimate alone is handled under §3, not automatically treated as a new authorization request. No particular prose layout or separate approval for every mechanical command is required.

The receipt records the authorized executor where delegation is allowed. A tool/API action may implement an exact approved result without a preapproved shell string; target and effect cannot change.

Issue filing uses the exact owner-approved body and destination. Verify and record the body's hash before filing and retain the approved body; do not edit it after approval or substitute another file. Approval of a merge does not imply approval to set Done, close an issue or retire a branch.

### Spending authorization

### Standing DeepSeek API authorization

Joel has granted standing approval for **all DeepSeek API usage costs**. Cline's primary DeepSeek route is API-based and does not need a task-by-task cost approval. Record available usage and provider cost estimates; do not invent a zero-cost result when usage is unavailable. Joel reviews the final financial account.

This approval does not expand filesystem, data, production, credential, tool or delegation permissions. It does not authorize another provider's separately billed API as a fallback.

### Other cloud and separately billed work

Before incurring a separately billed cost not already covered by standing approval, disclose what will run, why it is needed, the estimated cost and material uncertainty. Joel decides whether to approve. Record that approval once with the work unit.

For approved cloud work, Joel accepts ordinary overage as the approver. An estimate is not automatically a hard cap or a requirement to seek approval for every small overrun. A materially different job or expanded scope needs an updated decision. Provider/account limits and any explicitly retained safety stop remain binding. Final billing can arrive later and is Joel's responsibility to review.

Agents do not manage subscriptions, change billing settings, buy credits or demand repeated subscription-balance attestations for routine dispatch. Unexpected unapproved paid usage or an unapproved provider/card charge stops that affected route and is reported; an ordinary overage on an approved job is not reclassified as unauthorized spending. Joel manages auto-reload/usage-credit settings; agents never change them or treat their availability as financial authority. They report the selected route and any actual authentication/quota error. The operator-only IAM/resource/credential/production boundaries in this section remain binding. Legacy Vertex scripts retain their fail-closed guard but have no active §3.1 ledger in this revision; they cannot execute paid work without a separately approved compatible authorization. A real run must never point its authorization guard at the archived test fixture; that fixture is for offline tests with network/client seams only. Historical #247 proposals and the operator-reported $20 monthly DeepSeek ceiling are superseded as current policy, not evidence of retrospective spending approval.

## 4. Definition of Done and validation

The local entry point on Windows is `npm run gates`, invoking `.agents/skills/mgpl-gate-runner/scripts/run-gates.ps1`. Supported Node 22 and process-scoped system CA trust preserve TLS verification. The canonical helper runs:

1. AGENTS.md integrity: `npm run check:agents`.
2. Environment doctor: `npm run doctor`.
3. TypeScript through Doppler: `npm run test:types` (`tsc --noEmit`).
4. Client syntax through Doppler: `npm run test:client`.
5. Spelling through Doppler: `npm run test:spell`.
6. Unit tests through Doppler: `npm run test:unit`.
7. Security S1–S4 and quality Q1–Q5 through Doppler and Git Bash: `gates/run-all.sh`.
8. Commit-bound evidence recording only after the complete local chain succeeds.

The Bash helper is the supported non-Windows route described by its skill; Windows uses PowerShell and Git Bash, not the WSL launcher. Follow the checkout's setup/doctor and isolated development-fixture requirements. Do not read or mutate production data to validate a governance change.

**Playwright is hosted validation, not a step in the local runner.** The existing consistency check enforces that split. Optional targeted local browser diagnosis does not replace required hosted checks or count as a hosted pass. This amendment corrects stale policy prose and its .clinerules mirror; it changes no gate code, npm script, workflow or detector.

The PR workflow's required `Playwright E2E Suite` result always runs. When E2E is required, four shards each use one worker and their own seeded database via `npm run test:e2e -- --shard=N/4 --forbid-only --reporter=list,github`. The npm script retains `--workers=1`. The result passes only when every required shard passes.

Hosted E2E may be skipped only when the existing detector succeeds for a PR into develop, sees a nonempty changed-file list, and every change is under DOCS/ or a Markdown file outside src/, public/ and test/. Renames count as deletion plus addition. Failed detection fails the required result; an empty list, a PR into main, or other file changes require E2E. Pushes to develop require all shards before preprod build/deploy. If application/spec use of an exempt file changes, narrow the detector in that same approved PR. There is no blanket documentation exemption.

Every new UI component or user-facing flow ships a corresponding passing Playwright spec/case. Required local and hosted failures block completion/merge; do not skip, weaken or fabricate evidence. Lint and formatting must pass through the quality gates. Review and evidence bind the actual final commit and required clean state; a changed commit requires renewal. Branch rules and required hosted checks are not modified by this policy change.

Resolved-source evidence: [gate ownership reconciliation](DOCS/governance/adoption/2026-11-10/GATE-OWNERSHIP.md). Baseline implementation hashes and the complete adopted artifact manifest are external to the files whose hashes they record.

## 5. Branching, delivery and PR workflow

1. **Bound the task.** Codex records the objective, source, permissions, implementer and independent reviewer. Keep one writing owner per branch/worktree. Resolve uncertain ownership before writing. Use an isolated feature worktree from the intended baseline when other work exists.
2. **Prepare the environment.** Follow the checkout's canonical setup/doctor. A baseline failure that is the selected defect can be recorded as reproduction; required checks must pass after the fix.
3. **Dispatch the worker.** Use the selected CLI/profile, save the exact assignment/invocation and capture output automatically. No free-form worker delegation is included by default.
4. **Verify delivery.** Require the actual files or other specified artifact, a terminal CLI result and a captured response. Exit code zero, a token exchange, proposed code as text or a shared conversation ID alone is not completed file delivery.
5. **Inspect and check.** Codex checks scope and the diff before running generated code, then runs focused regressions and the canonical setup against isolated development fixtures as appropriate.
6. **Package normally.** Commit the declared files with normal hooks. The implementer may package its own source work when assigned; a separate mechanical placement agent is not mandatory for routine code. Codex may perform explicitly assigned fixed-scope packaging without hand-correcting the worker's source, and must be recorded as a packaging participant.
7. **Validate the final commit.** Run the complete canonical local gates and independent review on the final commit. They may run in parallel when they do not change the source. Gate evidence must bind the tested commit and required clean state.
8. **Resolve findings.** Return blocking defects to an eligible implementer. A new commit stales the prior review and gate evidence; renew them. Document accepted nonblocking findings and reasons.
9. **Open and validate the PR.** Target `develop`, post the independent review on the PR with its full reviewed SHA, and wait for required hosted checks. Source/test changes require the hosted browser suite under the repository's detection rules.
10. **Operator disposition.** Joel selects and merges the accepted implementation. Verify the actual merged file blobs against the reviewed version. Preserve alternative successful test records; close a superseded PR only on operator instruction. Branch/worktree/evidence deletion is a separate action.

The default message path is Codex → worker → saved response → Codex. Codex can pass that result to another assigned agent without operator copying. Peer callbacks are optional, require a qualified route and a bounded authorized launcher, and must not become unrestricted recursive delegation.

Coordination means assigning work, passing approved inputs and collecting results. Running non-mutating checks alone is not implementation or packaging. Selecting/staging/committing delivered changes is packaging; substantive correction, conflict resolution or source integration is implementation/integration. Record each participant before choosing the reviewer.

### Branch and post-merge safeguards

Create a `feature/*`, `fix/*` or `hotfix/*` branch from develop; use the repository's accepted task-description naming. Agents never commit/push directly to develop or main and never merge either branch. Joel merges develop and promotes main. Git hooks remain enabled. A merged PR with a later actionable finding is fixed on a fresh branch from develop with its own PR/review/checks; stop work on a branch merged while an agent was still editing it.

Post the required read-only review on the PR itself with the full reviewed SHA and participating lanes. Resolve actionable findings, renew stale review after commits, and wait for required hosted checks. A local chat review alone does not satisfy the posted PR review requirement. A feature PR never authorizes production deployment, issue closure or evidence cleanup.

## 6. Security rules and resilience

- **No secrets in code, config committed to git, logs, or your own output.** Ever. If you need a secret, reference the environment variable name (Doppler-injected) — never hardcode a value, even temporarily, even in a comment.
- All SQL must be parameterized. No string-concatenated queries.
- External links/domains (storefronts, mod sources, deal feeds) must resolve against the existing verified domain allowlist. Never add a new external domain to the allowlist without approval (§3).
- Sanitize all dynamic UI output (`textContent`/safe DOM APIs) — no raw HTML injection paths.
- Error responses returned to clients must never include stack traces, file paths, or internal config values.
- If you discover an exposed secret, credential, or vulnerability while working: stop what you're doing, do not attempt to "fix and continue" silently, and report it immediately with specifics (what, where, potential exposure window).

### 6.1 External Service Resilience & Multi-Route Fallback Policy

#### 6.1.1 Policy Intent & Universal Operating Rule

External dependencies — including remote APIs, credential injection managers, identity providers, and object storage targets — will experience transient network latency, API rate-limiting (`429`), upstream downtime (`5xx`), and authentication rotation failures (`401`/`403`).

**Universal Operating Rule:** Agents (Cline, Claude Code, Codex) must never treat a failure on a primary external route as an unrecoverable system outage. If a primary service request fails, the executing harness must:

1. Log the failed route and sanitized status code.
2. Seamlessly execute the approved, pre-defined fallback ladder in sequence.
3. Degrade service features safely without raising uncaught exceptions or altering client-facing error shapes.
4. Explicitly record both the failed route and active fallback route in the End-of-Turn (EoT) report payload.

#### 6.1.2 External Integration Multi-Route Ladders

External Dependency Resilience Grid:

```text
External Dependency Resilience Grid
├── 1. Secrets Management (Doppler CLI)
├── 2. Persistence & Disaster Recovery (Litestream)
├── 3. Infrastructure, Ingress & Remote Access (Cloudflare, Caddy, Tailscale)
├── 4. Authentication & Identity (Google OAuth, Steam OpenID)
├── 5. Game Catalog Enrichment (Steam Web API, OpenCritic)
├── 6. Multi-Store Deal Aggregation (ITAD, CheapShark, GamerPower)
└── 7. Error Observability & Telemetry (Sentry, if approved/configured)
```

##### 1. Secrets Management (Doppler)

- **Failure modes:** Doppler API unreachable, token expired, or newly created worktree unlinked.
- **Execution ladder:**
  - **Route 1 (Primary):** Runtime process injection via `doppler run -- [command]`.
  - **Route 2 (Local Worktree Re-link):** Re-link worktree configuration using `doppler setup --project mgpl --config dev`.
  - **Route 3 (Local Template Fallback):** Use `.env.template` / `.env.local` only with non-secret local parameters such as `PORT=4000` and `DATABASE_URL=file:./data/mpgl_app.db`.
  - **Route 4 (Human Escalation):** Stop execution and request Principal Operator secret re-provisioning.
- **Safety mandate:** Never commit `.env` or `.env.local` files to Git. Never echo Doppler secrets into CLI logs, shell transcripts, or documentation.

##### 2. Database Persistence & DR (Litestream Continuous Replication)

- **Failure modes:** Cloudflare R2 bucket credential expiration, Backblaze B2 network partitioning, or local WAL lock.
- **Execution ladder:**
  - **Route 1 (Primary Cloud Target):** Replicate WAL frames to Cloudflare R2 (`mgpl-db-replica`) via `R2_ACCESS_KEY_ID`.
  - **Route 2 (Secondary Cloud Target):** Fail over to Backblaze B2 (`mgpl-db-backup`) via `B2_ACCESS_KEY_ID`.
  - **Route 3 (Local Durability):** Embedded SQLite WAL mode with local server snapshots.
  - **Route 4 (Portable State Snapshots):** Generate emergency JSON database snapshots via `/api/state/export`.
- **Safety mandate:** Any failure during a live disaster recovery (DR) drill automatically halts downstream feature work until the failure is documented and resolved or escalated.

##### 3. Ingress, Routing & Administrative Access (Cloudflare, Caddy, Tailscale)

- **Failure modes:** Cloudflare Tunnel daemon drop, DNS propagation lag, or edge proxy timeout.
- **Execution ladder:**
  - **Route 1 (Public Traffic):** Cloudflare Edge (CDN/WAF) -> named Cloudflare Tunnel (`mgpl-prod`/`mgpl-staging`) -> Caddy (`localhost:2080`) -> Express (`localhost:4000`).
  - **Route 2 (Admin SSH Ingress):** Private Tailscale WireGuard mesh with zero public port 22 exposure.
  - **Route 3 (Edge Emergency Failover):** Principal Operator-managed Hetzner Floating IP reassignment directly to a standby instance.
  - **Route 4 (Local Development Loopback):** Direct local testing via `http://localhost:4000`, bypassing edge tunnels.

##### 4. Player Identity & Authentication (Google OAuth & Steam OpenID)

- **Failure modes:** Identity provider (IdP) outage, invalid client secret, or callback URL mismatch.
- **Execution ladder:**
  - **Route 1 (Primary Federated Sign-In):** Google OAuth 2.0 via `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.
  - **Route 2 (Gaming Identity Sign-In):** Steam OpenID federated callback via `STEAM_API_KEY`.
  - **Route 3 (Native Account Fallback):** Local email/username authenticated with Argon2id password hashing.
  - **Route 4 (Anonymous Session):** Ephemeral local guest session using client-generated session keys where the relevant user flow supports it.
- **Safety mandate:** Keep all identity behavior aligned with the privacy-minimized model in §1. Public identity surfaces rely on approved gaming identity and library fields only; never expose emails, password hashes, provider mappings, internal IDs, raw IP addresses, or billing details on public surfaces.

##### 5. Game Metadata & Catalog Enrichment (Steam Web API & OpenCritic)

- **Failure modes:** Upstream rate limit (`429`), missing API key, or provider schema changes.
- **Execution ladder:**
  - **Route 1 (Primary Metadata):** Steam Web API via `STEAM_API_KEY` for AppIDs, pricing, and system requirements.
  - **Route 2 (Primary Critic Scores):** OpenCritic API via `OPENCRITIC_API_KEY`.
  - **Route 3 (Review Fallback):** Steam Metacritic or review-score fallback, visibly attributed in UI such as `reviewSource: 'steam'`.
  - **Route 4 (Community Fallback):** ProtonDB compatibility tiers (Linux/Steam Deck) and HowLongToBeat completion metrics where approved and already integrated.
  - **Route 5 (Graceful Degradation):** Local cached snapshot data via `safeFetchJSON`; render neutral disabled states rather than generic search links.

##### 6. Multi-Store Deal Aggregation (ITAD, CheapShark, GamerPower)

- **Failure modes:** Provider API throttling, feed format drift, or third-party endpoint deprecation.
- **Execution ladder:**
  - **Route 1 (Primary Deals):** IsThereAnyDeal (ITAD) API using `ITAD_API_KEY`.
  - **Route 2 (Secondary Public Deal API):** CheapShark REST API via `CHEAPSHARK_BASE_URL`.
  - **Route 3 (Freebie/Giveaway Feed):** GamerPower REST API via `GAMERPOWER_BASE_URL`.
  - **Route 4 (Offline Circuit Breaker):** Return cached historical lows with `X-Data-As-Of` timestamp headers.
- **Safety mandate:** Prohibit unverified grey-market vendors such as G2A, Kinguin, and CDKeys by default unless explicitly approved and allowlisted under §3 and this section's external-domain rules.

##### 7. Error Observability & Telemetry (Sentry)

- **Failure modes:** Missing `SENTRY_DSN`, network timeouts, or telemetry quota rejection.
- **Execution ladder:**
  - **Route 1 (Remote Exception Tracking):** Sentry may be used only if separately approved and configured; any `@sentry/node` adapter must use a strict privacy scrubber and `sendDefaultPii: false`.
  - **Route 2 (Local Health Metrics):** In-memory metrics counters exposed via `/api/observability/metrics` and `/api/observability/health`.
  - **Route 3 (Structured Local Logging):** Use the repository's approved structured logging path only if already implemented and configured; do not add Pino or a disk log target without Principal Operator approval.
- **Safety mandate:** Telemetry failures must always be caught and swallowed safely; telemetry errors must never alter client HTTP response codes or interrupt the request lifecycle.

#### 6.1.3 Circuit Breakers & Data Safety Rules

- **Non-destructive ingestion rule:** Upstream outages, network timeouts, or malformed JSON payloads must never overwrite, truncate, or downgrade existing verified records in SQLite.
- **Graceful startup behavior:** If an optional third-party API key or telemetry DSN is missing, the application must boot with degraded features enabled. The process may only exit with code 1 if a strictly mandatory secret such as `SESSION_SECRET` or `DATABASE_URL` is missing.
- **No generic search fallbacks:** Never output raw Google/Bing search fallback URLs such as `google.com/search?q=...` when external store links are missing. Render a disabled action button with an informative label.
- **Reporting requirement:** If an automated task switches to a fallback route, document the failed route and active fallback in the end-of-turn report using sanitized details only.

---

Credential consumption follows §3; no secret value is a model/log input. Resilience ladders grant no production, secret-write, billing, provisioning or IAM authority. API/model fallbacks must follow explicit authorized selection in §2, not silent escalation. A live recovery-drill failure retains the downstream stop described in §8.

## 7. Assignment, provenance and evidence

Each work unit has one durable receipt/index with objective and controlling request/issue; classification/reason; allowed files/tools/environment and owner; coordinator/implementer/reviewer/packaging participation and actual provider/model/thinking where observable; existing approvals and exact artifact/target bindings; checks; tested/reviewed commit; outcomes, blockers and evidence paths. Formal work adds specification provenance, audit/control assessments and required source artifacts. Link evidence once rather than create duplicate trackers.

### Task classification

Record the class and controlling criterion once before implementation. A receipt-only task is a bounded defect correction, documentation change or established-route analysis with clear acceptance, no new architecture or external integration, and no change to production/data sensitivity, schema/migrations, permissions, security/gates, credential handling or financial authority. Small file count or short duration does not override a trigger.

A formal specification and applicable assessment/audit are required for changes to governance/authority, security or enforcement controls, authentication/credential handling, data classification or destructive/migrating data flows, schema/migrations, architecture/service boundaries, new external integrations, materially expanded billable work or production/recovery procedures. Standing-cost approval still applies; a formal task classification is not a new DeepSeek financial permission request. An expressly retained task-specific formal requirement also applies. For an unclassified case, Codex records the ambiguity and resolves it within existing authority or asks Joel once; do not create a default paperwork requirement for every ordinary bug fix.

Ordinary cloud overage means cost variation while executing the same approved objective, scope, operation class and billing route. Report material estimate changes and uncertainty in the existing receipt; a materially different job or scope requires the decision in §3. There is no new percentage/dollar stop, per-request approval, or narrowing of all DeepSeek API cost authorization to Cline-only. Record the actual account/route through non-secret references; another provider's API, an account/billing change or a purchase is not inferred from DeepSeek authorization.

### Capture and sensitive-data exception

Save assignments and returned responses automatically, with only approved classified inputs and sanitized invocation metadata. Verify named sources exist before paid dispatch. Do not capture credential-bearing arguments, environment values, private account payloads or production material. Formal records may retain raw artifacts only when classified and safe for that storage/access scope.

Each attempt has a new directory. Preserve failed, incomplete, corrected and superseded records; summaries may evolve without rewriting raw safe evidence. If restricted material is accidentally captured, stop further propagation, restrict/quarantine it and request Joel's incident disposition. Preservation never requires duplicating or broadly archiving a secret. Record redaction/quarantine facts in sanitized evidence; retain or delete restricted originals only under the applicable owner incident/retention direction.

Joel selects retention periods. Before approved cleanup, verify archive completeness against its manifest, readability and access restrictions, as well as dirty/unpushed work. No new signing service is required. Where currently effective rules demand formal records before adoption, meet them until replaced.

## 8. Readiness, failures and retries

Coordinated agent work through qualified CLI, MCP, plugin and API routes is a demonstrated MGPL operating method. Not every service or every worker must pass the full matrix before other work begins. Qualify the exact agent, tool route, account/environment and task capability; a successful public read is not authenticated account access, and a read does not qualify a write, deployment or restore.

At first use, confirm the required tool/profile and access with a lightweight bounded check. Reuse relevant evidence when the environment is unchanged. The local matrix's current 24-hour expiry triggers a lightweight reconfirmation, not a complete qualification exercise or a mandatory daily login. Refresh login only after an actual expiry/unauthorized failure. Quota exhaustion is a different condition.

Before dependent dispatch, list required connection IDs/capabilities and check the intended agent. Codex evidence does not qualify worker access: an unqualified worker receives a safe preflight assignment first. Unsupported, failed or stale access blocks only dependent work. Preserve failures; continue unaffected work. A live disaster-recovery drill failure is an exception: pause downstream feature work until documented and resolved or explicitly dispositioned by Joel; do not evade the stop by renaming the drill as a connection check.

Account-scope changes require Joel's explicit authorization. An agent may prepare or launch the minimum-scope device/sign-in flow; Joel performs the interactive grant. Agents never request token values in chat. If credentials must change, Joel provisions them.

Use the [readiness matrix](DOCS/governance/adoption/2026-11-10/EVIDENCE-LOCATIONS.md), [capability checker](DOCS/governance/adoption/2026-11-10/EVIDENCE-LOCATIONS.md) and [assignment template](DOCS/governance/adoption/2026-11-10/EVIDENCE-LOCATIONS.md). They support coordination; they do not grant permissions or intercept every agent launcher.

Dated qualification examples are in the dated evidence appendix at DOCS/governance/adoption/2026-11-10/EVIDENCE-APPENDIX.md. Current provider/tool outcomes are maintained in the readiness matrix; no recovery claim follows from metadata access.

Distinguish implementation defects from coordinator/tool-policy defects, quota/authentication problems and incomplete turns. Record each honestly; do not count a working model as having delivered code when the harness delivered none.

After two failures on the same implementation defect, hand off under the authorized routing plan instead of starting an identical third attempt. Two recurring process/control stops trigger coordinator diagnosis and corrected preflight before another full paid coding run. Review changed control logic when needed; do not keep adding one filename at a time and redispatching blindly. Ask Joel only for a decision or authority the coordinator cannot supply.

If the same control failure recurs after corrected preflight, suspend dependent full dispatch until evidence establishes a remedy or Joel dispositions the route. A further bounded diagnostic attempt needs a changed condition or concrete hypothesis; do not repeat unchanged paid runs. Continue unaffected work and do not escalate every repair merely because one iteration elapsed.

Do not follow up on an incomplete/stalled turn as though it succeeded. Verify terminal completion and file checks. Use native continuation only when established for that route; otherwise use explicit saved-context replay and label it. Native headless Cline continuation remains unqualified/blocked in the retained tests. Optional callbacks retain their route-specific dispositions.

## 9. Maintaining this authority

Keep operational policy in this file. Amend companions/rosters in the same controlled change and maintain the reconciliation inventory. Technical changes follow the existing code/security process. Policy changes need explicit scope, independent eligible assessment/audit, final-head checks and prospective owner adoption; a branch or draft does not grant new authority. Keep historical authorizations and failed adoption sequences as dated history rather than silently erasing or reactivating them.

## 10. Execution tracking, status and WIP

GitHub Issues records execution and GitHub Projects records decisions/queue state. No duplicate Jira item is required solely to run a small task. A saved request/receipt may trace a session-local task; use an existing issue when applicable and search open and closed issues by content before proposing another.

Joel controls queue admission, Backlog/Ready, priority, work type, acceptance/Done and issue closure/reopening. Board writes are not implied by routine reporting or merge approval. Exact named administrative actions/batches may be explicitly delegated under §3, recording target, approved before/after state and authorization reference. Agents may draft issue text in an assigned scratch location, not operator-controlled _staging/issues. Filing requires exact approved body/destination and SHA-256 verification. Keep at most three issue proposals per session unless Joel explicitly approves another bounded batch.

Keep at most three In progress work units, at most two concurrent runs per work unit and three team-wide; disjoint branches/workspaces and named owners are required. Parallel subtasks do not evade those bounds. This retains the existing limits, not a file-count cap. Resolve uncertain ownership before writing.

Statuses are Backlog, Ready, In progress, Blocked, Needs validation and Done. Ready means prerequisites/assignment are prepared, not financial or production authority. Needs validation means delivery awaits required verification/review. Done follows operator merge into develop unless acceptance expressly requires main/production promotion; then it follows that promotion. The operator owns acceptance and closure.

Retain built-in Projects auto-add for work-unit labeled issues, initial Backlog and agreed Done-archive retention only. No new custom board automation or automatic In progress/Blocked/Needs validation/Done/closure is authorized. Weekly triage and the existing 30-day governance/queue review remain owner-led. Dead/stale issues are proposed for disposition rather than silently closed.

## 11. Protected actions and retention

The permission table in §3 is the sole action classification in this draft. Financial approval never grants production, IAM, infrastructure, credentials, filesystem, data or delegation authority. An assignment must state its target environment; local/dev permissions do not extend to production.

Joel retains merge and release, production changes, resource provisioning, credential changes and billing/security decisions. Agents may prepare proposed diffs and plans with synthetic data; they do not run production deletion commands, export production data or read production logs. Use operator-supplied sanitized excerpts where needed. Sensitive real-user data is not a model input by default; redact/minimize approved source inputs.

No agent changes branch protection, required checks or gate enforcement as an incidental repair. A named control-change objective requires the applicable owner decision, independent assessment and the current validation chain before adoption. Force-push, destructive history rewriting and deletion of long-lived branches are outside routine agent work and remain operator actions.

Agents do not push directly to develop or main; only the assigned feature branch is eligible for an ordinary push. Incidental deletion outside the declared task scope is not cleanup authority.

Issue/board semantics remain controlled: Joel decides priority, work type, Done, issue closure/reopening and acceptance. Agents may prepare issue text, search for duplicates and propose changes in an assigned scratch location. They do not write operator-controlled _staging/issues files or file a new issue without Joel approving its exact body and destination. Joel may explicitly approve a named administrative action or batch for agent execution; it does not grant open-ended board management. Production completion is not declared before its stated acceptance point.

An agent may prepare a status update, but no board write is implied by routine reporting. Retain owner control of queue admission, Backlog/Ready, priority, work type, acceptance/Done and closure/reopening. Any separately delegated board action records the exact item, approved before/after state and decision reference. The current three-item WIP limit, duplicate search and restricted board automation survive unless the adoption inventory expressly replaces them; no new per-session proposal limit is silently introduced or removed.

Installing/activating plugins, MCP servers, hooks and extensions requires Joel's approval of the named component and permission surface. Existing approved tools may be used within their scope; installing an additional tool is not implied by a connection failure. Do not grant wildcard access or silently widen worker tools.

Preserve successful, failed, incomplete and superseded evidence. Superseding a PR does not revoke its successful qualification. No automatic branch/worktree/evidence retirement: prepare a named cleanup proposal, check dirty/unpushed work and retention requirements, and preserve a verified archive before an approved removal. An AAR recommendation is not deletion authority. Unrelated external messages require an explicit instruction; required PR review records are part of an assigned repository workflow.

Keep authorization and acceptance in durable reviewed records, not a hidden agent memory store. One receipt/index links the source evidence; do not manufacture duplicate trackers or demand repeated attestations.

## 12. Data Handling & Classification

_Added in v1.2. Content is classified before it is sent to any model or tool._

| Class          | Definition                                           | Examples                                    |
| -------------- | ---------------------------------------------------- | ------------------------------------------- |
| **Public**     | Open-source code, published documentation            | Upstream library code, public README        |
| **Internal**   | MGPL source, specifications, test fixtures           | `src/`, `public/`, `gates/`, `.clinerules/` |
| **Sensitive**  | Real user identity, production logs, account records | User emails, session tokens, prod DB dumps  |
| **Prohibited** | Secrets, credentials, production database exports    | Doppler values, API keys, `.env` contents   |

**Rules:**

- Screenshots count. A UI screenshot renders whatever data the run used.
- Do not mention PII. Do not print infrastructure identifiers in cleartext.
- If a task requires handling Prohibited content, stop and escalate.

---

## 13. Review and audit eligibility

Use one eligible independent code/security reviewer for a substantive final patch. The reviewer must not have implemented, corrected, integrated, selected/packaged or placed that patch. Use a different upstream provider from the implementer as the normal substantive-review route. If that route is unavailable, wait or prepare a disclosed exception for Joel only where the effective policy permits it; a new chat, product label or shared credential does not create independence. No exception permits self-review.

When Cline/DeepSeek implements and Codex packages, an eligible Claude Code reviewer normally reviews. When Claude implements/packages, an eligible Codex reviewer normally reviews. When Codex implements/packages, an eligible Claude Code reviewer normally reviews. Qualifications and formal source-author constraints override these convenient examples. For formal-spec tasks, retain required source-author/implementer separation by upstream vendor and model family plus the document audit; do not cure a conflict by relabeling the artifact.

Code review, governance/control assessment and formal document audit have separate eligibility criteria. The adoption record states the effective rules, content author/provider, correctors, integrators, placers, auditor/reviewer and disclosed correlations. Same-provider advisory feedback does not satisfy an independent governance assessment. This Codex/OpenAI-authored adoption requires eligible non-OpenAI independent policy/control assessment and document audit, with no participation in authoring/correcting/integrating/packaging/placing the artifact assessed, under the verified effective transition rules. This artifact-specific exclusion is not a permanent ban on OpenAI assessing unrelated non-OpenAI governance.

Review the final commit; identify its full SHA and the participating lanes on the PR. A new commit invalidates prior final-head review/check evidence; renew it. Shared-account attribution is self-reported, not cryptographic proof. Combine code/security coverage when one eligible reviewer can cover both; do not collapse required governance assessment or formal-spec audit into routine code review. Unchanged qualified permission templates need matching preflight for the new manifest, not a new multi-agent audit for every handoff. Changed enforcement logic needs the applicable assessment.

## 14. Worker tool profiles and route qualification

For the demonstrated Cline/DeepSeek source-work profile:

- Expose only **`read_files` and `editor`**. Shell, network/search, patch and delegation tools are not part of this profile. The inference API connection is separate from worker tool permissions.
- Generate existing-file reads from tracked, appropriate UTF-8 source/test/scripts and named project configuration/instructions. Exclude backups, infrastructure/editor/tool state, credentials, databases and live exports. Mechanically deny secret-bearing .env/.env.local files and credential-store paths. An explicitly reviewed non-secret .env.template may be allowed when needed; a blanket filename glob is not a substitute for a source manifest.
- Name the assignment's write files explicitly. The pilot allowed two files; **two is not a universal rulebook cap**, and no new universal 3–5-file ceiling is introduced. The current pilot verifier asserts two, so other scopes need matching validation rather than silently bypassing that assertion.
- Require fully drive-qualified absolute Windows paths, and keep the worker on the worktree's drive. The hook and tool must resolve the same file.
- Let harmless absent source/config candidates return normal not-found results. This does not grant access to existing unassigned files or secret/data locations.
- Check both reader and editor schemas against the installed CLI. Test path scope and link redirection before dispatch. Keep verifier/probe logs separate from new live-run logs, and hash-compare the reviewed plugin with its loaded copy.
- Confirm live plugin loading, the permitted tool catalog and actual tool decisions. Direct probes alone do not establish live enforcement. Use harmless dummy data for negative controls.
- Run git, setup and tests through the separately authorized coordinator path. Do not widen the worker to shell access merely to complete those steps.

The reusable profile is at [the coordinator's file-only policy](DOCS/governance/adoption/2026-11-10/EVIDENCE-LOCATIONS.md). Dated qualification results and versions are recorded in the dated evidence appendix at DOCS/governance/adoption/2026-11-10/EVIDENCE-APPENDIX.md; no new manifest or hook is considered live-enforced merely because it exists. It is a task-local functional control for a single-owner worktree, not general OS isolation. Exceptional hook-failure handling, root-relative/device/ADS cases and hostile concurrent filesystem behavior have not been comprehensively qualified. Stop on observed control errors and keep production/secrets work outside this profile.

The five lanes in §2 replace active PACE routing defaults after activation. Historical PACE assignments and failure correlations remain evidence, not new execution authority. Harness, provider/model, account, tools, host and quota may share failures; record known correlations. No automatic cheaper-first or fallback ladder overrides task fit, eligibility or owner decisions.

## 15. Systems of record and historical evidence

GitHub Issues: execution and branch ownership. GitHub Projects: queue, governance, cost/risk and acceptance decisions. DOCS/specs: long-lived specifications. DOCS/research: research briefs. .mgpl/gate-evidence.json: regenerated local commit-bound evidence. Connection/entitlement/tool registers: dated observations, not grants. No third tracker or hidden memory authority.

Current live consumers and historical dispositions are listed in [the adoption index](DOCS/governance/adoption/2026-11-10/README.md). Governance companions reference this file rather than repeating permission tables. Preserve prior records and evidence; dates, usage reports, successful callbacks, metadata reads and superseded PRs do not create blanket qualification or recovery proof. Recovery readiness requires an approved isolated restore with acceptance criteria.

## 16. Change record, adoption and evaluation

This feature-branch revision is proposed. It activates only after the required independent eligible policy/control assessment, formal document audit and PR review, clean final-head local gates and required hosted checks, Joel's prospective adoption comment on this PR naming its exact final head and external artifact-manifest hash, and Joel's merge into develop. No agent posts the owner adoption comment, merges, enables auto-merge or changes branch protections. The comment alone does not activate policy. Any changed approved file/commit invalidates approval and final-head review/evidence; regenerate manifests and renew them. Verify merged file blobs against approved bytes afterward.

This is a new amendment. For this amendment only, the prospective exact-head adoption comment on this PR is the requested new adoption mechanism replacing use of historical #139 comment formats; it is an explicit owner decision on this PR, not an inferred repeal or a retroactive transition approval. Record actual activation facts on the PR, not by pretending a post-merge commit preceded the merge. It does not claim to activate, backdate or repeat historical #139 or #247 sequences. Their historical policies and records remain archived. Prior expired spending caps/ledger proposals confer no current authority under this revision. Joel's standing DeepSeek decision and protected-action boundaries are stated in §3.

Preserve the base rules and direct operator authorization for the transition itself. Record content author, mechanical placer, packaging, independent assessor/auditor and exact provenance. This Codex/OpenAI-authored amendment requires an eligible non-OpenAI independent assessment/audit excluding author/corrector/integrator/placer participation. Separate sessions/products alone do not establish independence. The proposed policy cannot authorize its own transition.

Before merge, the PR provides an exact operator-comment draft and external SHA-256 manifest containing the final head, authoritative package and committed file hashes without self-hash claims. Activation time and actual owner comment/merge facts are recorded truthfully after they occur; no pending field is acceptance. Any integration into main remains separately owner-controlled.

Review at actual activating merge plus 7 and 14 days: accepted throughput, operator interventions, blocked time, retries, gate/review outcomes, connection failures and attributable usage/costs. Joel decides retain/revise/revert; no automatic permission expansion or scheduled automation is created. Prior change history is preserved in the archived AGENTS.md and change-log JSON. No historical record is treated as a current competing action table.

### Evidence and scope discipline retained

Adjacent issues are noted, not fixed outside scope. At end of turn provide the receipt/index and a concise structured status record containing objective, branch/head, outcome, checks/review/evidence paths, blockers, operator decisions needed and next action; a JSON receipt may supply this without duplicating every artifact. Existing resilience references to an end-of-turn report mean this record.

Fabricated evidence is prohibited. Undisclosed fabrication disqualifies an evidence-sensitive role; self-disclosed fabrication remains a serious finding requiring a bounded independent citation/evidence retest and operator disposition before reinstatement. No label or approval converts invented evidence into a pass.
