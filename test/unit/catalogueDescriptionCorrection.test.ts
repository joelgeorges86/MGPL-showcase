// WU-034 correction contract: invented fixture data only; no app DB import.
import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { symlinkSync } from "node:fs";
import { findSimilarCatalogueGames, textFor } from "../../src/services/catalogueSimilarity";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CATALOGUE_DESCRIPTION_REVISION_DDL } from "../../src/catalogueRevisionSchema";
import {
  applyDescriptionCorrections,
  backupTarget,
  buildCorrectionPlan,
  canonicalJson,
  CATALOGUE_DRAFT_COLUMNS,
  classifyCorrectionState,
  draftRowDigest,
  readCorrectionPlan,
  renderCorrectionReceipt,
  rollbackDescriptionCorrections,
  scopeDigest,
  sha256Hex,
  verifyCorrectionSchema,
  type CorrectionFiles,
  type CorrectionHashes,
} from "../../src/services/enrichmentPromotion";
import { correctionMain, openDevelopmentTarget } from "../../scripts/catalogue/promote-catalogue";
const roots: string[] = [];
const handles: Database.Database[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (handles.length) {
    const d = handles.pop()!;
    if (d.open) d.close();
  }
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});
const temporary = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mgpl-correction-"));
  roots.push(root);
  return root;
};
const source = readFileSync(path.join(process.cwd(), "src/db.ts"), "utf8");
const ddl = (name: string) =>
  source.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n    \\);`))![0];
const makeRow = (qid: string, kind = "description") => ({
  qid,
  kind,
  value: JSON.stringify({ description: `Old synthetic description ${qid}` }),
  label: "generated",
  sourced: null,
  overrides: null,
  text_sha256: sha256Hex(`Old synthetic description ${qid}`),
  links: "[]",
  model: "fixture",
  prompt_version: "fixture",
  run_id: null,
  attempt_id: null,
  drafted_at: "2026-01-01T00:00:00.000Z",
  sample_summary_sha256: "1".repeat(64),
  sample_seed: "1",
  accepted_by: "Fixture",
  promoted_at: "2026-01-01T00:00:00.000Z",
});
function fixture(embeddings = true) {
  const root = temporary(),
    dbPath = path.join(root, "source.sqlite"),
    db = new Database(dbPath);
  handles.push(db);
  db.pragma("foreign_keys = ON");
  db.exec(
    ["CatalogueGames", "CatalogueDrafts", ...(embeddings ? ["CatalogueEmbeddings"] : [])]
      .map(ddl)
      .join("\n"),
  );
  db.exec(
    "CREATE TABLE AppGames(id INTEGER PRIMARY KEY, value TEXT); INSERT INTO AppGames VALUES(1,'fixture'); CREATE TABLE AutoSeq(id INTEGER PRIMARY KEY AUTOINCREMENT,x TEXT); INSERT INTO AutoSeq(x) VALUES('fixture');",
  );
  const insertGame = db.prepare(
    "INSERT INTO CatalogueGames (qid,title,wikidata_url,loaded_at) VALUES (?,?,?,?)",
  );
  const rows = Array.from({ length: 136 }, (_, i) => makeRow(`Q${i + 1}`));
  for (const row of rows) {
    insertGame.run(
      row.qid,
      `Invented title ${row.qid}`,
      `https://www.wikidata.org/wiki/${row.qid}`,
      "2026-01-01T00:00:00.000Z",
    );
    db.prepare(
      `INSERT INTO CatalogueDrafts (${CATALOGUE_DRAFT_COLUMNS.join(",")}) VALUES (${CATALOGUE_DRAFT_COLUMNS.map(() => "?").join(",")})`,
    ).run(...CATALOGUE_DRAFT_COLUMNS.map((k) => row[k]));
  }
  for (const kind of ["friction", "genre"]) {
    const row = makeRow("Q1", kind);
    db.prepare(
      `INSERT INTO CatalogueDrafts (${CATALOGUE_DRAFT_COLUMNS.join(",")}) VALUES (${CATALOGUE_DRAFT_COLUMNS.map(() => "?").join(",")})`,
    ).run(...CATALOGUE_DRAFT_COLUMNS.map((k) => row[k]));
  }
  db.exec("ANALYZE");
  const holds = rows.slice(132).map((r) => ({ qid: r.qid, title: "Held invented" }));
  const records = rows.slice(0, 66).map((row, i) => ({
    qid: row.qid,
    title: `Invented title ${row.qid}`,
    expected_description_sha256: row.text_sha256,
    expected_full_row_sha256: draftRowDigest(row),
    approved_description: `Approved invented description ${row.qid}`,
    approved_description_sha256: sha256Hex(`Approved invented description ${row.qid}`),
    before_image_file: "ignored",
    approval_file: i < 64 ? "OPERATOR-APPROVAL-20261023.json" : "batch-01/OPERATOR-APPROVAL.json",
  }));
  const data: Record<string, any> = {
    before_images: { status: "fixture", rows: rows.slice(0, 66) },
    guards: {
      status: "fixture",
      rows: rows.slice(66).map((r, i) => ({
        group: i < 66 ? "retentions" : "holds",
        qid: r.qid,
        row_present: true,
        row_digest_sha256: draftRowDigest(r),
      })),
    },
    approval: {
      status: "fixture",
      recorded_at_utc: "fixture",
      authority: "fixture",
      operator_message: "fixture",
      approval_scope: "fixture",
      final_recommendations_sha256: "2".repeat(64),
      final_report_sha256: "3".repeat(64),
      prior_pilot_approval_file: "fixture",
      approved_new_qids: records.slice(0, 64).map((r) => r.qid),
      approved_new_revisions: 64,
      approved_new_retentions: 66,
      holds,
      catalogue_writeback: true,
      reviewed_artifact_integrity_matches: 1,
    },
    pilot_approval: {
      status: "fixture",
      evidence: "fixture",
      operator_message: "fixture",
      approved_qids: ["Q65", "Q66"],
      approved_recommendations_sha256: "4".repeat(64),
      catalogue_writeback: true,
    },
    approval_export: {
      status: "fixture",
      source_recommendations_sha256: "2".repeat(64),
      approval_file: "fixture",
      revisions: records.map((r) => ({
        qid: r.qid,
        title: r.title,
        original_description_sha256: r.expected_description_sha256,
        approved_description: r.approved_description,
        approved_description_sha256: r.approved_description_sha256,
        approval_file: r.approval_file,
        applied: false,
      })),
      retentions: rows.slice(66, 132).map((r) => ({
        qid: r.qid,
        title: "Retained invented",
        approved_description_sha256: r.text_sha256,
      })),
      holds,
      catalogue_writeback: true,
    },
  };
  data.corrections = {
    status: "fixture",
    database: "ignored",
    approval_export_sha256: "",
    target_count: 66,
    records,
    untouched_guards: "ignored",
    hold_qids: holds.map((r) => r.qid),
    applied: false,
  };
  const files = {} as CorrectionFiles,
    hashes = {} as CorrectionHashes;
  function save() {
    data.corrections.approval_export_sha256 = sha256Hex(JSON.stringify(data.approval_export));
    for (const n of Object.keys(data) as (keyof CorrectionFiles)[]) {
      files[n] = path.join(root, `${n}.json`);
      writeFileSync(files[n], JSON.stringify(data[n]));
      hashes[n] = sha256Hex(readFileSync(files[n]));
    }
  }
  save();
  const plan = () => buildCorrectionPlan(db, files, hashes, dbPath);
  const bundle = plan();
  const planFile = path.join(root, "plan.json");
  writeFileSync(planFile, canonicalJson(bundle.plan) + "\n");
  const options = {
    dbPath,
    backupDir: root,
    repoRoot: process.cwd(),
    acceptedBy: "Principal Operator",
  };
  const args = (command: string, extra: string[] = []) => [
    command,
    "--kind",
    "description",
    "--review-confirmed",
    "true",
    ...Object.entries(files).flatMap(([k, v]) => [`--${k.replace(/_/g, "-")}`, v]),
    "--plan",
    planFile,
    "--plan-sha256",
    bundle.planSha256,
    ...extra,
  ];
  return { root, dbPath, db, data, files, hashes, save, plan, bundle, planFile, options, args };
}
describe("WU-034 description corrections", () => {
  it("T1 T9 T11 T12 T14 T26 T27 atomic apply, exact replay and rollback preserve excluded scope", async () => {
    const f = fixture();
    const before = scopeDigest(
      f.db,
      f.bundle.plan.static.targets.map((t) => t.qid),
    );
    expect(verifyCorrectionSchema(f.db)).toBe("absent");
    const applied = await applyDescriptionCorrections(f.db, f.bundle, f.options);
    expect(classifyCorrectionState(f.db, f.bundle).state).toBe("APPLIED");
    expect(verifyCorrectionSchema(f.db)).toBe("exact");
    expect(
      scopeDigest(
        f.db,
        f.bundle.plan.static.targets.map((t) => t.qid),
      ).excl_sha256,
    ).toBe(before.excl_sha256);
    const receipt = renderCorrectionReceipt(f.db, applied.batchId);
    const files = readdirSync(f.root);
    const changes = f.db.prepare("SELECT total_changes() AS n").get();
    expect((await applyDescriptionCorrections(f.db, f.bundle, f.options)).replay).toBe(true);
    expect(f.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
    expect(readdirSync(f.root)).toEqual(files);
    expect(renderCorrectionReceipt(f.db, applied.batchId)).toBe(receipt);
    f.db.prepare("UPDATE AppGames SET value = 'later'").run();
    const restored = await rollbackDescriptionCorrections(f.db, f.bundle, {
      ...f.options,
      applyBatch: applied.batchId,
      reason: "fixture recovery",
    });
    expect(classifyCorrectionState(f.db, f.bundle).state).toBe("ROLLED_BACK");
    expect(
      (
        await rollbackDescriptionCorrections(f.db, f.bundle, {
          ...f.options,
          applyBatch: applied.batchId,
          reason: "fixture recovery",
        })
      ).replay,
    ).toBe(true);
    expect(renderCorrectionReceipt(f.db, restored.batchId)).toContain('"action":"rollback"');
    await expect(applyDescriptionCorrections(f.db, f.bundle, f.options)).rejects.toThrow(
      "ROLLED_BACK",
    );
    expect(f.db.prepare("SELECT value FROM AppGames").get()).toEqual({ value: "later" });
  });
  it("T2 pins a literal sorted compact L1 vector", () => {
    const row = { ...makeRow("Q1"), accepted_by: "é\n\u0001" };
    const literal =
      '{"accepted_by":"é\\n\\u0001","attempt_id":null,"drafted_at":"2026-01-01T00:00:00.000Z","kind":"description","label":"generated","links":"[]","model":"fixture","overrides":null,"promoted_at":"2026-01-01T00:00:00.000Z","prompt_version":"fixture","qid":"Q1","run_id":null,"sample_seed":"1","sample_summary_sha256":"1111111111111111111111111111111111111111111111111111111111111111","sourced":null,"text_sha256":"' +
      row.text_sha256 +
      '","value":"{\\"description\\":\\"Old synthetic description Q1\\"}"}';
    expect(canonicalJson(row)).toBe(literal);
    expect(draftRowDigest(row)).toBe(sha256Hex(literal));
    for (const key of CATALOGUE_DRAFT_COLUMNS)
      expect(draftRowDigest({ ...row, [key]: "changed" })).not.toBe(draftRowDigest(row));
  });
  it.each([
    "extra",
    "missing",
    "title",
    "approval_file",
    "pilot",
    "export",
    "chain",
    "guard_present",
    "group",
    "holds",
    "retentions",
    "duplicate",
    "count",
  ])("T3 T5 input defect %s refuses without writes", (defect) => {
    const f = fixture(),
      old = scopeDigest(
        f.db,
        f.bundle.plan.static.targets.map((t) => t.qid),
      );
    const d = f.data;
    if (defect === "extra") d.corrections.records[0].extra = true;
    if (defect === "missing") delete d.corrections.records[0].before_image_file;
    if (defect === "title") delete d.corrections.records[0].title;
    if (defect === "approval_file") d.corrections.records[0].approval_file = "unknown";
    if (defect === "pilot") d.pilot_approval.approved_qids = ["Q99"];
    if (defect === "export")
      d.approval_export.revisions[0].approved_description_sha256 = "f".repeat(64);
    if (defect === "chain") d.approval.final_recommendations_sha256 = "f".repeat(64);
    if (defect === "guard_present") d.guards.rows[0].row_present = false;
    if (defect === "group") d.guards.rows[0].group = "unknown";
    if (defect === "holds") d.corrections.hold_qids = ["Q999"];
    if (defect === "retentions") d.approval_export.retentions[0].qid = "Q999";
    if (defect === "duplicate") d.corrections.records[1].qid = "Q1";
    if (defect === "count") d.corrections.target_count = 65;
    f.save();
    const expectedCode: Record<string, string> = {
      extra: "INPUT_SHAPE",
      missing: "INPUT_SHAPE",
      title: "INPUT_SHAPE",
      approval_file: "APPROVAL_CHAIN",
      pilot: "APPROVAL_CHAIN",
      export: "APPROVAL_CHAIN",
      chain: "APPROVAL_CHAIN",
      guard_present: "GUARD_UNSUPPORTED",
      group: "INPUT_SHAPE",
      holds: "APPROVAL_CHAIN",
      retentions: "APPROVAL_CHAIN",
      duplicate: "DUPLICATE_TARGET",
      count: "COUNT_MISMATCH",
    };
    expect(() => f.plan()).toThrow(expectedCode[defect]);
    expect(
      scopeDigest(
        f.db,
        f.bundle.plan.static.targets.map((t) => t.qid),
      ),
    ).toEqual(old);
  });
  it.each(["metadata", "hash", "json", "spacing", "blob"])(
    "T4 malformed or stale target %s",
    (defect) => {
      const f = fixture();
      if (defect === "metadata")
        f.db.prepare("UPDATE CatalogueDrafts SET model='changed' WHERE qid='Q1'").run();
      if (defect === "hash")
        f.db.prepare("UPDATE CatalogueDrafts SET text_sha256=? WHERE qid='Q1'").run("f".repeat(64));
      if (defect === "json")
        f.db.prepare("UPDATE CatalogueDrafts SET value='invalid' WHERE qid='Q1'").run();
      if (defect === "spacing")
        f.db
          .prepare("UPDATE CatalogueDrafts SET value=? WHERE qid='Q1'")
          .run('{ "description":"Old synthetic description Q1"}');
      if (defect === "blob")
        f.db
          .prepare("UPDATE CatalogueDrafts SET value=? WHERE qid='Q1'")
          .run(Buffer.from("fixture"));
      expect(() => f.plan()).toThrow();
    },
  );
  it.each([
    "UPDATE AppGames SET value='other'",
    "INSERT INTO AutoSeq(x) VALUES('other')",
    "DELETE FROM sqlite_stat1",
    "CREATE INDEX extra ON AppGames(value)",
    "CREATE VIEW extra AS SELECT * FROM AppGames",
    "CREATE TRIGGER extra AFTER INSERT ON AppGames BEGIN SELECT 1; END",
  ])("T6 T28 detects unrelated change %s", async (sql) => {
    const f = fixture(),
      before = scopeDigest(f.db, []);
    const second = new Database(f.dbPath);
    second.exec(sql);
    second.close();
    const after = scopeDigest(f.db, []);
    expect(after.excl_sha256).not.toBe(before.excl_sha256);
    if (sql.startsWith("CREATE")) expect(after.schema_sha256).not.toBe(before.schema_sha256);
    await expect(applyDescriptionCorrections(f.db, f.bundle, f.options)).rejects.toThrow(
      "SCOPE_DRIFT",
    );
    expect(verifyCorrectionSchema(f.db)).toBe("absent");
  });
  it("T7 refuses a write injected after backup", async () => {
    const f = fixture();
    await expect(
      applyDescriptionCorrections(f.db, f.bundle, {
        ...f.options,
        afterBackup: () => f.db.exec("UPDATE AppGames SET value='raced'"),
      }),
    ).rejects.toThrow("SCOPE_DRIFT");
    expect(verifyCorrectionSchema(f.db)).toBe("absent");
  });
  it("T8 verifies backup integrity and refuses existing name or repo directory", async () => {
    const f = fixture();
    const options = {
      ...f.options,
      targetQids: f.bundle.plan.static.targets.map((t) => t.qid),
      now: new Date("2026-01-01T00:00:00Z"),
    };
    const b = await backupTarget(f.db, options);
    expect(b.integrity).toBe("ok");
    expect(sha256Hex(readFileSync(path.join(f.root, b.name)))).toBe(b.sha256);
    await expect(backupTarget(f.db, options)).rejects.toThrow("UNSAFE_TARGET");
    await expect(backupTarget(f.db, { ...options, backupDir: process.cwd() })).rejects.toThrow(
      "UNSAFE_TARGET",
    );
  });
  it("T10 fully rolls back journal DDL and targets if third revision insert throws", async () => {
    const f = fixture();
    const original = f.db.prepare.bind(f.db);
    let inserts = 0;
    vi.spyOn(f.db, "prepare").mockImplementation(((sql: string) => {
      if (sql.startsWith("INSERT INTO CatalogueDescriptionRevisions (") && ++inserts === 3)
        throw new Error("fixture injected failure");
      return original(sql);
    }) as typeof f.db.prepare);
    await expect(applyDescriptionCorrections(f.db, f.bundle, f.options)).rejects.toThrow(
      "fixture injected failure",
    );
    vi.restoreAllMocks();
    expect(verifyCorrectionSchema(f.db)).toBe("absent");
    expect(
      scopeDigest(
        f.db,
        f.bundle.plan.static.targets.map((t) => t.qid),
      ).full_sha256,
    ).toBe(f.bundle.plan.observed.scope.full_sha256);
  });
  it.each(["target", "guard"])("T13 rollback refuses later %s edit", async (kind) => {
    const f = fixture(),
      applied = await applyDescriptionCorrections(f.db, f.bundle, f.options);
    f.db
      .prepare("UPDATE CatalogueDrafts SET model='later' WHERE qid=?")
      .run(kind === "target" ? "Q1" : "Q67");
    await expect(
      rollbackDescriptionCorrections(f.db, f.bundle, {
        ...f.options,
        applyBatch: applied.batchId,
        reason: "recover",
      }),
    ).rejects.toThrow(kind === "target" ? "LATER_EDIT" : "GUARD_DRIFT");
  });
  it("T16 recovers a receipt after committed write and failed filesystem output", async () => {
    const f = fixture();
    const lines: string[] = [];
    await expect(
      correctionMain(
        f.args("correct-apply", [
          "--db",
          f.dbPath,
          "--target",
          "development",
          "--backup-dir",
          f.root,
          "--accepted-by",
          "Principal Operator",
          "--receipt-out",
          path.join(f.root, "missing", "receipt.json"),
        ]),
        { env: {}, log: (s) => lines.push(s), error: (s) => lines.push(s) },
      ),
    ).rejects.toThrow();
    expect(classifyCorrectionState(f.db, f.bundle).state).toBe("APPLIED");
    const receipt = path.join(f.root, "receipt.json");
    await correctionMain(
      f.args("correct-status", [
        "--db",
        f.dbPath,
        "--target",
        "development",
        "--receipt-out",
        receipt,
      ]),
      { env: {}, log: (s) => lines.push(s) },
    );
    expect(readFileSync(receipt, "utf8")).toBe(
      renderCorrectionReceipt(
        f.db,
        classifyCorrectionState(f.db, f.bundle).apply!.batch_id as string,
      ),
    );
    expect(lines.join()).not.toContain("Approved invented");
    expect(lines.join()).not.toContain("Invented title");
  });
  it.each(["trigger", "check", "unique", "extra", "partial", "temp"])(
    "T17 refuses altered journal %s",
    (kind) => {
      const f = fixture();
      let sql = CATALOGUE_DESCRIPTION_REVISION_DDL;
      if (kind === "trigger")
        sql = sql.replace(
          /SELECT RAISE\(ABORT, 'CatalogueDescriptionRevisions is append-only'\)/g,
          "SELECT 1",
        );
      if (kind === "check") sql = sql.replace("CHECK (factual_certification = 'none')", "");
      if (kind === "unique") sql = sql.replace("UNIQUE (plan_sha256, action),", "");
      if (kind === "partial")
        sql = sql.slice(0, sql.indexOf("CREATE TABLE IF NOT EXISTS CatalogueDescriptionRevisions"));
      f.db.exec(sql);
      if (kind === "extra")
        f.db.exec(
          "CREATE TRIGGER extra BEFORE INSERT ON CatalogueDescriptionRevisions BEGIN SELECT 1; END",
        );
      if (kind === "temp")
        f.db.exec(
          "CREATE TEMP TRIGGER extra BEFORE INSERT ON CatalogueDescriptionRevisions BEGIN SELECT 1; END",
        );
      expect(() => verifyCorrectionSchema(f.db)).toThrow("SCHEMA_MISMATCH");
    },
  );
  it.each(["column", "trigger", "embedding"])("T18 refuses changed existing schema %s", (kind) => {
    const f = fixture();
    if (kind === "column") f.db.exec("ALTER TABLE CatalogueDrafts ADD COLUMN extra TEXT");
    if (kind === "trigger")
      f.db.exec("CREATE TRIGGER extra BEFORE INSERT ON CatalogueDrafts BEGIN SELECT 1; END");
    if (kind === "embedding")
      f.db.exec("ALTER TABLE CatalogueEmbeddings RENAME COLUMN description_sha256 TO wrong");
    expect(() => f.plan()).toThrow("SCHEMA_MISMATCH");
  });
  it("T19 works when embeddings table is absent", async () => {
    const f = fixture(false);
    await applyDescriptionCorrections(f.db, f.bundle, f.options);
    expect(classifyCorrectionState(f.db, f.bundle).state).toBe("APPLIED");
  });
  it("T20 hashes invalid UTF-8 bytes and WITHOUT ROWID/FTS shadow tables", () => {
    const f = fixture();
    f.db.exec(
      "CREATE TABLE Bytes(k TEXT PRIMARY KEY,v TEXT) WITHOUT ROWID;INSERT INTO Bytes VALUES('a',CAST(x'80' AS TEXT));CREATE VIRTUAL TABLE Search USING fts5(body);INSERT INTO Search VALUES('fixture');",
    );
    const a = scopeDigest(f.db, []);
    f.db.exec("UPDATE Bytes SET v=CAST(x'81' AS TEXT)");
    expect(scopeDigest(f.db, []).full_sha256).not.toBe(a.full_sha256);
    expect(Object.keys(a.tables)).toContain("Search_data");
    expect(a.tables).not.toHaveProperty("Search");
  });
  it.each([
    "relative",
    "DB_PATH",
    "production",
    "missing",
    "uri",
    "memory",
    "unc",
    "target",
    "hash",
  ])("T21 rejects unsafe target %s before opening", (kind) => {
    const f = fixture();
    let file = f.dbPath,
      target = "development",
      env: NodeJS.ProcessEnv = {},
      hash: string | undefined;
    if (kind === "relative") file = "relative.sqlite";
    if (kind === "DB_PATH") env = { DB_PATH: "set" };
    if (kind === "production") env = { NODE_ENV: "production" };
    if (kind === "missing") file = path.join(f.root, "missing.sqlite");
    if (kind === "uri") file = "file:unsafe";
    if (kind === "memory") file = ":memory:";
    if (kind === "unc") file = "\\\\host\\db.sqlite";
    if (kind === "target") target = "";
    if (kind === "hash") hash = "f".repeat(64);
    expect(() => openDevelopmentTarget(file, target, { env, realpathSha256: hash })).toThrow(
      "UNSAFE_TARGET",
    );
  });
  it("T21 T22 deterministic plan creation and tamper refusal", () => {
    const f = fixture();
    expect(f.plan().planSha256).toBe(f.bundle.planSha256);
    const opened = openDevelopmentTarget(f.dbPath, "development", { readonly: true, env: {} });
    expect(f.bundle.plan.observed.db_realpath_sha256).toBe(sha256Hex(opened.realpath));
    opened.db.close();
    expect(readCorrectionPlan(f.planFile, f.bundle.planSha256, f.files).plan).toEqual(
      f.bundle.plan,
    );
    writeFileSync(f.files.guards, "{}");
    expect(() => readCorrectionPlan(f.planFile, f.bundle.planSha256, f.files)).toThrow(
      "PLAN_MISMATCH",
    );
  });
  it("T24 completes full disposable drill from absent journal; source bytes unchanged", async () => {
    const f = fixture();
    const work = path.join(f.root, "drill");
    mkdirSync(work);
    const before = sha256Hex(readFileSync(f.dbPath));
    const report = (await correctionMain(
      f.args("correct-drill", [
        "--source-db",
        f.dbPath,
        "--work-dir",
        work,
        "--accepted-by",
        "Principal Operator",
      ]),
      { env: {}, log: () => {} },
    )) as { steps: string[] };
    expect(report.steps).toHaveLength(8);
    expect(sha256Hex(readFileSync(f.dbPath))).toBe(before);
    expect(verifyCorrectionSchema(f.db)).toBe("absent");
  });
  it("T25 T26 real inventory includes internal data, excludes catalogue and journal", () => {
    const f = fixture();
    const before = scopeDigest(f.db, []);
    expect(Object.keys(before.tables)).toEqual(
      expect.arrayContaining([
        "sqlite_sequence",
        "sqlite_stat1",
        "AutoSeq",
        "AppGames",
        "CatalogueDrafts",
      ]),
    );
    expect(before.tables).not.toHaveProperty("sqlite_schema");
    expect(
      f.db
        .prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND name='sqlite_schema'")
        .all(),
    ).toHaveLength(1);
    f.db.exec(CATALOGUE_DESCRIPTION_REVISION_DDL);
    expect(scopeDigest(f.db, [])).toEqual(before);
    expect(verifyCorrectionSchema(f.db)).toBe("exact");
  });

  it("T15 classifies mixed, new state without a journal, other plan and inconsistent journal", async () => {
    const mixed = fixture();
    mixed.db.prepare("UPDATE CatalogueDrafts SET model='later' WHERE qid='Q1'").run();
    expect(classifyCorrectionState(mixed.db, mixed.bundle).state).toBe("MIXED");
    const fresh = fixture();
    for (const t of fresh.bundle.plan.static.targets)
      fresh.db
        .prepare(
          "UPDATE CatalogueDrafts SET value=?,text_sha256=? WHERE qid=? AND kind='description'",
        )
        .run(fresh.bundle.newValues.get(t.qid), t.new_text_sha256, t.qid);
    expect(classifyCorrectionState(fresh.db, fresh.bundle).state).toBe("NEW_STATE_WITHOUT_RECEIPT");
    const applied = fixture();
    await applyDescriptionCorrections(applied.db, applied.bundle, applied.options);
    expect(
      classifyCorrectionState(applied.db, { ...applied.bundle, planSha256: "f".repeat(64) }).state,
    ).toBe("OTHER_REVISION_PRESENT");
    applied.db.exec("DROP TRIGGER catalogue_description_revisions_no_update");
    applied.db
      .prepare("UPDATE CatalogueDescriptionRevisions SET approval_sha256=? WHERE qid='Q1'")
      .run("f".repeat(64));
    applied.db.exec(CATALOGUE_DESCRIPTION_REVISION_DDL);
    expect(classifyCorrectionState(applied.db, applied.bundle).state).toBe("JOURNAL_INCONSISTENT");
  });
  it("T19 unchanged reader detects stale vectors after correction and fresh vectors after rollback", async () => {
    const f = fixture();
    const description = "Old synthetic description Q1";
    const vector = Buffer.alloc(3072);
    vector.writeFloatLE(1, 0);
    f.db
      .prepare(
        "INSERT INTO CatalogueEmbeddings(qid,model,task_type,dimensions,vector,text_sha256,description_sha256,description_run_id,description_attempt_id,embedding_run_id,embedding_attempt_id,embedded_at,loaded_at) VALUES('Q1','text-embedding-005','SEMANTIC_SIMILARITY',768,?,?,?,NULL,NULL,'fixture',NULL,'fixture','fixture')",
      )
      .run(vector, sha256Hex(textFor("Invented title Q1", description)), sha256Hex(description));
    const bundle = f.plan();
    expect(() => findSimilarCatalogueGames(f.db, "Q1")).not.toThrow();
    const before = f.db.prepare("SELECT * FROM CatalogueEmbeddings").all();
    const applied = await applyDescriptionCorrections(f.db, bundle, f.options);
    try {
      findSimilarCatalogueGames(f.db, "Q1");
      expect.fail("expected stale source");
    } catch (e) {
      expect((e as { code: string }).code).toBe("SOURCE_STALE");
    }
    expect(f.db.prepare("SELECT * FROM CatalogueEmbeddings").all()).toEqual(before);
    await rollbackDescriptionCorrections(f.db, bundle, {
      ...f.options,
      applyBatch: applied.batchId,
      reason: "fixture",
    });
    expect(() => findSimilarCatalogueGames(f.db, "Q1")).not.toThrow();
    expect(f.db.prepare("SELECT * FROM CatalogueEmbeddings").all()).toEqual(before);
    const anomaly = fixture();
    anomaly.db
      .prepare(
        "INSERT INTO CatalogueEmbeddings(qid,model,task_type,dimensions,vector,text_sha256,description_sha256,embedding_run_id,embedded_at,loaded_at) VALUES('Q1','text-embedding-005','SEMANTIC_SIMILARITY',768,?,?,?,'fixture','fixture','fixture')",
      )
      .run(
        vector,
        sha256Hex(textFor("Invented title Q1", description)),
        bundle.plan.static.targets[0].new_text_sha256,
      );
    expect(() => anomaly.plan()).toThrow("EMBEDDING_ANOMALY");
  });
  it("T21 rejects a directory junction alias", (ctx) => {
    const f = fixture();
    const alias = path.join(f.root, "alias");
    try {
      symlinkSync(f.root, alias, process.platform === "win32" ? "junction" : "dir");
    } catch (e) {
      console.log(`junction fixture unavailable: ${(e as { code?: string }).code ?? "unknown"}`);
      ctx.skip();
      return;
    }
    expect(() =>
      openDevelopmentTarget(path.join(alias, "source.sqlite"), "development", { env: {} }),
    ).toThrow("UNSAFE_TARGET");
  });
  it("T22 refuses a changed plan byte", () => {
    const f = fixture();
    writeFileSync(f.planFile, readFileSync(f.planFile, "utf8") + " ");
    expect(() => readCorrectionPlan(f.planFile, f.bundle.planSha256, f.files)).toThrow(
      "PLAN_MISMATCH",
    );
  });
  it("T25 refuses an unknown internal SQLite table", (ctx) => {
    const f = fixture();
    try {
      f.db.exec(
        "PRAGMA writable_schema=ON; CREATE TABLE sqlite_unlisted(x TEXT); PRAGMA writable_schema=OFF;",
      );
    } catch (e) {
      console.log(
        `reserved internal table fixture unavailable: ${(e as { code?: string }).code ?? "unknown"}`,
      );
      ctx.skip();
      return;
    }
    expect(() => scopeDigest(f.db, [])).toThrow("SCOPE_UNSUPPORTED");
  });

  it("T3 C1 rejects mismatched export bytes even with an otherwise consistent fixture", () => {
    const f = fixture();
    f.data.corrections.approval_export_sha256 = "f".repeat(64);
    writeFileSync(f.files.corrections, JSON.stringify(f.data.corrections));
    f.hashes.corrections = sha256Hex(readFileSync(f.files.corrections));
    expect(() => f.plan()).toThrow("APPROVAL_CHAIN");
  });
  it.each(["target", "guard"])(
    "T6 refuses %s drift before backup without writing journal",
    async (kind) => {
      const f = fixture();
      const second = new Database(f.dbPath);
      second
        .prepare("UPDATE CatalogueDrafts SET model='later' WHERE qid=? AND kind='description'")
        .run(kind === "target" ? "Q1" : "Q67");
      second.close();
      await expect(applyDescriptionCorrections(f.db, f.bundle, f.options)).rejects.toThrow(
        kind === "target" ? "STALE_TARGET" : "GUARD_DRIFT",
      );
      expect(verifyCorrectionSchema(f.db)).toBe("absent");
      expect(readdirSync(f.root).filter((n) => n.includes(".pre-"))).toHaveLength(0);
    },
  );
  it.each(["holds", "retentions"])("T5 refuses a protected target in %s", (group) => {
    const f = fixture();
    f.data.guards.rows.find((g: { group: string }) => g.group === group).qid = "Q1";
    f.save();
    expect(() => f.plan()).toThrow("PROTECTED_TARGET");
  });
  it("T15 uses MIXED for a valid partial correction and DRIFTED after rollback drift", async () => {
    const f = fixture();
    const t = f.bundle.plan.static.targets[0];
    f.db
      .prepare(
        "UPDATE CatalogueDrafts SET value=?,text_sha256=? WHERE qid=? AND kind='description'",
      )
      .run(f.bundle.newValues.get(t.qid), t.new_text_sha256, t.qid);
    expect(classifyCorrectionState(f.db, f.bundle).state).toBe("MIXED");
    await expect(applyDescriptionCorrections(f.db, f.bundle, f.options)).rejects.toThrow("MIXED");
    const restored = fixture();
    const applied = await applyDescriptionCorrections(
      restored.db,
      restored.bundle,
      restored.options,
    );
    await rollbackDescriptionCorrections(restored.db, restored.bundle, {
      ...restored.options,
      applyBatch: applied.batchId,
      reason: "fixture",
    });
    restored.db.prepare("UPDATE CatalogueDrafts SET model='later' WHERE qid='Q1'").run();
    expect(classifyCorrectionState(restored.db, restored.bundle).state).toBe("DRIFTED");
    await expect(
      rollbackDescriptionCorrections(restored.db, restored.bundle, {
        ...restored.options,
        applyBatch: applied.batchId,
        reason: "fixture",
      }),
    ).rejects.toThrow("DRIFTED");
  });
  it("T20 rejects unsupported virtual module even when its arguments mention USING fts5", () => {
    const f = fixture();
    f.db.table("unsupported", () => ({
      columns: ["value"],
      rows: function* () {
        yield ["fixture"];
      },
    }));
    f.db.exec("CREATE VIRTUAL TABLE UnsupportedData USING unsupported('USING fts5')");
    expect(() => scopeDigest(f.db, [])).toThrow("SCOPE_UNSUPPORTED");
  });
  it.each(["correct-apply", "correct-status", "correct-rollback", "correct-drill"])(
    "T21 CLI %s binds realpath to the plan",
    async (command) => {
      const f = fixture();
      const changed = {
        ...f.bundle.plan,
        observed: { ...f.bundle.plan.observed, db_realpath_sha256: "f".repeat(64) },
      };
      const bytes = canonicalJson(changed) + "\n";
      writeFileSync(f.planFile, bytes);
      const args = f.args(command, [
        command === "correct-drill" ? "--source-db" : "--db",
        f.dbPath,
        ...(command === "correct-drill" ? ["--work-dir", f.root] : ["--target", "development"]),
      ]);
      args[args.indexOf("--plan-sha256") + 1] = sha256Hex(bytes);
      await expect(correctionMain(args, { env: {}, log: () => {} })).rejects.toThrow(
        "UNSAFE_TARGET",
      );
    },
  );
  it("T21 file-level symlink is rejected before SQLite opens", (ctx) => {
    const f = fixture(),
      alias = path.join(f.root, "linked.sqlite");
    try {
      symlinkSync(f.dbPath, alias, "file");
    } catch (e) {
      console.log(
        `file symlink fixture unavailable: ${(e as { code?: string }).code ?? "unknown"}`,
      );
      ctx.skip();
      return;
    }
    expect(() => openDevelopmentTarget(alias, "development", { env: {} })).toThrow("UNSAFE_TARGET");
  });
  it.each([
    "array_realpath",
    "array_scope",
    "missing_realpath",
    "empty_realpath",
    "bad_full",
    "bad_excl",
    "bad_journal",
    "extra",
    "bad_count",
    "bad_embeddings",
  ])("plan observed validation rejects %s", (defect) => {
    const f = fixture();
    const plan = JSON.parse(canonicalJson(f.bundle.plan));
    if (defect === "array_realpath")
      plan.observed.db_realpath_sha256 = [plan.observed.db_realpath_sha256];
    if (defect === "array_scope")
      plan.observed.scope.full_sha256 = [plan.observed.scope.full_sha256];
    if (defect === "missing_realpath") delete plan.observed.db_realpath_sha256;
    if (defect === "empty_realpath") plan.observed.db_realpath_sha256 = "";
    if (defect === "bad_full") plan.observed.scope.full_sha256 = "";
    if (defect === "bad_excl") plan.observed.scope.excl_sha256 = "invalid";
    if (defect === "bad_journal") plan.observed.journal = "exact";
    if (defect === "extra") plan.observed.extra = true;
    if (defect === "bad_count") plan.observed.description_row_count = -1;
    if (defect === "bad_embeddings") plan.observed.embeddings.present = "yes";
    const bytes = canonicalJson(plan) + "\n";
    writeFileSync(f.planFile, bytes);
    expect(() => readCorrectionPlan(f.planFile, sha256Hex(bytes), f.files)).toThrow(
      "PLAN_MISMATCH",
    );
  });
  it("T26 a CHECK-valid batch row cannot change full or excluded scope", async () => {
    const source = fixture();
    await applyDescriptionCorrections(source.db, source.bundle, source.options);
    const batch = source.db
      .prepare("SELECT * FROM CatalogueDescriptionRevisionBatches")
      .get() as Record<string, unknown>;
    const target = fixture();
    const before = scopeDigest(target.db, []);
    target.db.exec(CATALOGUE_DESCRIPTION_REVISION_DDL);
    target.db
      .prepare(
        `INSERT INTO CatalogueDescriptionRevisionBatches (${Object.keys(batch).join(",")}) VALUES (${Object.keys(
          batch,
        )
          .map(() => "?")
          .join(",")})`,
      )
      .run(...Object.values(batch));
    expect(scopeDigest(target.db, [])).toEqual(before);
    expect(verifyCorrectionSchema(target.db)).toBe("exact");
  });
});
