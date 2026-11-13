# Advisory review of the proposed MGPL governance

Advisory only. I read all four snapshots as supplied inline and used no tools. I am not an independent adoption approval or a formal audit. I did not verify AGENTS.md's latest activation status.

## 1. Verdict: REVISE BEFORE ADOPTION

The architecture is sound and the plan correctly requires the adoption steps. Several wording gaps would weaken existing controls or leave them ambiguous if copied into AGENTS.md as written. None of them requires reintroducing a DeepSeek cap.

## 2. Findings

**your-lane-01 — High — must-fix**

- **Source:** Draft §9 and §6 step 7, against AGENTS.md §4 gate 5 and Adoption Changes criterion 4.
- **Problem:** AGENTS.md §4 requires a local `npx playwright test --workers=1`. Draft §9 calls Playwright "CI-owned" and says there is "no invented local browser substitution". This silently moves a Definition-of-Done gate, while the adoption file promises gates are "preserved verbatim". The summary's "policy choices" list omits it. The draft's UI-spec rule is also absent.
- **Suggested wording:** "Local gates are AGENTS.md §4 gates 1–6 unchanged, including `npx playwright test --workers=1` and the new-UI-flow spec rule. Hosted shards are additional, not a substitute. Any change to a gate requires a separately approved amendment."
- **Reason:** If Joel intends CI-only, it must be a visible decision, not a side effect.

**your-lane-02 — High — must-fix**

- **Source:** Draft §1 (decision-required class) and §11 (issue/board paragraph), against AGENTS.md §10.1 (conditions 2–4), §11.5 rule 5 and §3.3 Precedence.
- **Problem:** The draft drops hash-bound filing and the stale-approval rule. "Material scope" is undefined, and nothing says where Joel's approval is recorded. An agent could draft an issue body, get approval, edit it, and file it. Chat approval alone also conflicts with §3.3 Precedence unless the new durable-record rule replaces it.
- **Suggested wording:** "Approval binds to the exact artifact (SHA-256 or commit) and target, and is recorded in the receipt with its date. Any change to either requires re-approval. An agent files an issue only from a byte-identical approved body and reports its SHA-256. A batch approval lists its items."
- **Reason:** This preserves the cheap parts of the old controls and drops the ceremony.

**your-lane-03 — High — must-fix**

- **Source:** Draft §1, credential paragraph, against AGENTS.md §11.2 items 6–9.
- **Problem:** "Approved process injection or an existing scoped authentication route" does not say who approves, which environment it applies to, or whether agent-written scripts qualify. "Automated retrieval… to the authorized child process" could cover an agent script that fetches and uses a secret arbitrarily. Nothing excludes production credentials.
- **Suggested wording:** "Credential consumption is limited to named processes or helpers listed in the assignment, in the stated non-production environment. Values are never printed, logged, enumerated, written to a file, or passed to a model or any unlisted process. Production credentials are used only by Joel."
- **Reason:** This keeps the useful `doppler run --` pattern while making the boundary checkable.

**your-lane-04 — High — must-fix**

- **Source:** Draft §8 and §13, the Adoption Changes record, and AGENTS.md §14.4 and the Role 13/14 matrix.
- **Problem:** "Prefer a different upstream provider" is only a preference. The #260 precedent already shows an OpenAI specification author and reviewer. Codex wrote the assignment and also authored this draft, so it should be neither placer nor auditor of it. The adoption record names no vendor constraint, and the AGENTS.md text shows #139 activation unestablished, so "currently effective transition assignments" has two candidate regimes.
- **Suggested wording:** "A reviewer must differ in upstream vendor from the specification author and implementer for changes touching authentication, credentials, schema, gates, permissions or production paths. Otherwise Joel records the disclosed correlation on the receipt before merge." And: "Before placement, record which assignment regime is in force, with evidence. The draft author (Codex/OpenAI) does not place or audit this adoption. The policy assessment and document audit come from a non-OpenAI lane."
- **Reason:** A shared-vendor review is not independent for the changes where independence matters most.

**your-lane-05 — Medium — must-fix**

- **Source:** Draft §3 (third paragraph), against AGENTS.md §3.1 (expiry 2026-11-06, card-charge residual risk).
- **Problem:** "Ordinary overage", "explicitly retained safety stop" and "existing specific cloud-run/IAM restrictions remain in force" are undefined. All §3.1 entries have expired as of today, so those restrictions have no operative text to point to. The card-charge stop is also ambiguous. Nothing here touches the DeepSeek preapproval.
- **Suggested wording:** "For non-standing work, ordinary overage means the same script, model, inputs and request class as approved. A change in any of these needs a new decision. The §3.1 'still not permitted' list (API enablement, IAM, resource creation, secret reads, production writes) carries forward as operator-executed. No billable non-DeepSeek call is authorized until Joel approves it. A charge outside an approved estimate is reported immediately."
- **Reason:** It keeps the owner's overage tolerance while removing guesswork.

**your-lane-06 — Medium — must-fix**

- **Source:** Draft §1, §11 and Adoption Changes (no retained-versus-removed list), against AGENTS.md §3.3, §11.2, §10.3, §10.5, §10.9 and §12.
- **Problem:** Direct push to `develop` and deletion of files outside the agent's worktree appear nowhere in the draft's operator-only class. The adoption file says nothing about the WIP limit of three, status semantics, grooming and stale closure, or the §12 data classes. Silence could be read as repeal.
- **Suggested wording:** Add to the operator-executes class: "direct push to develop or main; force-push; deleting files outside the agent's own worktree." Add to the adoption patch: "Sections not listed as replaced remain in force. List each removed rule explicitly."
- **Reason:** This closes accidental repeal, which is the main completeness risk.

**your-lane-07 — Medium — optional**

- **Source:** Draft §5 and §11 (retention), against AGENTS.md §6 and §12.
- **Problem:** "Earlier raw outputs must not be overwritten" and "preserve… evidence" collide with the no-secrets and no-PII rules. No retention period is stated.
- **Suggested wording:** "Preservation never overrides §6. Evidence found to contain a secret or Sensitive data is quarantined and redacted at Joel's direction, with the redaction recorded."
- **Reason:** Without it, a leak is either preserved or silently destroyed.

**your-lane-08 — Low — optional**

- **Source:** Draft §4 (verified examples), §7 and §12.
- **Problem:** The draft says dynamic results "belong in the matrix", then embeds them in the rulebook. This includes B2's "metadata route passes", test counts and relative links to files outside the repository. Once adopted, point-in-time facts read as binding. A reader could take the B2 line as backup evidence.
- **Suggested wording:** Move §4's examples, §7's profile detail and §12 to a referenced, versioned appendix. Add: "A metadata or connectivity pass is never cited as backup or restore evidence. The B2 endpoint mismatch stays open until Joel dispositions it."
- **Reason:** Rules stay short and evidence stays dated.

## 3. What should remain unchanged

- Codex as coordinator, Cline/DeepSeek as primary, and all DeepSeek API costs preapproved, with no mandatory cap or daily approval.
- Operator-only merges, production, provisioning, IAM/DNS/firewall, secrets, billing, and interactive account grants.
- Scope-specific connection checks, no forced daily login, and the live DR-drill stop.
- A single permission table, a single receipt, and disclosed packaging participation.
- Review of the final commit, with renewal after any new commit.
- No TLS, gate or allowlist bypass, and no silent paid fallback.
- "Financial approval never expands technical permissions."
- Self-reported attribution under the shared token.
- The file-only profile described as task-local, not OS isolation.
- No claim that all routes passed, and no restore claim from the empty B2 prefix.

## 4. Disagreements with the simplification

- Dropping the stale-approval rule and hash-bound issue filing (finding 02) over-simplifies. These cost seconds and are the only post-approval tamper check.
- Moving gate 5 off the local Definition of Done is not a simplification. It is a policy change.
- "Prefer" is too weak for the reviewer vendor on high-risk changes (finding 04).
- "Safe local tool repair" sits in the no-approval class. It is acceptable only if the enumerated examples are the whole list. Manifest additions should be limited to files already within the declared assignment scope.
- I agree with removing per-handoff proposals, duplicate trackers, repeated attestations and mandatory placement agents for routine code.

## 5. Unknowns and limits

- I did not see the companion documents, `adoption-target-baselines.json`, the linked pilot reports or tools, the live board or repository state, or #139's actual activation state.
- I could not check whether the 425 browser tests in the pilots were local or hosted.
- I cannot tell whether other AGENTS.md rules not mentioned in the draft are intended to survive. Finding 06 addresses this.
- Observable model: Claude Sonnet 5.5 (`claude-sonnet-5-5`), Anthropic, via Claude Code. Reasoning effort is not observable to me. I did not verify that against any harness setting.
- This is single-reviewer advisory feedback. It is not independent of the operator's prompt framing, and it is not an audit.
