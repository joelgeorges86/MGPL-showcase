# Definition of Done (DoD) & Quality Gate SOP

**Status:** CLI adoption companion; proposed until the operator adoption and merge in AGENTS.md §16.
**Owner:** Joel Georges.

Canonical permissions, lanes, spending, review separation and adoption are in [AGENTS.md](../AGENTS.md). This companion grants no additional authority. After activation, its previous policy is [historical evidence](../DOCS/governance/history/pre-cli-adoption-2026-11-10/.clinerules/04-definition-of-done.md.source), not a competing rule. Before activation, the base revision and direct operator instructions govern.

Use the canonical local helper and §4 hosted result; the helper excludes Playwright by design. Hosted shards retain one worker and seeded isolation; actual workflow detection controls eligibility to skip. Optional targeted browser diagnosis does not replace hosted checks. New user-facing flows require specs. No gate code or detector changes are made here.

## State Persistence Contract (Chapter 22.6 / Appendix D.4)

Any new SQLite persistence table (e.g. AppGameTags, AppGameNotes, AppPriceAlerts, AppWishlist, AppRetroTracking) MUST be registered in `src/routes/state.ts` for JSON backup export/import round-tripping. A migration is incomplete until backup and restore behavior has been verified via `PRAGMA table_info(table_name)` and foreign key integrity checks.
