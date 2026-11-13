**REVISE BEFORE ADOPTION.** The package is suitable for policy review and substantially simplifies routine work while preserving operator authority. Several boundaries need clearer wording before adoption. The absence of adoption, placement or executed gates is **not** a draft defect: the integration plan correctly requires those steps.

This is advisory Codex feedback on a Codex-authored draft. It is not independent assessment or adoption approval.

References: **Draft** = `MGPL-SIMPLIFIED-RULEBOOK-DRAFT.md`; **Integration** = `MGPL-RULEBOOK-ADOPTION-CHANGES-20261110.md`; **Summary** = `MGPL-RULEBOOK-REVIEW-SUMMARY-20261110.md`; **Comparison** = the supplied `AGENTS.md` snapshot.

1. **codex-01 — High — Must fix: reconcile local and hosted browser requirements.**  
   **Sources:** Draft §§6 steps 7–9, 9; Integration “Required replacements,” §§4–5 row, and acceptance criterion 4; Comparison §4 gate 5.  
   **Problem:** Integration promises to preserve technical gate commands and detection rules, while Draft §9 describes Playwright as “CI-owned” and omits the comparison snapshot’s mandatory local `npx playwright test --workers=1`. This leaves two plausible interpretations of the required validation chain.  
   **Suggested wording:** “The adoption patch explicitly identifies whether local serial Playwright remains required. Unless its replacement is separately approved in that patch, retain `npx playwright test --workers=1` alongside required hosted checks. Hosted change detection does not itself waive a local requirement.”  
   **Reason:** This is a proposed-policy inconsistency, not a finding that any unexecuted gate failed.

2. **codex-02 — High — Must fix: define the receipt-only/formal-spec boundary.**  
   **Sources:** Draft §§1, 5, 8; Integration acceptance criterion 3.  
   **Problem:** “Small task,” “small routine task” and “task classes expressly requiring” formal specifications are not defined. Replacing the detailed role tables without a surviving classification rule could let materially similar work receive different specification, provenance and audit treatment. The integration criterion says the boundary must be explicit; the draft does not yet supply it.  
   **Suggested wording:** “The canonical rules enumerate receipt-only and formal-spec task classes. Before dispatch, the receipt records the applicable class and controlling rule. A small file count or short estimated duration does not waive a formal-spec trigger. Resolve an unclassified task once before implementation; do not require repeated classification approval.”  
   **Reason:** This preserves proportionate administration without making specification/vendor separation discretionary.

3. **codex-03 — High — Must fix: distinguish code-review eligibility from governance-audit independence.**  
   **Sources:** Draft §§2, 8, 13; Integration “Required replacements,” §14 row, and acceptance criterion 7; Comparison §14.4.  
   **Problem:** Draft §8 defines participant exclusions for code review and merely _prefers_ another upstream provider. It then requires independent policy/control assessment without stating the replacement eligibility rules for that assessment or document audit. Removing the old matrix could therefore leave “independent” underdefined after adoption.  
   **Suggested wording:** “Code review and governance/document audit have separately stated eligibility rules. For governance assessment, record content authorship, upstream provider/model family, placement participation and any permitted operator-recorded exception. Same-provider advisory feedback is labeled correlated and does not satisfy an independent-assessment requirement. This adoption uses the verified effective transition rules.”  
   **Reason:** A separate CLI session is not sufficient independence evidence. This need not impose universal cross-provider code review.

4. **codex-04 — Medium — Must fix: separate proposed control patches from operational control changes.**  
   **Sources:** Draft §1 authority table and safe-repair paragraphs; §11 control-change paragraph; Integration “Required replacements,” §§6.1/8/11 row.  
   **Problem:** “Security-control changes” are operator-executed, but a named control-change objective also appears to allow agent work after approval and assessment. The intended distinction between preparing source changes and applying operational settings is inferable, rather than explicit. Trust-store alterations are similarly outside routine repair without a clear execution classification.  
   **Suggested wording:** “Agents may author and test explicitly approved source-control patches in isolated development environments. Joel alone applies operational IAM, DNS, firewall, trust-store and production security-setting changes. Source changes to gate or enforcement logic require named scope, independent assessment and validation before adoption; they cannot be used to bypass the currently blocking control.”  
   **Reason:** This protects reserved authority while permitting legitimate engineering work without repeated interpretation.

5. **codex-05 — Medium — Must fix: complete the board-action mapping.**  
   **Sources:** Draft §1 administrative-action row and §11 issue/board paragraph; Integration “Required replacements,” §§7/10/15 row; Comparison §§10.3–10.8.  
   **Problem:** “Issue/board administrative changes” could require approval even for routine progress reporting. Conversely, the explicit retained-decision list omits `Backlog` and `Ready`. The integration plan also leaves unclear which existing transition, deduplication, WIP and trial-automation provisions survive. This risks either restoring operator bottlenecks or unintentionally dropping controls.  
   **Suggested wording:** “Joel decides queue admission and acceptance, including Backlog/Ready and Done. Assigned agents may update In progress, Blocked and Needs validation within their work. Filing and other administrative execution require the specified approval. The adoption patch explicitly retains, replaces or retires existing WIP, duplicate-search and automation rules.”  
   **Reason:** The owner should make these choices once. The new policy should not depend on residual restrictions scattered through old §10.

6. **codex-06 — Medium — Must fix: qualify automatic capture and preservation.**  
   **Sources:** Draft §1 credential safeguards; §5 automatic capture and immutable raw evidence; §11 retention.  
   **Problem:** Automatic assignment/invocation/response capture and preservation of earlier raw output have no explicit exception for accidental credentials or restricted data. The disclosure prohibition points in the right direction, but incident handling and retention precedence remain unspecified. “Verified archive” also needs a basic verification definition.  
   **Suggested wording:** “Capture only approved, classified inputs and sanitized invocation metadata; exclude credential-bearing arguments and environment values. On accidental restricted-data capture, stop further propagation and request Joel’s incident disposition; preservation rules do not require reproducing or broadly archiving secret values. Before approved cleanup, verify archive completeness, access restrictions and readability against its manifest. Joel selects retention periods.”  
   **Reason:** Evidence preservation should support accountability without making unsafe raw capture permanent or requiring indefinite retention of everything.

7. **codex-07 — Low — Optional: give recurring control failures a terminal disposition.**  
   **Sources:** Draft §10; Summary “What changes.”  
   **Problem:** Two recurring process/control stops trigger diagnosis and corrected preflight, which is preferable to treating every harness failure as a model defect. However, repeated diagnosis/preflight cycles have no explicit endpoint.  
   **Suggested wording:** “After corrected preflight, recurrence of the same unresolved control failure suspends dependent dispatch until evidence establishes a remedy or Joel dispositions the route. Continue unaffected work and preserve attempts; do not repeat a full coding run against an unchanged failure.”  
   **Reason:** This limits unproductive retries without introducing mandatory DeepSeek financial caps, daily spending approval or a blanket shutdown.

**What should remain unchanged:** Codex coordination; DeepSeek as Cline’s primary route with standing approval for all DeepSeek API costs; task-fit routing without compulsory cheaper-lane exhaustion; operator control of subscriptions, final billing, merges, production, secrets and protected decisions; bounded worker permissions; capability-specific readiness; no silent provider substitution; final-head review and evidence; and truthful prospective adoption. The B2 wording correctly distinguishes a successful metadata route, an unresolved configuration mismatch and an empty tested prefix from recovery evidence.

**Disagreements with simplification:** I disagree with replacing detailed eligibility rules using lane names alone, treating “one reviewer” as sufficient without task-specific eligibility, or using one receipt as a reason to discard necessary evidence. Consolidate authority and repeated records, but retain precise specification/audit triggers, security boundaries and incident handling. The draft already avoids several of these mistakes; the revisions above make that protection explicit. I do **not** recommend reinstating routine subscription attestations, mandatory DeepSeek caps or daily cost approval.

**Unknowns and limits:** I read all four supplied snapshots in full. I did not access linked reports, baseline indexes, rosters, accounts or repository state. Consequently, the reported pilot results, loaded controls, billing configuration, current activation status and effective transition assignments remain unverified here. No conclusion follows that every route passed, that an empty B2 prefix contains a backup, or that metadata access proves recoverability.

Session identity supplied here is Codex/OpenAI, described as based on GPT-6. The exact backend model identifier and configured effort are not exposed. No commands, gates, browsing, delegation, account access or file changes were performed.
