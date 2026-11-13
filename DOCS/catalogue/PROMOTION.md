# Catalogue promotion: from the files into the database

_Added by WU-033b (#158, task proposal 033). `SOURCES.md` describes where the catalogue's data comes from; this file describes how it enters the database the app uses._

The catalogue's files (`data/catalogue/` and the drafts folder) are never read by the app. A reviewed command copies them into three tables that `src/db.ts` creates. They are separate from the app's own `AppGames` rows and from all user state. Nothing links a catalogue game to an `AppGames` row yet, and no screen shows catalogue data.

## The tables

| Table             | Key            | Holds                                                                                                                                                                                                                                                         |
| ----------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CatalogueGames`  | `qid`          | every Wikidata item: its label, the Steam app the agreement step compared, and the Wikidata revision link                                                                                                                                                     |
| `CatalogueFacts`  | `qid`, `field` | the fields Wikidata and Steam `agree` on, with the basis of the agreement and both source links. Nothing else: `partial`, `conflict`, `distinct`, `single` and `none` fields stay out                                                                         |
| `CatalogueDrafts` | `qid`, `kind`  | one model draft per game and kind (`description`, `friction`, `genre`), labelled `generated`, with its source links, model, prompt version, run and attempt, the hash of the text a reviewer would check, and the accepted sample check it was promoted under |

The database refuses a draft row whose label is not `generated`, an unknown kind, a malformed QID, and any row whose game is not in `CatalogueGames`.

## The command

`scripts/catalogue/promote-catalogue.ts`, run with `npx tsx`. The `facts` and `drafts` modes work on `DB_PATH` (or `mpgl_app.db`), never create a table, and print counts only. The `correct-*` modes require an explicit development path and may create their reviewed journal atomically, as described below.

1. **`facts --wikidata <wikidata.jsonl> --agreement <agreement.jsonl> --review-confirmed true`** loads the games, then replaces each compared game's facts. Games and facts that are not in the files are left as they are.
2. **`drafts --kind <kind> --in <drafts> [--in <more drafts>] --summary <sample-....summary.json> --review-confirmed true`** loads each game's latest `ok` draft. It refuses unless:
   - the sample-check summary is for this kind, is complete, has 100 rows and at most 3 `wrong`, and carries the operator's `accepted_by` and `accepted_at`;
   - the sheet and meta file beside it are the ones scored, by SHA-256;
   - the meta file holds exactly 100 distinct drawn rows, the sheet holds those rows with the drawn games and drafts, and the verdicts counted from the sheet equal the summary's counts (so editing the summary's counts alone does not change the outcome);
   - the `--in` files are exactly the files the sample was drawn from, in the same order, by name and SHA-256;
   - every sampled draft is still its game's latest `ok` draft, with the text that was checked;
   - every drafted game is already in `CatalogueGames` (run `facts` first).

   A game whose latest record is `rejected`, `insufficient` or `failed` gets no draft, and a draft of that kind promoted earlier is withdrawn.

Every input is read and checked before the first write, and each step is one transaction, so a refusal changes nothing. Every stored link must be `https` on the host for its source: `www.wikidata.org`, `store.steampowered.com` or `en.wikipedia.org`.

**Steam's facts win.** A friction draft's `save_system` becomes `save_anywhere` where Steam lists "Save Anytime" (category 79). The drafted value is kept beside it in `overrides`, and the row's text hash stays that of the draft as checked. Steam not listing a category changes nothing. A "Save Anytime" fact without its Steam link is refused.

## Who runs it

The sample-check files are a record of the operator's review, and an operator can write them. The checks tie a promotion to that record; they are not a control by themselves, as the note on the AI-014 marker in `src/services/enrichmentPromotion.ts` already says of its own marker.

Agents run the command only against a dev database and fixtures. Against production it is a production database write, reserved to the Principal Operator (AGENTS.md section 3.3).

## WU-034 controlled description corrections

The `correct-*` commands in `scripts/catalogue/promote-catalogue.ts` implement the
reviewed `mgpl-description-correction/2` contract for exactly 66 approved revisions.
They never call an enrichment provider. The 4 holds, 66 retentions, other draft
kinds, user state and embedding vectors remain outside the write set. Each target
changes only `value` and `text_sha256`; original generation, promotion and sample
metadata stays historical. Separate append-only acceptance records always state
`factual_certification = 'none'`. Acceptance does not certify factual accuracy.

Every command requires `--kind description --review-confirmed true`. Invoke these
commands without Doppler: `DB_PATH` must be unset and `NODE_ENV` must differ from
`production`. An explicit absolute canonical existing file path and literal
`--target development` are required. Plan/status use read-only SQLite connections
and refuse if a read-only open is unavailable. No command imports the app database
module or initializes an application database.

The six reviewed inputs are `--corrections`, `--before-images`, `--guards`,
`--approval`, `--pilot-approval` and `--approval-export`. Each argument names a JSON
file. Plan creation also requires the corresponding `--NAME-sha256` flags and
`--expect-count 66`. Only the approved input bytes and recorded content approvals
are eligible. Titles are input validation fields and never appear in plans,
receipts or command output.

1. Create a fresh plan using `correct-plan`, the six files/hashes, `--db ABS`,
   `--target development` and `--out NEWFILE`. Record the plan SHA-256. The plan
   binds target full-row hashes, old/new text hashes, all untouched guard hashes,
   approval references, the target realpath hash and the entire supported DB scope.
2. Run `correct-drill` with the six files, `--plan FILE --plan-sha256 HASH`,
   `--source-db ABS`, `--work-dir ABS_EMPTY_OUTSIDE_REPO` and
   `--accepted-by "Principal Operator"`. The drill creates `A.sqlite`, runs apply,
   replay, status, rollback, rollback replay and re-apply refusal, and writes
   `drill-report.json`. It verifies the source main-file hash, WAL state and scope
   are unchanged. Drill files contain user data; their deletion belongs to the
   operator.
3. After all prerequisites below hold, run `correct-apply` with the six files,
   `--plan FILE --plan-sha256 HASH`, `--db ABS --target development`,
   `--backup-dir ABS_OUTSIDE_REPO`, `--accepted-by "Principal Operator"` and
   `--receipt-out FILE`.
4. Read state with `correct-status`, the six files, plan/hash and explicit dev
   target. `--receipt-out FILE` reconstructs the authoritative journal receipt.
   Repeating apply on `APPLIED` is a verified no-op with no new backup or DB write.
5. If recovery is required, `correct-rollback` additionally takes
   `--apply-batch UUID --reason TEXT`, backup directory, accepted identity and
   receipt output. It restores only the 66 value/hash pairs, appending provenance.
   It refuses later target edits or guard drift; unrelated later dev writes are
   preserved. Rollback replay is a no-op. Apply after rollback is refused.

Keep the dev server stopped from plan through apply: first apply requires live DB
scope = backup scope = plan scope inside the immediate transaction. Any intervening
DB write requires a new plan and drill. Backups use SQLite's online backup API,
exclusive new filenames, integrity checking and stable file hashes. A full-row
check inside the lock precedes each value/hash CAS. Journal DDL, all 66 updates and
all revision records commit together or roll back together.

The scope digest reads the real SQLite inventory, hashes raw TEXT/BLOB bytes,
integer decimals and float64 bit patterns, and includes internal sequence/statistics
data. It excludes the schema catalogue as table data, represents schema through a
rootpage-free projection, and excludes only the two independently verified journal
tables and their schema objects. Supported FTS/rtree modules are covered through
shadow tables; unknown modules/internal tables refuse safely.

Embedding vectors are never updated or relabeled. Existing description embeddings
become stale through the unchanged similarity reader's source-hash check after
apply, and become fresh again after rollback. A target vector already bound to a
hash other than the approved old text refuses the apply.

The journal is authoritative. Receipts contain hashes, counts, metadata and backup
basenames; they exclude description text, titles and full paths. A receipt-write
failure after commit exits 1 and prints the committed batch ID. Recover with
`correct-status --receipt-out NEWFILE` or apply replay. An existing receipt with
identical bytes is accepted; differing bytes refuse `RECEIPT_MISMATCH`.

Before real dev apply, the exact WUD must have independent acceptance, the refreshed
feature-branch implementation must pass the full local gate chain and serial
Playwright, independent Role 17 review must identify the identical PR head with all
blocking findings resolved, and a fresh plan and successful drill from that head
must have recorded hashes. Any new commit stales that gate/review/plan/drill set.
The content approval already recorded for WU-034 is retained.

The shared journal DDL is registered in `src/db.ts` after `CatalogueEmbeddings`.
A future operator promotion to production makes `initDb()` create the empty journal;
that additive deploy-time schema change requires the operator's production decision.
Code reversal leaves inert tables in place. Dropping provenance or restoring an
entire backup is an operator-only last resort and can lose subsequent writes.
Production writes and merges remain reserved to the Principal Operator.
