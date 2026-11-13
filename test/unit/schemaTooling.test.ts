import { describe, expect, it } from "vitest";
import {
  canonicalSchema,
  canonicalSchemaFromSource,
  canonicalSchemaSource,
  extractStaticDdlBlocks,
} from "../../src/scripts/schema-tools/schemaTooling";

// Pure source-text parsing only: no database is opened and src/db.ts is never imported.

describe("schemaTooling static DDL extraction (controlled source)", () => {
  const source = [
    "db.exec(`",
    "  CREATE TABLE IF NOT EXISTS First (id TEXT PRIMARY KEY);",
    "  CREATE INDEX IF NOT EXISTS idx_first ON First(id);",
    "`);",
    "db.exec(JOURNAL_DDL);",
    "db.exec(`",
    '  CREATE TABLE IF NOT EXISTS "Second" (id TEXT PRIMARY KEY, firstId TEXT);',
    "`);",
    "const swap = () => {",
    "  db.exec(`",
    '    CREATE TABLE "${staging}" (id INTEGER PRIMARY KEY, ${colDefs});',
    "  `);",
    "};",
    "db.exec(`",
    "  CREATE TABLE IF NOT EXISTS Third (id TEXT PRIMARY KEY);",
    "`);",
  ].join("\n");

  it("keeps every static block in source order, not only the first", () => {
    const blocks = extractStaticDdlBlocks(source);
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toContain("First");
    expect(blocks[1]).toContain("Second");
    expect(blocks[2]).toContain("Third");
  });

  it("excludes interpolated dynamic SQL from the snapshot", () => {
    const snapshot = canonicalSchemaFromSource(source);
    expect([...snapshot.tables.keys()]).toEqual(["First", "Second", "Third"]);
    expect(snapshot.indexes).toEqual(["idx_first"]);
    expect(snapshot.ddl).not.toContain("${");
    expect(snapshot.ddl).not.toContain("staging");
  });

  it("fails clearly when no static db.exec block exists", () => {
    expect(() => canonicalSchemaFromSource("export const x = 1;")).toThrow(/static db\.exec/);
  });

  it("fails clearly when only dynamic blocks exist", () => {
    const dynamicOnly = "db.exec(`CREATE TABLE IF NOT EXISTS ${name} (id TEXT);`);";
    expect(() => canonicalSchemaFromSource(dynamicOnly)).toThrow(/static db\.exec/);
  });

  it("fails clearly when static blocks contain no table DDL", () => {
    expect(() => canonicalSchemaFromSource("db.exec(`SELECT 1;`);")).toThrow(/no CREATE TABLE/);
  });
});

describe("schemaTooling canonicalSchema() against the actual src/db.ts", () => {
  const snapshot = canonicalSchema();

  it("includes tables from the first and the later static main-schema blocks", () => {
    for (const table of [
      "AuthUsers",
      "CatalogueEmbeddings",
      "Devices",
      "AppDevices",
      "catalog_devices",
      "catalog_device_specs",
      "community_benchmarks",
    ]) {
      expect(snapshot.tables.has(table), `missing table ${table}`).toBe(true);
    }
  });

  it("includes later-block indexes and triggers", () => {
    expect(snapshot.indexes).toContain("idx_catalog_devices_type");
    expect(snapshot.indexes).toContain("idx_community_benchmarks_filter");
    expect(snapshot.triggers).toContain("trg_platform_audit_logs_no_update");
  });

  it("parses columns and foreign keys for tables from the later block", () => {
    const specs = snapshot.tables.get("catalog_device_specs");
    expect(specs?.columns.map((column) => column.name)).toContain("deviceId");
    expect(specs?.foreignKeys.map((fk) => fk.referencedTable)).toContain("catalog_devices");
  });

  it("never carries interpolated rebuild SQL into the static DDL", () => {
    expect(snapshot.ddl).not.toContain("${");
    expect(snapshot.tables.has("${staging}")).toBe(false);
  });

  it("uses more than one static block from the real source", () => {
    expect(extractStaticDdlBlocks(canonicalSchemaSource()).length).toBeGreaterThanOrEqual(2);
  });
});
