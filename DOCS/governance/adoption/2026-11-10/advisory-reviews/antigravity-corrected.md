{}

# Advisory Governance Review: MGPL Simplified Rulebook Package

**Reviewer Lane:** Gemini / Antigravity  
**Target Documents:**

- `MGPL-SIMPLIFIED-RULEBOOK-DRAFT.md` (Proposed Rulebook)
- `MGPL-RULEBOOK-ADOPTION-CHANGES-20261110.md` (Integration Specification)
- `MGPL-RULEBOOK-REVIEW-SUMMARY-20261110.md` (Review Summary)
- `AGENTS.md` (Repository Baseline Comparison Data)

---

## 1. Verdict

**REVISE BEFORE ADOPTION**

The proposed package successfully rationalizes the governance architecture: it establishes Codex coordination, affirms Cline’s primary DeepSeek route with standing API spend approval, consolidates conflicting permission tables into a unified model, and preserves all vital owner prerogatives (production, merges, secrets, and provisioning). However, before this text can be formally integrated and adopted into `AGENTS.md`, several textual and structural ambiguities must be corrected to prevent the accidental loss of foundational technical constraints, clarify delegated board execution, and avoid conflating connection readiness with disaster recovery.

---

## 2. Prioritized Findings

### `antigravity-01`

- **Severity:** High
- **Exact Source & Section:** `MGPL-SIMPLIFIED-RULEBOOK-DRAFT.md` §1 (line 21) & `MGPL-RULEBOOK-ADOPTION-CHANGES-20261110.md` Section "Required replacements" / Line 25
- **Problem:** The simplified draft is numbered 1–13, whereas the canonical repository `AGENTS.md` is structured into 16 sections where §1 defines core architecture/stack (Node 22, SQLite schema authority in `src/db.ts`, Doppler, Caddy), §4 defines Hard Gates, and §6 defines Security Rules. The draft states that "Sections 1 and 11 are one model: §1 defines authority and §11 defines safeguards." If adopted literally without structural cross-mapping, it risks overwriting or dropping the technical stack requirements.
- **Concrete Suggested Wording:** Amend `MGPL-SIMPLIFIED-RULEBOOK-DRAFT.md` §1 (line 21) to read:
  > _"Proposed rule, effective only after adoption. This governance model reconciles and replaces the authority, routing, spending, and role provisions of `AGENTS.md` (specifically §§2, 3, 3.1–3.3, 5, 7, 10, 11, 14, and 16), while the technical stack and schema authority (§1), gate specifications (§4), and baseline security rules (§6) remain intact in the canonical repository rulebook."_
- **Reason:** Prevents destructive replacement of technical architecture and hard gate definitions during adoption patch creation.
- **Classification:** **Must-fix**

---

### `antigravity-02`

- **Severity:** Medium
- **Exact Source & Section:** `MGPL-SIMPLIFIED-RULEBOOK-DRAFT.md` §1 (Table, row 26) & §11 (line 167)
- **Problem:** In §1, "issue/board administrative changes" is listed under _"Specific decision required; execution may be delegated."_ Section 11 line 167 notes Joel decides Priority, Work type, Done, and closure, but adds: _"Joel may explicitly approve a named administrative action or batch for agent execution."_ Under baseline `AGENTS.md` §10.3 and §10.7, setting `Done` and closing issues were strictly operator-only. Leaving "execution may be delegated" unqualified could allow an agent to assume that an approved PR merge implicitly authorizes marking the associated issue `Done` or closing it.
- **Concrete Suggested Wording:** In `MGPL-SIMPLIFIED-RULEBOOK-DRAFT.md` §11 (line 167), append:
  > _"Delegated execution of a board change authorizes running only the exact named command (e.g. `gh issue close <id>`) explicitly instructed by Joel. An approved pull request merge does not grant implied authority to set `Done` or close tracking issues autonomously."_
- **Reason:** Enforces a clean boundary between decision authority (operator) and mechanical CLI execution, preventing board state drift.
- **Classification:** **Must-fix**

---

### `antigravity-03`

- **Severity:** Medium
- **Exact Source & Section:** `MGPL-SIMPLIFIED-RULEBOOK-DRAFT.md` §4 (lines 74–75, 80)
- **Problem:** Section 4 notes that B2's provider-discovered metadata route passed while the bucket mismatch remains unresolved and the preprod prefix was empty, concluding _"No restore claim follows."_ However, lines 74–75 note that a live DR drill failure pauses downstream feature work. There is a risk that passing an API metadata check or reading an empty bucket is conflated by coordinators with backup/DR verification.
- **Concrete Suggested Wording:** In `MGPL-SIMPLIFIED-RULEBOOK-DRAFT.md` §4 line 80, add:
  > _"Passing a cloud storage connection or metadata check verifies API reachability only; an empty prefix or unverified bucket does not constitute a backup, and metadata reads do not establish database restore or disaster recovery readiness."_
- **Reason:** Explicitly separates credential/metadata reachability from verified state recovery, preventing false DR clearance.
- **Classification:** **Must-fix**

---

### `antigravity-04`

- **Severity:** Medium
- **Exact Source & Section:** `MGPL-SIMPLIFIED-RULEBOOK-DRAFT.md` §2 (Table, row 45)
- **Problem:** Gemini / Antigravity is described as _"Bounded analysis and qualified implementation profiles... Corrected calculator coding/follow-up passed, but a larger MGPL source-inspection assignment timed out without delivery. Do not infer broad implementation reliability from the calculator result."_ While accurate as history, this leaves the coordinator without concrete qualification criteria for assigning work to this lane.
- **Concrete Suggested Wording:** In `MGPL-SIMPLIFIED-RULEBOOK-DRAFT.md` §2 row 45, amend the description to:
  > _"Bounded analysis, advisory reviews, and small scoped tasks where tool surface and runtime limits are verified by preflight. Complex multi-file implementation or broad repository searches require prior route qualification or fallback to heavy-hitter lanes."_
- **Reason:** Provides actionable routing guidance for Codex rather than relying solely on past negative or toy benchmarks.
- **Classification:** Optional

---

### `antigravity-05`

- **Severity:** Low
- **Exact Source & Section:** `MGPL-SIMPLIFIED-RULEBOOK-DRAFT.md` §10 (lines 154–156)
- **Problem:** Section 10 appropriately establishes that two implementation defects trigger an agent handoff, and two recurring process/control stops trigger coordinator diagnosis and corrected preflight. However, it does not set an upper bound on coordinator diagnosis/re-preflight cycles before escalating to Joel, which could permit a coordinator to iterate indefinitely on task-local policy adjustments.
- **Concrete Suggested Wording:** In `MGPL-SIMPLIFIED-RULEBOOK-DRAFT.md` §10 line 156, amend to:
  > _"Two recurring process/control stops trigger coordinator diagnosis and corrected preflight before another full paid coding run. If the corrected preflight fails to resolve the environment or control boundary within one iteration, stop and escalate the blocker directly to Joel."_
- **Reason:** Caps token consumption and execution spinning on environment/manifest debugging.
- **Classification:** Optional

---

### `antigravity-06`

- **Severity:** Low
- **Exact Source & Section:** `MGPL-SIMPLIFIED-RULEBOOK-DRAFT.md` §1 (lines 30–31) & §7 (lines 115–118)
- **Problem:** Section 1 permits routine credential consumption via approved process injection, while Section 7 defines the file-only profile as having only `read_files` and `editor`. While Section 7 excludes "databases and live exports," it does not explicitly mandate that file-only hooks block reads to local credential files (`.env*`, Doppler tokens) within the worktree.
- **Concrete Suggested Wording:** In `MGPL-SIMPLIFIED-RULEBOOK-DRAFT.md` §7 bullet 2, amend to:
  > _"Generate existing-file reads from tracked, appropriate UTF-8 source/test/scripts and named project configuration/instructions. Tool-level allowlists and hooks must explicitly deny access to `.env*`, Doppler/cloud credential stores, databases, and backup files."_
- **Reason:** Ensures mechanical enforcement of the credential boundary in worker tool hooks.
- **Classification:** Optional

---

## 3. What Should Remain Unchanged

1. **Standing DeepSeek Spend Approval:** Cline’s primary DeepSeek route operating under Joel’s standing approval without task-by-task financial friction or daily re-authorizations.
2. **Codex Coordination Authority:** Codex selecting qualified lanes based on task fit and reliability without an artificial obligation to exhaust cheaper models first.
3. **Core Protected Decisions (Joel Only):** Merging to `develop` and `main`, production writes/deletions, infrastructure provisioning, secrets store edits/rotation, subscription/billing management, and interactive account grants.
4. **Hard Gate Enforcement:** Zero-error local gate chain (`npm run gates`) and CI-owned Playwright E2E suite executed across 4 shards with `--workers=1`.
5. **Single Source of Truth for Schema:** `src/db.ts` as the sole authority, with Prisma permanently excluded.
6. **Final-Commit Independent Review:** Mandatory read-only code/security review on the final commit SHA by an eligible agent that did not implement, correct, integrate, or package the patch.
7. **Single Durable Receipt & Evidence Preservation:** One index linking assignments, runs, outcomes, and raw attempts without overwriting failed or superseded evidence.

---

## 4. Disagreements with the Simplification

1. **Omission of Explicit WIP Limits:** Baseline `AGENTS.md` §10.5 enforced a 3-item Work-In-Progress cap across all lanes. The simplified draft removes this constraint. In a multi-agent setup with a single part-time human operator, lacking a clear concurrency limit risks overwhelming review queues and causing uncoordinated branch sprawl. A 3-item WIP limit should be retained.
2. **Loss of the Structured Proposal Format:** Baseline §11.5 defined an explicit template for proposed non-routine actions (`Action`, `Scope`, `Rationale`, `Reversibility`, `Evidence`). While eliminating duplicate permission tables is correct, dropping the structured proposal format in favor of informal chat/scratch proposals increases operator review friction.
3. **Open Write Scope in the File-Only Profile:** The draft notes that the pilot’s 2-file cap is not universal, which is practical. However, leaving write scope unbounded without a default ceiling (e.g., maximum 3–5 declared files per assignment unless explicitly expanded) weakens the containment of the file-only profile.

---

## 5. Unknowns, Limits, and Model Observations

- **Observable Model / Harness / Effort:** Review performed by **Gemini 3.8 Flash (Medium thinking)** via the Antigravity harness on Google infrastructure.
- **Repository Activation Status:** Baseline `AGENTS.md` text was evaluated strictly as comparison data; its formal repository activation status remains unverified in this isolated environment.
- **DeepSeek Model Identifier:** The pilot text references `deepseek-v4-pro`. Current public DeepSeek models are V3 and R1; whether this string reflects a synthetic router label or specific provider tier is an operational unknown that the operator should confirm.
- **Backblaze B2 Status:** B2 storage configuration exhibits an unresolved endpoint/bucket mismatch, and the tested prefix is empty. As evaluated, data durability and restore readiness remain completely unproven.
- **Headless Cline Continuation:** Test records indicate that native headless continuation remains blocked, necessitating explicit saved-context replay.
