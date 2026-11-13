// Offline journal export: synthetic temporary databases only.
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  type RmOptions,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CATALOGUE_DESCRIPTION_REVISION_DDL } from "../../src/catalogueRevisionSchema";

const hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
const batchId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const h = "a".repeat(64);
const dirs: string[] = [];
let exporter: any;
const originalFetch = globalThis.fetch;
beforeAll(async () => {
  globalThis.fetch = (() => {
    throw Error("network forbidden");
  }) as typeof fetch;
  exporter = await import("../../scripts/catalogue/export-promoted-inputs.mjs");
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});
const CLEANUP_OPTIONS = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 } as const;
type RemoveDir = (dir: string, options: RmOptions) => void;
function cleanupTracked(stack: string[], remove: RemoveDir = rmSync) {
  while (stack.length) {
    remove(stack[stack.length - 1]!, CLEANUP_OPTIONS);
    stack.pop();
  }
}
afterEach(() => cleanupTracked(dirs));

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "corrected-export-"));
  dirs.push(dir);
  const file = path.join(dir, "synthetic.db"),
    db = new Database(file);
  const source = readFileSync(path.resolve("src/db.ts"), "utf8");
  for (const table of ["CatalogueGames", "CatalogueDrafts"])
    db.exec(
      source.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n    \\);`))![0],
    );
  db.exec(CATALOGUE_DESCRIPTION_REVISION_DDL);
  const batch: any = {
    batch_id: batchId,
    contract: "mgpl-description-correction/2",
    action: "apply",
    rolls_back_batch_id: null,
    reason: null,
    plan_sha256: h,
    corrections_sha256: h,
    before_images_sha256: h,
    guards_sha256: h,
    approval_sha256: h,
    pilot_approval_sha256: h,
    approval_export_sha256: h,
    correction_accepted_by: "OPERATOR-PRIVATE-MARKER",
    factual_certification: "none",
    target_count: 3,
    guard_count: 2,
    pre_scope_sha256: h,
    scope_excl_sha256: h,
    backup_name: "synthetic.pre-20261024T000000Z.sqlite",
    backup_sha256: h,
    backup_integrity: "ok",
    embeddings_table_present: 0,
    embedding_rows: 0,
    applied_at: "2026-10-24T00:00:00.000Z",
  };
  function insert(table: string, row: any) {
    db.prepare(
      `INSERT INTO ${table} (${Object.keys(row).join(",")}) VALUES (${Object.keys(row)
        .map((k) => `@${k}`)
        .join(",")})`,
    ).run(row);
  }
  insert("CatalogueDescriptionRevisionBatches", batch);
  for (let n = 1; n <= 6; n++) {
    const qid = `Q${n}`,
      description = n <= 3 ? `Corrected words for ${qid}.` : `Old words for ${qid}.`;
    insert("CatalogueGames", {
      qid,
      title: n === 2 ? "Wait, What?" : `Glass Harbor ${n}`,
      wikidata_url: "https://www.wikidata.org",
      loaded_at: "now",
    });
    const row = {
      qid,
      kind: "description",
      value: JSON.stringify({ description }),
      label: "generated",
      text_sha256: hash(description),
      links: "{}",
      model: "synthetic",
      prompt_version: "synthetic",
      run_id: "run-d",
      attempt_id: `run-d:${qid}`,
      drafted_at: "now",
      sample_summary_sha256: h,
      sample_seed: "synthetic",
      accepted_by: "OPERATOR-PRIVATE-MARKER",
      promoted_at: "now",
    };
    insert("CatalogueDrafts", row);
    if (n <= 3)
      insert("CatalogueDescriptionRevisions", {
        batch_id: batchId,
        seq: n,
        qid,
        kind: "description",
        old_row: JSON.stringify({
          ...row,
          value: JSON.stringify({ description: `Old words for ${qid}.` }),
        }),
        old_row_sha256: h,
        old_text_sha256: hash(`Old words for ${qid}.`),
        new_value: row.value,
        new_text_sha256: row.text_sha256,
        new_row_sha256: "b".repeat(64),
        approval_ref: null,
        approval_sha256: null,
      });
  }
  return {
    dir,
    file,
    db,
    batch,
    insert,
    build: () =>
      exporter.buildCorrectionExport({
        dbPath: file,
        batchId,
        expectTargets: 3,
        deps: { git: (args: string[]) => (args[0] === "rev-parse" ? "f".repeat(40) : "") },
      }),
  };
}

describe("corrected journal export", () => {
  it("X6/X9 refuses non-generated provenance and a coherently oversized revision", () => {
    const f = fixture();
    try {
      f.db.pragma("ignore_check_constraints = ON");
      f.db.exec("UPDATE CatalogueDrafts SET label='other' WHERE qid='Q2'");
      expect(f.build).toThrow(/current correction/);
      f.db.exec(
        "UPDATE CatalogueDrafts SET label='generated' WHERE qid='Q2'; DROP TRIGGER catalogue_description_revisions_no_update",
      );
      const description = "x".repeat(2001),
        value = JSON.stringify({ description }),
        digest = hash(description);
      f.db
        .prepare("UPDATE CatalogueDrafts SET value=?,text_sha256=? WHERE qid='Q2'")
        .run(value, digest);
      f.db
        .prepare(
          "UPDATE CatalogueDescriptionRevisions SET new_value=?,new_text_sha256=? WHERE qid='Q2'",
        )
        .run(value, digest);
      expect(f.build).toThrow(/too long/);
    } finally {
      f.db.close();
    }
  });
  it("X2/X3 refuses orphan count flags, missing journal and a named rollback batch", () => {
    expect(() => exporter.main(["--kind", "description", "--expect-targets", "3"])).toThrow(
      /flags/,
    );
    expect(() => exporter.main(["--kind", "description", "--correction-batch", batchId])).toThrow(
      /flags/,
    );
    const f = fixture();
    try {
      const rollback = {
        ...f.batch,
        batch_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        action: "rollback",
        rolls_back_batch_id: batchId,
        reason: "synthetic rollback",
      };
      f.insert("CatalogueDescriptionRevisionBatches", rollback);
      expect(() =>
        exporter.buildCorrectionExport({
          dbPath: f.file,
          batchId: rollback.batch_id,
          expectTargets: 3,
        }),
      ).toThrow(/apply batch/);
    } finally {
      f.db.close();
    }
    const dir = mkdtempSync(path.join(os.tmpdir(), "corrected-no-journal-"));
    dirs.push(dir);
    const file = path.join(dir, "empty.db"),
      db = new Database(file);
    db.close();
    expect(() =>
      exporter.buildCorrectionExport({ dbPath: file, batchId, expectTargets: 3 }),
    ).toThrow(/journal is absent/);
  });
  it("X1/X8 exports exactly revisions with deterministic bytes and private metadata excluded", () => {
    const f = fixture();
    try {
      const before = hash(readFileSync(f.file)),
        first = f.build(),
        second = f.build();
      expect(first.snapshotText).toBe(second.snapshotText);
      expect(first.rows.map((r: any) => r.qid)).toEqual(["Q1", "Q2", "Q3"]);
      expect(first.rows[1].title).toBe("Wait, What?");
      expect(first.rows[0].generation.run_id).toBe("run-d");
      expect(JSON.stringify(first.manifest) + first.snapshotText).not.toContain(
        "OPERATOR-PRIVATE-MARKER",
      );
      expect(first.manifest.snapshot.sha256).toBe(hash(first.snapshotText));
      expect(hash(readFileSync(f.file))).toBe(before);
      const logs: string[] = [];
      exporter.main(
        [
          "--kind",
          "description",
          "--correction-batch",
          batchId,
          "--expect-targets",
          "3",
          "--db",
          f.file,
          "--validate-only",
        ],
        (v: string) => logs.push(v),
      );
      expect(JSON.parse(logs[0])).toMatchObject({
        targets: 3,
        expected_targets: 3,
        guard_count: 2,
      });
      expect(existsSync(path.join(f.dir, "snapshot.jsonl"))).toBe(false);
    } finally {
      f.db.close();
    }
  });
  it.each([
    ["--kind", "genre"],
    ["--expect-targets", "0"],
    ["--correction-batch", batchId.toUpperCase()],
    ["--summary", "x"],
    ["--drafts", "x"],
    ["--qid", "Q1"],
  ])("X2 refuses conflicting flags %j", (...extra: string[]) => {
    expect(() =>
      exporter.main([
        "--kind",
        "description",
        "--correction-batch",
        batchId,
        "--expect-targets",
        "3",
        ...extra,
      ]),
    ).toThrow();
  });
  it.each([
    ["current text", "UPDATE CatalogueDrafts SET value = '{}' WHERE qid = 'Q2'"],
    ["current hash", "UPDATE CatalogueDrafts SET text_sha256 = 'wrong' WHERE qid = 'Q2'"],
    ["title", "UPDATE CatalogueGames SET title = '' WHERE qid = 'Q2'"],
    [
      "old encoding",
      "DROP TRIGGER catalogue_description_revisions_no_update; UPDATE CatalogueDescriptionRevisions SET old_row = '{}' WHERE qid = 'Q2'",
    ],
    [
      "old hash",
      "DROP TRIGGER catalogue_description_revisions_no_update; UPDATE CatalogueDescriptionRevisions SET old_text_sha256 = 'wrong' WHERE qid = 'Q2'",
    ],
    [
      "length",
      "UPDATE CatalogueDrafts SET value = json_object('description', printf('%02001d', 1)) WHERE qid = 'Q2'",
    ],
  ])("X6/X7/X9 refuses %s", (_name, sql) => {
    const f = fixture();
    try {
      f.db.pragma("ignore_check_constraints = ON");
      f.db.exec(sql);
      expect(f.build).toThrow();
    } finally {
      f.db.close();
    }
  });
  it("X3/X4/X5 refuses unknown, rollback, wrong counts and superseded batches", () => {
    const f = fixture();
    try {
      expect(() =>
        exporter.buildCorrectionExport({ dbPath: f.file, batchId, expectTargets: 66 }),
      ).toThrow();
      expect(() =>
        exporter.buildCorrectionExport({
          dbPath: f.file,
          batchId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          expectTargets: 3,
        }),
      ).toThrow();
      const later = {
        ...f.batch,
        batch_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        plan_sha256: "c".repeat(64),
        applied_at: "2026-10-24T01:00:00.000Z",
      };
      f.insert("CatalogueDescriptionRevisionBatches", later);
      const revision = f.db
        .prepare("SELECT * FROM CatalogueDescriptionRevisions WHERE qid='Q2'")
        .get() as any;
      f.insert("CatalogueDescriptionRevisions", { ...revision, batch_id: later.batch_id, seq: 1 });
      expect(f.build).toThrow(/superseded/);
      f.insert("CatalogueDescriptionRevisionBatches", {
        ...later,
        batch_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        action: "rollback",
        rolls_back_batch_id: batchId,
        reason: "synthetic rollback",
      });
      expect(f.build).toThrow(/rolled back/);
    } finally {
      f.db.close();
    }
  });
});

describe("FC-1 bounded synthetic fixture cleanup", () => {
  it("C1 forwards four options and removes the top before popping", () => {
    expect(CLEANUP_OPTIONS).toEqual({
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
    const stack = ["synthetic-A", "synthetic-B", "synthetic-C"];
    const calls: { dir: string; options: RmOptions; stack: string[] }[] = [];
    cleanupTracked(stack, (dir, options) => {
      calls.push({ dir, options: { ...options }, stack: [...stack] });
      expect(dir).toBe(stack[stack.length - 1]);
      expect(options).toEqual(CLEANUP_OPTIONS);
      expect(Object.keys(options).sort()).toEqual([
        "force",
        "maxRetries",
        "recursive",
        "retryDelay",
      ]);
    });
    expect(calls.map((call) => call.dir)).toEqual(["synthetic-C", "synthetic-B", "synthetic-A"]);
    expect(calls.map((call) => call.stack)).toEqual([
      ["synthetic-A", "synthetic-B", "synthetic-C"],
      ["synthetic-A", "synthetic-B"],
      ["synthetic-A"],
    ]);
    expect(stack).toEqual([]);
  });
  it("C2 retains ownership after a transient fake error for a later call", () => {
    const stack = ["synthetic-A", "synthetic-B"],
      calls: string[] = [];
    const error = new Error("synthetic transient removal failure");
    const remove: RemoveDir = (dir) => {
      calls.push(dir);
      if (calls.length === 1) throw error;
    };
    let caught: unknown;
    try {
      cleanupTracked(stack, remove);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(error);
    expect(calls).toEqual(["synthetic-B"]);
    expect(stack).toEqual(["synthetic-A", "synthetic-B"]);
    cleanupTracked(stack, remove);
    expect(calls).toEqual(["synthetic-B", "synthetic-B", "synthetic-A"]);
    expect(stack).toEqual([]);
  });
  it("C3 propagates the same permanent error without an internal retry loop", () => {
    const stack = ["synthetic-A", "synthetic-B"],
      error = new Error("synthetic permanent failure");
    let calls = 0;
    const remove: RemoveDir = () => {
      calls++;
      throw error;
    };
    for (let n = 1; n <= 2; n++) {
      let caught: unknown;
      try {
        cleanupTracked(stack, remove);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBe(error);
      expect(calls).toBe(n);
      expect(stack).toEqual(["synthetic-A", "synthetic-B"]);
    }
  });
  it("C4 keeps failed and unattempted ownership after partial progress", () => {
    const stack = ["synthetic-A", "synthetic-B", "synthetic-C"],
      calls: string[] = [];
    const error = new Error("synthetic B failure");
    expect(() =>
      cleanupTracked(stack, (dir) => {
        calls.push(dir);
        if (dir === "synthetic-B") throw error;
      }),
    ).toThrow(error);
    expect(stack).toEqual(["synthetic-A", "synthetic-B"]);
    expect(calls).toEqual(["synthetic-C", "synthetic-B"]);
  });
  it("C5 removes owned synthetic nested directories and a closed SQLite database", () => {
    const created: string[] = [];
    for (let n = 0; n < 2; n++) {
      const dir = mkdtempSync(path.join(os.tmpdir(), "corrected-cleanup-"));
      dirs.push(dir);
      created.push(dir);
      mkdirSync(path.join(dir, "nested"));
      writeFileSync(path.join(dir, "nested", "synthetic.txt"), "synthetic cleanup fixture");
      if (n === 0) {
        const db = new Database(path.join(dir, "synthetic.db"));
        db.close();
      }
    }
    cleanupTracked(dirs);
    expect(created.map((dir) => existsSync(dir))).toEqual([false, false]);
    expect(dirs).toEqual([]);
  });
  it("C6 propagates a real invalid-path error and retains the local stack", () => {
    const stack = ["synthetic\0invalid"];
    let caught: unknown;
    try {
      cleanupTracked(stack);
    } catch (e) {
      caught = e;
    }
    expect(caught).toHaveProperty("code", "ERR_INVALID_ARG_VALUE");
    expect(stack).toEqual(["synthetic\0invalid"]);
  });
});
