// #158 / WU-033b (task proposal 033): the explicit, reviewed command that promotes the reference
// catalogue into the database the app uses. Never invoke this from an ingest or enrichment run.
//
//   npx tsx scripts/catalogue/promote-catalogue.ts facts \
//     --wikidata <wikidata.jsonl> --agreement <agreement.jsonl> --review-confirmed true
//   npx tsx scripts/catalogue/promote-catalogue.ts drafts --kind description \
//     --in <drafts.jsonl> [--in <more drafts.jsonl>] --summary <sample-....summary.json> \
//     --review-confirmed true
//
// The database is DB_PATH, or mpgl_app.db in the working directory. Its Catalogue* tables are
// created by src/db.ts when the app starts; corrections can create only their reviewed journal
// inside the atomic apply transaction. The facts and drafts commands never create a table.
// Agents run it only against a dev database and fixtures. Against production it is a production
// database write, reserved to the Principal Operator (AGENTS.md section 3.3).
//
// It prints counts only, never a title, fact or draft.
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  CATALOGUE_KINDS,
  CataloguePromotionError,
  promoteCatalogueDrafts,
  promoteCatalogueFacts,
  type CatalogueKind,
} from "../../src/services/enrichmentPromotion";

export const TABLES = ["CatalogueGames", "CatalogueFacts", "CatalogueDrafts"] as const;
const USAGE =
  "usage: promote-catalogue.ts facts --wikidata <file> --agreement <file> --review-confirmed true\n" +
  "       promote-catalogue.ts drafts --kind <description|friction|genre> --in <file> [--in <file>] " +
  "--summary <file> --review-confirmed true\n" +
  "       promote-catalogue.ts <correct-plan|correct-drill|correct-apply|correct-status|correct-rollback> " +
  "--kind description --review-confirmed true <reviewed correction options; see DOCS/catalogue/PROMOTION.md>";

export function parseArgs(argv: string[]) {
  const [command, ...rest] = argv;
  if (command !== "facts" && command !== "drafts") throw new CataloguePromotionError(USAGE);
  const opts: Record<string, string> = {};
  const inputs: string[] = [];
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i];
    const value = rest[i + 1];
    if (!key?.startsWith("--") || value === undefined || value.startsWith("--"))
      throw new CataloguePromotionError(USAGE);
    if (key === "--in") inputs.push(value);
    else if (key in opts) throw new CataloguePromotionError(`${key} is given twice`);
    else opts[key] = value;
  }
  const allowed =
    command === "facts"
      ? ["--wikidata", "--agreement", "--review-confirmed"]
      : ["--kind", "--summary", "--review-confirmed"];
  for (const k of Object.keys(opts))
    if (!allowed.includes(k))
      throw new CataloguePromotionError(`${k} is not an option of ${command}`);
  if (command === "facts" && inputs.length)
    throw new CataloguePromotionError("--in is not an option of facts");
  if (opts["--review-confirmed"] !== "true")
    throw new CataloguePromotionError("--review-confirmed true is required");
  return { command, opts, inputs };
}

function checkTables(db: DatabaseType) {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  for (const t of TABLES)
    if (!has.get(t))
      throw new CataloguePromotionError(
        `the database has no ${t} table; start the app once so src/db.ts creates it`,
      );
}

export function main(
  argv: string[],
  deps: { openDb?: () => DatabaseType; log?: (line: string) => void; now?: Date } = {},
) {
  const log = deps.log ?? ((line: string) => console.log(line));
  const { command, opts, inputs } = parseArgs(argv);
  const need = (k: string) => {
    const v = opts[k];
    if (!v) throw new CataloguePromotionError(`${k} is required`);
    return v;
  };
  let run: (db: DatabaseType) => unknown;
  if (command === "facts") {
    const wikidataFile = need("--wikidata");
    const agreementFile = need("--agreement");
    run = (db) =>
      promoteCatalogueFacts(db, {
        wikidataFile,
        agreementFile,
        reviewConfirmed: true,
        now: deps.now,
      });
  } else {
    const kind = need("--kind");
    if (!(CATALOGUE_KINDS as readonly string[]).includes(kind))
      throw new CataloguePromotionError(`--kind must be one of ${CATALOGUE_KINDS.join(", ")}`);
    const summaryFile = need("--summary");
    if (!inputs.length) throw new CataloguePromotionError("give at least one --in file");
    run = (db) =>
      promoteCatalogueDrafts(db, {
        kind: kind as CatalogueKind,
        draftFiles: inputs,
        summaryFile,
        reviewConfirmed: true,
        now: deps.now,
      });
  }
  const db =
    deps.openDb?.() ??
    new Database(process.env.DB_PATH || path.resolve(process.cwd(), "mpgl_app.db"), {
      fileMustExist: true,
    });
  try {
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 10000");
    checkTables(db);
    const result = run(db);
    log(JSON.stringify(result));
    return result;
  } finally {
    db.close();
  }
}

// WU-034 corrections use explicit development targets and never import src/db.ts.
import { existsSync, lstatSync, realpathSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  applyDescriptionCorrections,
  buildCorrectionPlan,
  canonicalJson,
  classifyCorrectionState,
  readCorrectionPlan,
  renderCorrectionReceipt,
  rollbackDescriptionCorrections,
  scopeDigest,
  sha256Hex,
  writeCorrectionOutput,
  type CorrectionFiles,
  type CorrectionHashes,
} from "../../src/services/enrichmentPromotion";
const CORRECTION_INPUTS = [
  "corrections",
  "before_images",
  "guards",
  "approval",
  "pilot_approval",
  "approval_export",
] as const;
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
function unsafe(): never {
  throw new CataloguePromotionError("UNSAFE_TARGET");
}
function developmentTargetPath(
  file: string,
  target: string,
  options: { readonly?: boolean; realpathSha256?: string; env?: NodeJS.ProcessEnv } = {},
) {
  const env = options.env ?? process.env;
  if (
    target !== "development" ||
    env.DB_PATH !== undefined ||
    env.NODE_ENV === "production" ||
    !path.isAbsolute(file) ||
    file === ":memory:" ||
    /^file:/i.test(file) ||
    file.includes("?") ||
    file.startsWith("\\\\") ||
    file.startsWith("//")
  )
    unsafe();
  let real: string;
  try {
    real = realpathSync.native(file);
    if (!lstatSync(file).isFile()) unsafe();
  } catch {
    return unsafe();
  }
  if (process.platform === "win32" ? real.toLowerCase() !== file.toLowerCase() : real !== file)
    unsafe();
  if (
    options.realpathSha256 !== undefined &&
    (!/^[0-9a-f]{64}$/.test(options.realpathSha256) || sha256Hex(real) !== options.realpathSha256)
  )
    unsafe();
  return real;
}
export function openDevelopmentTarget(
  file: string,
  target: string,
  options: { readonly?: boolean; realpathSha256?: string; env?: NodeJS.ProcessEnv } = {},
) {
  const real = developmentTargetPath(file, target, options);
  try {
    const db = new Database(file, { fileMustExist: true, readonly: options.readonly ?? false });
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 10000");
    return { db, realpath: real };
  } catch {
    return unsafe();
  }
}
export async function correctionMain(
  argv: string[],
  deps: {
    log?: (line: string) => void;
    error?: (line: string) => void;
    env?: NodeJS.ProcessEnv;
    now?: Date;
  } = {},
) {
  const log = deps.log ?? console.log,
    error = deps.error ?? console.error;
  const [command, ...rest] = argv;
  if (
    ![
      "correct-plan",
      "correct-drill",
      "correct-apply",
      "correct-status",
      "correct-rollback",
    ].includes(command)
  )
    throw new CataloguePromotionError("INPUT_SHAPE command");
  const opts: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i],
      v = rest[i + 1];
    if (!k?.startsWith("--") || !v || v.startsWith("--") || k in opts)
      throw new CataloguePromotionError("INPUT_SHAPE option");
    opts[k] = v;
  }
  const fileFlags = CORRECTION_INPUTS.map((n) => `--${n.replace(/_/g, "-")}`);
  const common = [...fileFlags, "--kind", "--review-confirmed"];
  const byCommand: Record<string, string[]> = {
    "correct-plan": [
      ...fileFlags.map((f) => `${f}-sha256`),
      "--expect-count",
      "--db",
      "--target",
      "--out",
    ],
    "correct-drill": ["--plan", "--plan-sha256", "--source-db", "--work-dir", "--accepted-by"],
    "correct-apply": [
      "--plan",
      "--plan-sha256",
      "--db",
      "--target",
      "--backup-dir",
      "--accepted-by",
      "--receipt-out",
    ],
    "correct-status": ["--plan", "--plan-sha256", "--db", "--target", "--receipt-out"],
    "correct-rollback": [
      "--plan",
      "--plan-sha256",
      "--db",
      "--target",
      "--backup-dir",
      "--accepted-by",
      "--receipt-out",
      "--apply-batch",
      "--reason",
    ],
  };
  if (Object.keys(opts).some((k) => ![...common, ...byCommand[command]].includes(k)))
    throw new CataloguePromotionError("INPUT_SHAPE option");
  const need = (key: string) => {
    if (!opts[key])
      throw new CataloguePromotionError(
        key === "--target" ? "UNSAFE_TARGET" : "INPUT_SHAPE required",
      );
    return opts[key];
  };
  if (need("--kind") !== "description" || need("--review-confirmed") !== "true")
    throw new CataloguePromotionError("INPUT_SHAPE review");
  const files = Object.fromEntries(
    CORRECTION_INPUTS.map((n, i) => [n, need(fileFlags[i])]),
  ) as CorrectionFiles;
  if (command === "correct-plan") {
    const hashes = Object.fromEntries(
      CORRECTION_INPUTS.map((n, i) => [n, need(`${fileFlags[i]}-sha256`)]),
    ) as CorrectionHashes;
    if (need("--expect-count") !== "66") throw new CataloguePromotionError("COUNT_MISMATCH");
    const opened = openDevelopmentTarget(need("--db"), need("--target"), {
      readonly: true,
      env: deps.env,
    });
    try {
      const bundle = buildCorrectionPlan(opened.db, files, hashes, opened.realpath);
      writeCorrectionOutput(need("--out"), canonicalJson(bundle.plan) + "\n");
      log(JSON.stringify({ state: "READY", targets: 66, plan_sha256: bundle.planSha256 }));
      return bundle;
    } finally {
      opened.db.close();
    }
  }
  // The file and explicit path guard is checked before opening SQLite; plan integrity follows.
  developmentTargetPath(
    command === "correct-drill" ? need("--source-db") : need("--db"),
    command === "correct-drill" ? "development" : need("--target"),
    { env: deps.env },
  );
  const bundle = readCorrectionPlan(need("--plan"), need("--plan-sha256"), files);
  if (command === "correct-drill") {
    const source = need("--source-db"),
      work = need("--work-dir");
    const opened = openDevelopmentTarget(source, "development", {
      readonly: true,
      env: deps.env,
      realpathSha256: bundle.plan.observed.db_realpath_sha256,
    });
    try {
      if (
        !path.isAbsolute(work) ||
        !existsSync(work) ||
        !lstatSync(work).isDirectory() ||
        readdirSync(work).length
      )
        unsafe();
      const realWork = realpathSync.native(work);
      const relative = path.relative(realpathSync.native(REPO_ROOT), realWork);
      if (
        !relative ||
        (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
      )
        unsafe();
      const snapshot = () => ({
        main: sha256Hex(readFileSync(source)),
        wal: existsSync(`${source}-wal`) ? sha256Hex(readFileSync(`${source}-wal`)) : null,
        scope: scopeDigest(
          opened.db,
          bundle.plan.static.targets.map((t) => t.qid),
        ).full_sha256,
      });
      const before = snapshot();
      if (before.scope !== bundle.plan.observed.scope.full_sha256)
        throw new CataloguePromotionError("SCOPE_DRIFT");
      const copy = path.join(realWork, "A.sqlite");
      await opened.db.backup(copy);
      const db = new Database(copy, { fileMustExist: true });
      db.pragma("foreign_keys = ON");
      db.pragma("busy_timeout = 10000");
      const steps: string[] = [];
      try {
        if (
          scopeDigest(
            db,
            bundle.plan.static.targets.map((t) => t.qid),
          ).full_sha256 !== before.scope
        )
          throw new CataloguePromotionError("SCOPE_DRIFT");
        const state = (expected: string) => {
          if (classifyCorrectionState(db, bundle).state !== expected)
            throw new CataloguePromotionError("JOURNAL_INCONSISTENT");
          steps.push(expected);
        };
        state("READY");
        const writeOptions = {
          dbPath: copy,
          backupDir: realWork,
          repoRoot: REPO_ROOT,
          acceptedBy: need("--accepted-by"),
        };
        const applied = await applyDescriptionCorrections(db, bundle, writeOptions);
        steps.push("APPLIED");
        if (!(await applyDescriptionCorrections(db, bundle, writeOptions)).replay)
          throw new CataloguePromotionError("JOURNAL_INCONSISTENT");
        steps.push("APPLY_NOOP");
        state("APPLIED");
        const rollbackOptions = {
          ...writeOptions,
          applyBatch: applied.batchId,
          reason: "Disposable correction drill",
        };
        await rollbackDescriptionCorrections(db, bundle, rollbackOptions);
        steps.push("ROLLED_BACK");
        if (!(await rollbackDescriptionCorrections(db, bundle, rollbackOptions)).replay)
          throw new CataloguePromotionError("JOURNAL_INCONSISTENT");
        steps.push("ROLLBACK_NOOP");
        state("ROLLED_BACK");
        let refused = false;
        try {
          await applyDescriptionCorrections(db, bundle, writeOptions);
        } catch (e) {
          if ((e as Error).message === "ROLLED_BACK") refused = true;
          else throw e;
        }
        if (!refused) throw new CataloguePromotionError("JOURNAL_INCONSISTENT");
        steps.push("REAPPLY_REFUSED");
        if (
          scopeDigest(
            db,
            bundle.plan.static.targets.map((t) => t.qid),
          ).excl_sha256 !== bundle.plan.observed.scope.excl_sha256
        )
          throw new CataloguePromotionError("SCOPE_DRIFT");
      } finally {
        db.close();
      }
      if (canonicalJson(snapshot()) !== canonicalJson(before))
        throw new CataloguePromotionError("DRILL_SOURCE_CHANGED");
      const report = {
        contract: "mgpl-description-correction-drill/2",
        plan_sha256: bundle.planSha256,
        targets: 66,
        steps,
        source_before: before,
        source_after: snapshot(),
      };
      writeCorrectionOutput(path.join(realWork, "drill-report.json"), canonicalJson(report) + "\n");
      log(
        JSON.stringify({
          state: "DRILL_PASSED",
          targets: 66,
          report_sha256: sha256Hex(canonicalJson(report) + "\n"),
        }),
      );
      return report;
    } finally {
      opened.db.close();
    }
  }
  const opened = openDevelopmentTarget(need("--db"), need("--target"), {
    readonly: command === "correct-status",
    env: deps.env,
    realpathSha256: bundle.plan.observed.db_realpath_sha256,
  });
  try {
    if (command === "correct-status") {
      const status = classifyCorrectionState(opened.db, bundle);
      if (opts["--receipt-out"]) {
        const batch = status.rollback ?? status.apply;
        if (!batch || !["APPLIED", "ROLLED_BACK"].includes(status.state))
          throw new CataloguePromotionError(status.state);
        writeCorrectionOutput(
          opts["--receipt-out"],
          renderCorrectionReceipt(opened.db, batch.batch_id as string),
          true,
        );
      }
      log(JSON.stringify({ state: status.state, targets: 66, guards_match: status.guards_match }));
      return status;
    }
    const options = {
      dbPath: need("--db"),
      backupDir: need("--backup-dir"),
      repoRoot: REPO_ROOT,
      acceptedBy: need("--accepted-by"),
      now: deps.now,
    };
    const receiptOut = need("--receipt-out");
    const result =
      command === "correct-apply"
        ? await applyDescriptionCorrections(opened.db, bundle, options)
        : await rollbackDescriptionCorrections(opened.db, bundle, {
            ...options,
            applyBatch: need("--apply-batch"),
            reason: need("--reason"),
          });
    try {
      writeCorrectionOutput(receiptOut, renderCorrectionReceipt(opened.db, result.batchId), true);
    } catch (e) {
      error(
        `committed batch ${result.batchId}; receipt not written; run correct-status --receipt-out`,
      );
      throw e;
    }
    log(
      JSON.stringify({
        state: command === "correct-apply" ? "APPLIED" : "ROLLED_BACK",
        targets: 66,
        batch_id: result.batchId,
        replay: result.replay,
      }),
    );
    return result;
  } finally {
    opened.db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  Promise.resolve()
    .then(() => (argv[0]?.startsWith("correct-") ? correctionMain(argv) : main(argv)))
    .catch((e) => {
      console.error(
        e instanceof CataloguePromotionError
          ? e.message
          : "promotion failed; inspect status before retrying",
      );
      process.exitCode = 1;
    });
}
