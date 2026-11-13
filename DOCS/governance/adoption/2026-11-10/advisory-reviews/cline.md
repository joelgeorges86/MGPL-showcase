I have read all four snapshots completely (the AGENTS.md comparison text, the three proposed artifacts, and every truncated section of the simplified draft). Below is my advisory feedback.

---

# MGPL Governance Review — Advisory Feedback (Cline lane)

**Correlation disclosure:** Codex authored the draft; I am not Codex, so no same-author correlation applies to my comments. This is advisory only, not independent adoption approval, and not a claim that any route or gate has passed.

## (1) Verdict

**REVISE BEFORE ADOPTION.**

No fatal protected-authority, credential, or production regression, and the plan correctly requires the adoption gates (independent assessment, document audit, final-head gates, prospective operator approval, operator merge, day‑7/14 evaluation). But four medium findings are ambiguities or silent weakenings that should be resolved before Joel adopts. None of these re-imposes financial caps or daily approval, which I am treating as settled owner decisions.

## (2) Findings (priority order)

**cline‑01 — Medium / must-fix. Spending: "ordinary overage" and "materially different job" are undefined.**
Source: `MGPL-SIMPLIFIED-RULEBOOK-DRAFT.md` §3, line 64 ("Joel accepts ordinary overage as the approver… A materially different job or expanded scope needs an updated decision").
Problem: "Ordinary" and "materially different" have no bright line, so an agent can classify an unbounded overrun as ordinary and keep spending without re-disclosure. This replaces the precise stop-line mechanism of AGENTS.md §3.1 with an undefined one.
Suggested wording: append — "For each approved job, the coordinator records a stated estimate; any run exceeding that estimate by more than 25% or $25 (whichever is larger) is re-disclosed before further spend. Ordinary overage means within that band." This is a disclosure trigger, not a cap, so it does not conflict with the owner's no-mandatory-cap decision.
Reason: preserves the simplification while restoring a checkable boundary. Must-fix.

**cline‑02 — Medium / must-fix. Reviewer–implementer vendor separation is silently weakened from "must" to "prefer."**
Source: draft §8 line 130 ("Prefer a different upstream provider from the implementer") vs. AGENTS.md §14.4 ("must not share a vendor or model family").
Problem: current rules make different-vendor reviewer independence mandatory (auditor independence and specification/implementer separation). The draft downgrades the reviewer rule to a preference and does not list this as an explicit policy choice in the review summary. The "do not create an independence exception by changing a product label" sentence acknowledges the risk but does not state when same-vendor review is allowed.
Suggested wording: "For substantive source changes, the reviewer must differ from the implementer by upstream vendor; a disclosed same-vendor review is permitted only for small routine tasks with Joel's prior acceptance recorded in the receipt. Formal-spec vendor/model separation remains mandatory."
Reason: closes a path to normalized same-vendor self-review. Must-fix.

**cline‑03 — Medium / must-fix. No explicit reviewer is assigned when Codex is the implementer.**
Source: draft §2 lines 42–43 and §8 line 130.
Problem: §2 lists Codex as coordinator and "heavy-hitter implementation/review lane," and §8 gives only two symmetric cases — "Claude Code normally reviews Cline/DeepSeek work" and "when Claude implements or packages, Codex reviews." The case "Codex implements" has no named reviewer. Because Codex is also the coordinator, this invites ambiguity about whether a Codex implementation is self-reviewed.
Suggested wording: add a row — "When Codex implements or packages, an eligible Claude Code reviewer assesses that patch; Codex never reviews a patch it implemented or packaged." This mirrors the existing Claude case.
Reason: the independence rule is only as strong as its symmetric statement. Must-fix.

**cline‑04 — Medium / must-fix. Retention of the security rules and data-classification table is only implied.**
Source: adoption-changes file line 25 ("keep … data classification, parameterized-query/security rules") and acceptance criteria items 1–8 (lines 29–36) — which do not include these as checkable items.
Problem: the draft itself never restates AGENTS.md §6 (parameterized SQL, domain allowlist, no stack traces, no secrets in logs) or §12's four-class classification table (Public/Internal/Sensitive/Prohibited). They survive only if the integration patch retains them; nothing in the concrete acceptance criteria forces that check.
Suggested wording: add acceptance criterion 9 — "AGENTS.md §6 security rules and §12 data-classification table are retained verbatim (or restated) and referenced by the draft; the patch must not replace the whole file with the shorter draft."
Reason: prevents a regression during integration. Must-fix.

**cline‑05 — Low / optional. Issue-filing integrity controls are retired without acknowledgment.**
Source: draft §11 line 167 vs. AGENTS.md §10.1 (SHA-256 body-hash attestation; three-proposal-per-session cap).
Problem: the draft replaces the operator-only filing rule with "Joel approves the exact body and destination," which is arguably a stronger gate, but the adoption-changes row 15 does not state that the body-hash attestation and the three-proposal limit are being dropped. Silence here reads as accidental.
Suggested wording: add one sentence to row 15 — "The SHA-256 body-hash and three-proposal cap are superseded by Joel's exact-body/destination approval."
Reason: makes the simplification deliberate rather than a side effect. Optional.

**cline‑06 — Low / optional. Single-Lock ownership-uncertainty stop is dropped.**
Source: draft §6 step 1 ("Keep one writing owner per branch/worktree") vs. AGENTS.md §2 ("uncertain ownership must be resolved before work starts").
Problem: the draft retains one-writer-per-branch but removes the explicit instruction to resolve uncertain ownership before writing. This is the rule that prevents two harnesses from colliding on a branch.
Suggested wording: append to step 1 — "If ownership of the branch/worktree is uncertain, resolve it before writing."
Reason: cheap to retain, costly to lose. Optional.

**cline‑07 — Low / optional. "Explicitly selected" Cline Pass route is ambiguous about mid-task switching.**
Source: draft §2 line 44 ("Cline Pass is a secondary route only when explicitly selected") with §11 line 28 ("silent provider … substitution" never permitted).
Problem: it is unclear who records the selection and whether switching Cline→Cline Pass mid-assignment counts as a "provider substitution" requiring a fresh recorded decision.
Suggested wording: "A change from DeepSeek to Cline Pass (or any provider/model change) is recorded in the receipt at the time it happens; an unrecorded switch is a prohibited silent substitution."
Reason: closes a loophole between the two clauses. Optional.

## (3) What should remain unchanged

- **Protected authority is correctly preserved:** merge to `develop`, promotion/merge/push to `main`, production mutation/deletion, provisioning, IAM/DNS/firewall/security-control changes, secret creation/rotation/store edits, and billing/subscriptions all remain operator-only (draft §1 row 3; §11 lines 161–169). Delegated execution of an explicitly approved administrative action is correctly bounded and non-open-ended.
- **The "never permitted as a workaround" row** (secret disclosure to models/logs, unapproved production exports or real-account data to models, fabricated evidence, self-review, TLS/gate bypass, silent provider/billing substitution, unrestricted recursion) is well-stated and correctly unwaivable by any approval.
- **Honest readiness claims:** the draft does not claim the zero-object B2 prefix is a backup, does not claim the metadata route proves recovery, and states "no claim that all agents or task classes passed"; Gemini's larger-assignment timeout is disclosed. These must stay.
- **The live DR-drill stop** is retained as an exception to "blocked work doesn't block unrelated work."
- **Retention rules** are sound: superseding a PR does not revoke its qualification; no automatic branch/worktree/evidence deletion; AAR recommendation is not deletion authority.
- **Adoption completeness** is correctly treated: every NOT-YET field is blank, and the draft properly requires the full adoption sequence. Lack of actual adoption/gate execution is not a defect in the plan.

## (4) Disagreements with the simplification

- The must→prefer vendor-separation change (cline‑02) is the one simplification I would push back on most: reviewer independence from the implementer should stay a hard rule for substantive changes, not a preference.
- Collapsing code review + security review into "one eligible reviewer" is acceptable operationally, but it should be recorded as an explicit operator decision, and the formal-spec document audit must not be absorbed into that single reviewer (the draft mostly preserves this, but the adoption record should say so explicitly).
- Dropping the issue-filing hash/cap (cline‑05) without stating it is a mistake even if the replacement gate is stronger.

## (5) Unknowns and limits

- I read only the four named snapshots. I did not verify the referenced companion artifacts (`connection-readiness.json`, `check_connection_readiness.py`, `CONNECTION-PREFLIGHT-TEMPLATE.md`, the file-only policy README, the REPORT.md links, or `adoption-target-baselines.json`), so I cannot confirm the evidence table's hashes, the "45 checks" claim, or the "pre-existing edits in the checkout" note.
- I have not established the activation status of AGENTS.md v1.2's §16/AI-070 sequence; I treat AGENTS.md strictly as comparison data, as instructed.
- Observable model/provider/effort: I cannot independently observe or attest to my own backend model, provider, or effort from within this session, and I will not guess.

**Summary:** The simplification is directionally sound and preserves operator authority, credential boundaries, and adoption rigor. Resolve cline‑01 through cline‑04 before adoption; cline‑05 through cline‑07 are optional wording tightenings.
