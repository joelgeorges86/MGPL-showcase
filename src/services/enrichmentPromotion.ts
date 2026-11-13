import type { Database as DatabaseType } from "better-sqlite3";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

// PROVISIONAL AI-014 contract. The marker must be produced by the AI-014 run.
// A JSON file is only an advisory guard if an operator can write it; this
// service never writes the marker and cannot make it a control by itself.
export type Ai014Marker = {
  runId: string;
  source: "live-source-count-regeneration";
  status: "complete";
  generatedAt: string;
  counts: { sourceCount: number; stagingCount: number };
};

export type PromotionOptions = {
  runId: string;
  reviewConfirmed: boolean;
  ai014Marker: Ai014Marker | null;
};

export function promoteReviewedEnrichmentRun(
  db: DatabaseType,
  options: PromotionOptions,
): { runId: string; matchedRows: number } {
  if (!options.runId) throw new Error("run_id is required for promotion");
  if (!options.reviewConfirmed) throw new Error("review confirmation is required for promotion");
  const marker = options.ai014Marker;
  if (!marker || marker.status !== "complete") {
    throw new Error("PROVISIONAL AI-014 count evidence is required for promotion");
  }
  if (marker.runId !== options.runId)
    throw new Error("AI-014 marker runId does not match promotion run_id");
  if (!Number.isFinite(marker.counts.sourceCount) || !Number.isFinite(marker.counts.stagingCount)) {
    throw new Error("AI-014 marker counts must be numeric");
  }

  const rows = db
    .prepare(
      `SELECT game_id, title, publisher, original_game_release_date, confidence_score
       FROM AppGames_Staging WHERE run_id = ? ORDER BY staging_id`,
    )
    .all(options.runId) as Array<{
    game_id: string;
    title: string;
    publisher: string | null;
    original_game_release_date: string | null;
    confidence_score: number;
  }>;

  const update = db.prepare(
    `UPDATE AppGames
     SET "Game Title" = COALESCE(?, "Game Title"),
         publisher = COALESCE(?, publisher),
         originalGameReleaseDate = COALESCE(?, originalGameReleaseDate),
         enrichmentConfidence = COALESCE(?, enrichmentConfidence),
         enrichmentStatus = 'reviewed'
     WHERE "GameID" = ?`,
  );
  const promote = db.transaction(() => {
    const findGame = db.prepare('SELECT 1 FROM AppGames WHERE "GameID" = ?');
    let matchedRows = 0;
    for (const row of rows) {
      if (!findGame.get(row.game_id)) {
        throw new Error(`AppGames row not found for staging game_id ${row.game_id}`);
      }
      const updateResult = update.run(
        row.title,
        row.publisher,
        row.original_game_release_date,
        row.confidence_score,
        row.game_id,
      );
      matchedRows += updateResult.changes;
    }
    return matchedRows;
  });
  return { runId: options.runId, matchedRows: promote() };
}

// ---------------------------------------------------------------------------
// #158 / WU-033b (task proposal 033): the reference game catalogue.
//
// Two reviewed promotions into the Catalogue* tables of src/db.ts:
// - promoteCatalogueFacts loads the catalogue's games and the fields two sources agree on, from
//   the files agreement.mjs and wikidata-ingest.mjs write (DOCS/catalogue/SOURCES.md);
// - promoteCatalogueDrafts loads model drafts of one kind, and refuses unless the Principal
//   Operator has accepted a 100-record sample check of exactly those draft files
//   (scripts/catalogue/sample-check.mjs).
//
// As with the AI-014 marker above, the sample-check files are records of a human review that an
// operator can write. These checks tie a promotion to that record; they are not a control by
// themselves. Every input is read and checked before the first write, and each promotion is one
// transaction, so a refusal or a bad line changes nothing.

export class CataloguePromotionError extends Error {}
function refuse(message: string): never {
  throw new CataloguePromotionError(message);
}

export const CATALOGUE_KINDS = ["description", "friction", "genre"] as const;
export type CatalogueKind = (typeof CATALOGUE_KINDS)[number];
/** The agreement fields (agreement.mjs FIELDS). Only status `agree` is promoted. */
export const CATALOGUE_FACT_FIELDS = [
  "title",
  "release_date",
  "developers",
  "publishers",
  "platforms",
] as const;
/** Task proposal 033, decision 2: 100 rows, at most 3 `wrong` (sample-check.mjs ACCEPTANCE_LINE). */
export const SAMPLE_LINE = { of: 100, max_wrong: 3 } as const;

const YNU = ["yes", "no", "unknown"];
/** The values a friction draft may hold (enrich-gemini.mjs FRICTION_OPTIONS). */
export const FRICTION_VALUES: Record<string, readonly string[]> = {
  save_system: [
    "save_anywhere",
    "frequent_autosave",
    "checkpoints",
    "save_points",
    "no_mid_session_saves",
    "unknown",
  ],
  time_between_saves: [
    "under_5_min",
    "5_to_15_min",
    "15_to_30_min",
    "over_30_min",
    "not_applicable",
    "unknown",
  ],
  suspend_friendly: ["yes", "partly", "no", "unknown"],
  session_loop: ["under_15_min", "15_to_45_min", "45_to_90_min", "over_90_min", "unknown"],
  cognitive_load: ["low", "medium", "high", "unknown"],
  third_party_launcher: YNU,
  always_online: YNU,
};
/** The values a genre draft may hold (enrich-gemini.mjs GENRE_FLAGS and PRIMARY_GENRES). */
export const GENRE_VALUES: Record<string, readonly string[]> = {
  is_rpg: YNU,
  is_turn_based: YNU,
  is_action: YNU,
  is_strategy_tactics: YNU,
  is_sim_management: YNU,
  is_roguelike_deckbuilder: YNU,
  is_shooter_fps: YNU,
  is_platformer_metroidvania: YNU,
  is_story_narrative: YNU,
  is_sports_racing: YNU,
  is_horror_survival: YNU,
  primary_genre: [
    "RPG",
    "Action",
    "Strategy / Tactics",
    "Sim / Management",
    "Roguelike / Deckbuilder",
    "Shooter / FPS",
    "Platformer / Metroidvania",
    "Story / Narrative",
    "Sports / Racing",
    "Horror / Survival",
    "Puzzle",
    "Adventure",
    "Other",
    "unknown",
  ],
};

const QID = /^Q[1-9]\d*$/;
const DIGITS = /^\d+$/;
/** The only host each kind of stored link may point at. */
const LINK_HOSTS: Record<string, string> = {
  wikidata: "www.wikidata.org",
  steam: "store.steampowered.com",
  wikipedia: "en.wikipedia.org",
};
const FACT_HOSTS = new Set([LINK_HOSTS.wikidata, LINK_HOSTS.steam]);

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export const sha256Hex = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/** JSON with object keys sorted at every level (sample-check.mjs canonicalJson). */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (isObj(v))
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

/** A file's bytes, its SHA-256 and its JSON Lines records. Errors name the file and line only. */
function readJsonlFile(file: string): { sha256: string; records: unknown[] } {
  const name = path.basename(file);
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch {
    return refuse(`${name} could not be read`);
  }
  const records: unknown[] = [];
  bytes
    .toString("utf8")
    .split("\n")
    .forEach((line, i) => {
      if (!line.trim()) return;
      try {
        records.push(JSON.parse(line));
      } catch {
        refuse(`${name}: line ${i + 1} is not JSON`);
      }
    });
  return { sha256: sha256Hex(bytes), records };
}

function readJsonFile(file: string): { text: string; value: unknown } {
  const name = path.basename(file);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return refuse(`${name} could not be read`);
  }
  try {
    return { text, value: JSON.parse(text) };
  } catch {
    return refuse(`${name} is not JSON`);
  }
}

/** An https link to the one host allowed for its kind, or null. Anything else refuses. */
function checkLink(v: unknown, host: string | Set<string>, what: string): string | null {
  if (v === null || v === undefined) return null;
  let u: URL | null;
  try {
    u = typeof v === "string" ? new URL(v) : null;
  } catch {
    u = null;
  }
  const ok =
    u &&
    u.protocol === "https:" &&
    (typeof host === "string" ? u.hostname === host : host.has(u.hostname));
  if (!ok || u?.username || u?.password || u?.port) refuse(`${what} is not an allowed source link`);
  return v as string;
}

// --- Facts ------------------------------------------------------------------

export type CatalogueFactsOptions = {
  wikidataFile: string;
  agreementFile: string;
  reviewConfirmed: boolean;
  now?: Date;
};

/**
 * Loads every Wikidata item as a CatalogueGames row (title, the Steam app the agreement step
 * compared, the Wikidata revision link), and replaces each agreement item's CatalogueFacts with
 * its `agree` fields. `partial`, `conflict`, `distinct`, `single` and `none` fields are never
 * promoted (SOURCES.md). Games and facts not in these files are left as they are.
 */
export function promoteCatalogueFacts(db: DatabaseType, options: CatalogueFactsOptions) {
  if (!options.reviewConfirmed) refuse("review confirmation is required for promotion");
  const now = (options.now ?? new Date()).toISOString();

  const games = new Map<string, { title: string | null; url: string; steam: string | null }>();
  for (const w of readJsonlFile(options.wikidataFile).records) {
    if (!isObj(w) || typeof w.qid !== "string" || !QID.test(w.qid))
      refuse("a Wikidata record has no valid qid");
    const r = w as Obj & { qid: string };
    if (games.has(r.qid)) refuse(`the Wikidata file lists ${r.qid} twice`);
    const src = isObj(r.source) ? r.source : {};
    const url =
      checkLink(src.revision_url, LINK_HOSTS.wikidata, `${r.qid}'s Wikidata link`) ??
      checkLink(src.url, LINK_HOSTS.wikidata, `${r.qid}'s Wikidata link`) ??
      refuse(`${r.qid} has no Wikidata link`);
    if (r.label !== null && r.label !== undefined && typeof r.label !== "string")
      refuse(`${r.qid}'s label is not text`);
    games.set(r.qid, { title: (r.label as string | null | undefined) ?? null, url, steam: null });
  }
  if (!games.size) refuse("the Wikidata file has no records");

  const facts: Array<[string, string, string, string | null, string]> = [];
  const replaced = new Set<string>();
  const perField: Record<string, number> = Object.fromEntries(
    CATALOGUE_FACT_FIELDS.map((f) => [f, 0]),
  );
  for (const a of readJsonlFile(options.agreementFile).records) {
    if (!isObj(a) || typeof a.qid !== "string" || !QID.test(a.qid))
      refuse("an agreement record has no valid qid");
    const r = a as Obj & { qid: string };
    const game = games.get(r.qid) ?? refuse(`agreement item ${r.qid} is not in the Wikidata file`);
    if (replaced.has(r.qid)) refuse(`the agreement file lists ${r.qid} twice`);
    replaced.add(r.qid);
    if (r.steam_appid !== null && r.steam_appid !== undefined) {
      if (!DIGITS.test(String(r.steam_appid))) refuse(`${r.qid}'s Steam app ID is not a number`);
      game.steam = String(r.steam_appid);
    }
    if (!isObj(r.fields)) refuse(`${r.qid} has no fields`);
    for (const field of CATALOGUE_FACT_FIELDS) {
      const f = (r.fields as Obj)[field];
      if (!isObj(f) || typeof f.status !== "string") refuse(`${r.qid}.${field} has no status`);
      const fr = f as Obj;
      if (fr.status !== "agree") continue;
      if (fr.value === null || fr.value === undefined)
        refuse(`${r.qid}.${field} agrees on no value`);
      if (!Array.isArray(fr.sources) || !fr.sources.length)
        refuse(`${r.qid}.${field} has no source links`);
      for (const s of fr.sources as unknown[])
        if (!checkLink(isObj(s) ? s.url : undefined, FACT_HOSTS, `a source of ${r.qid}.${field}`))
          refuse(`a source of ${r.qid}.${field} has no link`);
      facts.push([
        r.qid,
        field,
        JSON.stringify(fr.value as Json),
        fr.basis === undefined || fr.basis === null ? null : JSON.stringify(fr.basis as Json),
        JSON.stringify(fr.sources as Json),
      ]);
      perField[field]++;
    }
  }

  const upsertGame = db.prepare(
    `INSERT INTO CatalogueGames (qid, title, steam_appid, wikidata_url, loaded_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(qid) DO UPDATE SET title = excluded.title, steam_appid = excluded.steam_appid,
       wikidata_url = excluded.wikidata_url, loaded_at = excluded.loaded_at`,
  );
  const clearFacts = db.prepare("DELETE FROM CatalogueFacts WHERE qid = ?");
  const insertFact = db.prepare(
    `INSERT INTO CatalogueFacts (qid, field, value, basis, sources, loaded_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    for (const [qid, g] of games) upsertGame.run(qid, g.title, g.steam, g.url, now);
    for (const qid of replaced) clearFacts.run(qid);
    for (const f of facts) insertFact.run(...f, now);
  })();
  return {
    games: games.size,
    items_compared: replaced.size,
    facts: facts.length,
    per_field: perField,
  };
}

// --- Drafts -----------------------------------------------------------------

export type CatalogueDraftsOptions = {
  kind: CatalogueKind;
  /** The draft files, in the order the sample was drawn from them. */
  draftFiles: string[];
  /** The sample-check summary, beside its sheet and meta file. */
  summaryFile: string;
  reviewConfirmed: boolean;
  now?: Date;
};

type DraftRecord = Obj & {
  qid: string;
  at: string;
  status: string;
  generated: unknown;
};

/** The latest record per game for one kind (sample-check.mjs latestOk, before its ok filter). */
export function latestDrafts(recordLists: unknown[][], kind: CatalogueKind) {
  const latest = new Map<string, DraftRecord>();
  for (const records of recordLists)
    for (const r of records) {
      if (!isObj(r) || r.schema !== "mgpl-enrichment/1")
        refuse("a record is not mgpl-enrichment/1");
      if (r.task !== kind) continue;
      if (typeof r.qid !== "string" || !QID.test(r.qid)) refuse("a record has no valid qid");
      if (typeof r.at !== "string") refuse("a record has no time");
      const prev = latest.get(r.qid);
      if (!prev || r.at >= prev.at) latest.set(r.qid, r as DraftRecord);
    }
  return latest;
}

/** The text a reviewer checked: the description, or the generated values as canonical JSON. */
export function catalogueDraftText(r: DraftRecord, kind: CatalogueKind): string {
  const g = r.generated;
  if (kind === "description") {
    const d = isObj(g) ? g.description : undefined;
    if (typeof d !== "string" || !d.trim()) refuse(`${r.qid}'s description is empty`);
    return d as string;
  }
  if (!isObj(g)) refuse(`${r.qid} has no generated values`);
  return canonicalJson(g);
}

/** The value promoted for an ok draft, checked against the options the model was given. */
function draftValue(r: DraftRecord, kind: CatalogueKind): Obj {
  const g = r.generated;
  if (!isObj(g)) return refuse(`${r.qid} has no generated values`);
  if (kind === "description") {
    catalogueDraftText(r, kind);
    return { description: g.description };
  }
  const allowed = kind === "friction" ? FRICTION_VALUES : GENRE_VALUES;
  const keys = Object.keys(g).sort();
  if (keys.join() !== Object.keys(allowed).sort().join())
    refuse(`${r.qid}'s ${kind} draft does not have the expected fields`);
  for (const k of keys)
    if (typeof g[k] !== "string" || !allowed[k].includes(g[k] as string))
      refuse(`${r.qid}'s ${kind} draft has a value outside the options for ${k}`);
  return { ...g };
}

/** Steam's sourced friction facts, as enrich-gemini.mjs copies them beside the draft. */
function sourcedFacts(r: DraftRecord): Obj | null {
  if (r.sourced === undefined || r.sourced === null) return null;
  if (!isObj(r.sourced)) return refuse(`${r.qid}'s sourced facts are not an object`);
  const source = checkLink(r.sourced.source, LINK_HOSTS.steam, `${r.qid}'s Steam link`);
  // A Steam fact that can replace a drafted value must carry its link (SOURCES.md: every fact
  // keeps a link to the source it came from).
  if (r.sourced.save_anytime === true && !source)
    refuse(`${r.qid}'s Steam "Save Anytime" fact has no Steam link`);
  return r.sourced;
}

const SHEET_VERDICTS = ["correct", "minor", "wrong", "unverifiable"] as const;

/** RFC 4180 CSV, comma-separated, tolerating a byte-order mark and LF or CRLF (sample-check.mjs
 * parseCsv). */
export function parseSheetCsv(text: string): string[][] {
  const src = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      cell += c;
      i++;
      continue;
    }
    if (c === '"') {
      if (cell !== "") refuse("the sheet has a quote inside an unquoted cell");
      quoted = true;
      i++;
    } else if (c === ",") {
      row.push(cell);
      cell = "";
      i++;
    } else if (c === "\r" || c === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i += c === "\r" && src[i + 1] === "\n" ? 2 : 1;
    } else {
      cell += c;
      i++;
    }
  }
  if (quoted) refuse("the sheet ends inside a quoted cell");
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

/** The draft cell is the drawn text, or that text with the apostrophe sample-check.mjs adds to a
 * cell a spreadsheet would read as a formula (sample-check.mjs draftMatches). */
function draftCellMatches(cell: string, hash: unknown): boolean {
  if (sha256Hex(cell) === hash) return true;
  return (
    cell.startsWith("'") && /^[=+\-@\t\r]/.test(cell.slice(1)) && sha256Hex(cell.slice(1)) === hash
  );
}

/**
 * The verdicts, counted from the sheet itself, after checking that the meta file holds exactly
 * SAMPLE_LINE.of distinct rows (numbers 1 to n, distinct games, each with a draft hash) and that
 * the sheet has those rows and no others, each with the game and draft that were drawn.
 */
function countSheet(sheetText: string, rows: unknown[]) {
  if (rows.length !== SAMPLE_LINE.of)
    refuse(`the sample has ${rows.length} rows, not ${SAMPLE_LINE.of}`);
  const byN = new Map<string, { qid: string; text_sha256: string }>();
  const seenGames = new Set<string>();
  for (const r of rows) {
    const o = isObj(r) ? r : {};
    const n = o.n;
    if (
      !Number.isInteger(n) ||
      (n as number) < 1 ||
      (n as number) > SAMPLE_LINE.of ||
      typeof o.qid !== "string" ||
      !QID.test(o.qid) ||
      typeof o.text_sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(o.text_sha256)
    )
      refuse("a row of the meta file is malformed");
    if (byN.has(String(n)) || seenGames.has(o.qid as string))
      refuse("the meta file repeats a row or a game");
    byN.set(String(n), { qid: o.qid as string, text_sha256: o.text_sha256 as string });
    seenGames.add(o.qid as string);
  }
  const table = parseSheetCsv(sheetText);
  const header = (table[0] ?? []).map((h) => h.trim());
  const col = (name: string) => {
    const i = header.indexOf(name);
    return i < 0 ? refuse(`the sheet has no "${name}" column`) : i;
  };
  const [cn, cq, ch, cd, cv] = ["n", "qid", "text_sha256", "draft", "verdict"].map(col);
  const body = table.slice(1);
  if (body.length !== rows.length) refuse("the sheet's rows are not the meta file's rows");
  const counts: Record<string, number> = {
    correct: 0,
    minor: 0,
    wrong: 0,
    unverifiable: 0,
    unchecked: 0,
  };
  const seen = new Set<string>();
  for (const row of body) {
    const n = (row[cn] ?? "").trim();
    const m = byN.get(n);
    if (!m || seen.has(n)) refuse("the sheet's rows are not the meta file's rows");
    seen.add(n);
    if (
      (row[cq] ?? "").trim() !== m!.qid ||
      (row[ch] ?? "").trim() !== m!.text_sha256 ||
      !draftCellMatches(row[cd] ?? "", m!.text_sha256)
    )
      refuse(`sheet row ${n} does not match the drawn record`);
    const v = (row[cv] ?? "").trim().toLowerCase();
    if (v === "") counts.unchecked++;
    else if ((SHEET_VERDICTS as readonly string[]).includes(v)) counts[v]++;
    else refuse(`sheet row ${n} has a verdict that is not one of ${SHEET_VERDICTS.join(", ")}`);
  }
  return counts;
}

/**
 * Where Steam states a fact that answers a draft field, Steam's fact wins (SOURCES.md: a value
 * with a source link is never replaced by a generated one). The one such field today: Steam's
 * "Save Anytime" category (79) answers `save_system` as `save_anywhere`. Steam not listing a
 * category is not evidence, so it changes nothing.
 */
export function applySteamFacts(value: Obj, sourced: Obj | null): Record<string, Obj> {
  const overrides: Record<string, Obj> = {};
  if (sourced?.save_anytime === true && value.save_system !== "save_anywhere") {
    overrides.save_system = {
      draft: (value.save_system as Json) ?? null,
      value: "save_anywhere",
      basis: "Steam category 79 (Save Anytime)",
      source: (sourced.source as Json) ?? null,
    };
    value.save_system = "save_anywhere";
  }
  return overrides;
}

/** The accepted sample-check summary, with its sheet and meta file checked against it. */
function acceptedSample(summaryFile: string, kind: CatalogueKind) {
  const { text, value } = readJsonFile(summaryFile);
  const s = isObj(value) ? value : refuse("the summary is not a sample-check summary");
  if (s.schema !== "mgpl-sample-check-summary/1")
    refuse("the summary is not a sample-check summary");
  if (s.kind !== kind) refuse(`the summary is for ${String(s.kind)}, not ${kind}`);
  const by = typeof s.accepted_by === "string" ? s.accepted_by.trim() : "";
  const at = typeof s.accepted_at === "string" ? s.accepted_at.trim() : "";
  if (!by || !at)
    refuse("the sample check has not been accepted: accepted_by and accepted_at are empty");
  if (Number.isNaN(Date.parse(at))) refuse("accepted_at is not a date");
  const counts = isObj(s.counts) ? s.counts : refuse("the summary has no counts");
  if (
    s.n !== SAMPLE_LINE.of ||
    s.complete !== true ||
    s.meets_line !== true ||
    counts.unchecked !== 0 ||
    typeof counts.wrong !== "number" ||
    counts.wrong > SAMPLE_LINE.max_wrong
  )
    refuse("the summary does not meet the line: 100 rows, every row checked, at most 3 wrong");
  for (const k of ["correct", "minor", "wrong", "unverifiable", "unchecked"])
    if (!Number.isInteger(counts[k]) || (counts[k] as number) < 0)
      refuse("the summary's counts are not whole numbers");
  const sheetName = typeof s.sheet === "string" ? s.sheet : "";
  if (!/^[^/\\]+\.csv$/.test(sheetName) || sheetName.startsWith("."))
    refuse("the summary does not name its sheet");
  const dir = path.dirname(summaryFile);
  const sheet = path.join(dir, sheetName);
  const metaFile = sheet.replace(/\.csv$/, ".meta.json");
  let sheetBytes: Buffer;
  try {
    sheetBytes = readFileSync(sheet);
  } catch {
    return refuse(`${sheetName} could not be read`);
  }
  if (sha256Hex(sheetBytes) !== s.sheet_sha256) refuse("the sheet has changed since it was scored");
  const meta = readJsonFile(metaFile);
  if (sha256Hex(meta.text) !== s.meta_sha256)
    refuse("the meta file has changed since it was scored");
  const m = isObj(meta.value)
    ? meta.value
    : refuse("the meta file is not a sample-check meta file");
  if (
    m.schema !== "mgpl-sample-check/1" ||
    m.kind !== kind ||
    m.seed !== s.seed ||
    m.n !== s.n ||
    !Array.isArray(m.rows) ||
    canonicalJson(m.inputs) !== canonicalJson(s.inputs)
  )
    refuse("the meta file does not match the summary");
  // The summary's counts are what the operator read when accepting, but anyone who can edit the
  // summary can edit them. So the verdicts are counted again from the sheet, which must hold the
  // drawn rows, and the count must equal the summary's, on which the line was judged above.
  const recount = countSheet(sheetBytes.toString("utf8"), m.rows as unknown[]);
  for (const k of Object.keys(recount))
    if (recount[k] !== counts[k]) refuse("the summary's counts are not the sheet's verdicts");
  const inputs = Array.isArray(s.inputs) ? s.inputs : refuse("the summary lists no inputs");
  return {
    summarySha256: sha256Hex(text),
    seed: String(s.seed),
    acceptedBy: by,
    inputs: inputs as Array<{ file?: unknown; sha256?: unknown }>,
    rows: m.rows as Array<{ qid?: unknown; text_sha256?: unknown }>,
  };
}

/**
 * Promotes the latest `ok` draft of one kind per game from the draft files, under an accepted
 * sample check of exactly those files. Refuses unless:
 * - review is confirmed;
 * - the summary is accepted (accepted_by and accepted_at filled in by the operator), complete,
 *   for this kind, and within the line;
 * - the sheet and meta file are the ones scored (their SHA-256);
 * - the draft files are the ones the sample was drawn from, in the same order (name and SHA-256);
 * - every sampled draft is still each game's latest `ok` draft, with the text that was checked;
 * - every promoted game is already in CatalogueGames (promoteCatalogueFacts runs first).
 *
 * A game whose latest record is `rejected`, `insufficient` or `failed` gets no draft, and any
 * draft of this kind it had is withdrawn. Games not in the files are left as they are.
 */
export function promoteCatalogueDrafts(db: DatabaseType, options: CatalogueDraftsOptions) {
  if (!options.reviewConfirmed) refuse("review confirmation is required for promotion");
  const kind = options.kind;
  if (!CATALOGUE_KINDS.includes(kind)) refuse("unknown kind");
  if (!options.draftFiles?.length) refuse("give the draft files the sample was drawn from");
  const now = (options.now ?? new Date()).toISOString();
  const sample = acceptedSample(options.summaryFile, kind);

  const files = options.draftFiles.map((f) => ({ name: path.basename(f), ...readJsonlFile(f) }));
  const given = files.map((f) => `${f.name}\u0000${f.sha256}`).join("\n");
  const drawn = sample.inputs.map((i) => `${String(i.file)}\u0000${String(i.sha256)}`).join("\n");
  if (given !== drawn)
    refuse("the draft files are not the ones the sample was drawn from (names, hashes and order)");

  const latest = latestDrafts(
    files.map((f) => f.records),
    kind,
  );
  for (const row of sample.rows) {
    const r = typeof row.qid === "string" ? latest.get(row.qid) : undefined;
    if (!r || r.status !== "ok" || sha256Hex(catalogueDraftText(r, kind)) !== row.text_sha256)
      refuse("a sampled draft is not its game's latest ok draft with the text that was checked");
  }

  const known = db.prepare("SELECT 1 FROM CatalogueGames WHERE qid = ?");
  const rows: unknown[][] = [];
  const withdraw: string[] = [];
  let missing = 0;
  let overridden = 0;
  const statuses: Record<string, number> = {};
  for (const [qid, r] of latest) {
    statuses[r.status] = (statuses[r.status] ?? 0) + 1;
    if (r.status !== "ok") {
      withdraw.push(qid);
      continue;
    }
    if (r.label !== "generated") refuse(`${qid}'s draft is not labelled generated`);
    if (!known.get(qid)) {
      missing++;
      continue;
    }
    const value = draftValue(r, kind);
    const sourced = kind === "friction" ? sourcedFacts(r) : null;
    const overrides = kind === "friction" ? applySteamFacts(value, sourced) : {};
    if (Object.keys(overrides).length) overridden++;
    const inputs = isObj(r.inputs) ? r.inputs : {};
    const links = {
      wikidata: checkLink(inputs.wikidata, LINK_HOSTS.wikidata, `${qid}'s Wikidata link`),
      steam: checkLink(inputs.steam, LINK_HOSTS.steam, `${qid}'s Steam link`),
      wikipedia: checkLink(inputs.wikipedia, LINK_HOSTS.wikipedia, `${qid}'s Wikipedia link`),
    };
    if (typeof r.model !== "string" || !r.model) refuse(`${qid}'s draft names no model`);
    if (typeof r.prompt_version !== "string" || !r.prompt_version)
      refuse(`${qid}'s draft names no prompt version`);
    rows.push([
      qid,
      kind,
      JSON.stringify(value),
      sourced ? JSON.stringify(sourced) : null,
      Object.keys(overrides).length ? JSON.stringify(overrides) : null,
      sha256Hex(catalogueDraftText(r, kind)),
      JSON.stringify(links),
      r.model,
      r.prompt_version,
      typeof r.run_id === "string" ? r.run_id : null,
      typeof r.attempt_id === "string" ? r.attempt_id : null,
      r.at,
    ]);
  }
  if (missing)
    refuse(`${missing} drafted games are not in CatalogueGames; promote the catalogue facts first`);

  const upsert = db.prepare(
    `INSERT INTO CatalogueDrafts (qid, kind, value, label, sourced, overrides, text_sha256, links,
       model, prompt_version, run_id, attempt_id, drafted_at, sample_summary_sha256, sample_seed,
       accepted_by, promoted_at)
     VALUES (?, ?, ?, 'generated', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(qid, kind) DO UPDATE SET value = excluded.value, label = excluded.label,
       sourced = excluded.sourced, overrides = excluded.overrides,
       text_sha256 = excluded.text_sha256, links = excluded.links, model = excluded.model,
       prompt_version = excluded.prompt_version, run_id = excluded.run_id,
       attempt_id = excluded.attempt_id, drafted_at = excluded.drafted_at,
       sample_summary_sha256 = excluded.sample_summary_sha256, sample_seed = excluded.sample_seed,
       accepted_by = excluded.accepted_by, promoted_at = excluded.promoted_at`,
  );
  const remove = db.prepare("DELETE FROM CatalogueDrafts WHERE qid = ? AND kind = ?");
  const withdrawn = db.transaction(() => {
    for (const row of rows)
      upsert.run(...row, sample.summarySha256, sample.seed, sample.acceptedBy, now);
    let n = 0;
    for (const qid of withdraw) n += remove.run(qid, kind).changes;
    return n;
  })();
  return {
    kind,
    promoted: rows.length,
    overridden_by_steam: overridden,
    withdrawn,
    latest_status: statuses,
    sample_seed: sample.seed,
  };
}

// --- Description corrections ---
// WU-034: isolated correction contract; generation promoters above stay unchanged.
import Database from "better-sqlite3";
import { CATALOGUE_DESCRIPTION_REVISION_DDL } from "../catalogueRevisionSchema";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync, writeFileSync } from "node:fs";

export const CATALOGUE_DRAFT_COLUMNS = [
  "qid",
  "kind",
  "value",
  "label",
  "sourced",
  "overrides",
  "text_sha256",
  "links",
  "model",
  "prompt_version",
  "run_id",
  "attempt_id",
  "drafted_at",
  "sample_summary_sha256",
  "sample_seed",
  "accepted_by",
  "promoted_at",
] as const;
type DraftRow = Record<(typeof CATALOGUE_DRAFT_COLUMNS)[number], string | null>;
type CorrectionInputName =
  "corrections" | "before_images" | "guards" | "approval" | "pilot_approval" | "approval_export";
export type CorrectionFiles = Record<CorrectionInputName, string>;
export type CorrectionHashes = Record<CorrectionInputName, string>;
const INPUT_NAMES: CorrectionInputName[] = [
  "corrections",
  "before_images",
  "guards",
  "approval",
  "pilot_approval",
  "approval_export",
];
const HEX = /^[0-9a-f]{64}$/;
const BATCH_TABLE = "CatalogueDescriptionRevisionBatches";
const REVISION_TABLE = "CatalogueDescriptionRevisions";
const JOURNAL_TABLES = [BATCH_TABLE, REVISION_TABLE];
const APPROVAL_REFS = ["OPERATOR-APPROVAL-20261023.json", "batch-01/OPERATOR-APPROVAL.json"];
function correctionRefuse(code: string): never {
  return refuse(code);
}
function wellFormed(s: string) {
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(s);
}
function exactKeys(v: unknown, keys: readonly string[], name = "input"): asserts v is Obj {
  if (!isObj(v) || Object.keys(v).sort().join("\0") !== [...keys].sort().join("\0"))
    correctionRefuse(`INPUT_SHAPE ${name} keys`);
}
function shape(v: unknown, schema: Record<string, string>, name: string) {
  exactKeys(v, Object.keys(schema), name);
  for (const [key, type] of Object.entries(schema)) {
    if (type === "array" ? !Array.isArray(v[key]) : typeof v[key] !== type)
      correctionRefuse(`INPUT_SHAPE ${name} ${key}`);
  }
}
function stringField(v: unknown, hex = false): asserts v is string {
  if (typeof v !== "string" || !v.trim() || (hex && !HEX.test(v)))
    correctionRefuse("INPUT_SHAPE string");
}
function qids(v: unknown): string[] {
  if (!Array.isArray(v) || v.some((q) => typeof q !== "string" || !QID.test(q)))
    correctionRefuse("INPUT_SHAPE qid");
  if (new Set(v).size !== v.length) correctionRefuse("DUPLICATE_TARGET");
  return v;
}
function numericQid(a: string, b: string) {
  const x = BigInt(a.slice(1));
  const y = BigInt(b.slice(1));
  return x < y ? -1 : x > y ? 1 : 0;
}
function equal(a: unknown, b: unknown) {
  return canonicalJson(a) === canonicalJson(b);
}
function setEqual(a: string[], b: string[]) {
  return equal([...a].sort(), [...b].sort());
}
export function draftRowDigest(row: unknown): string {
  exactKeys(row, CATALOGUE_DRAFT_COLUMNS);
  for (const value of Object.values(row))
    if (value !== null && (typeof value !== "string" || !wellFormed(value)))
      correctionRefuse("MALFORMED_VALUE");
  return sha256Hex(canonicalJson(row));
}
export function parseDescriptionValue(value: unknown): string {
  if (typeof value !== "string") correctionRefuse("MALFORMED_VALUE");
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return correctionRefuse("MALFORMED_VALUE");
  }
  if (
    !isObj(parsed) ||
    Object.keys(parsed).join() !== "description" ||
    typeof parsed.description !== "string" ||
    !parsed.description.trim() ||
    !wellFormed(parsed.description) ||
    value !== JSON.stringify({ description: parsed.description })
  )
    correctionRefuse("MALFORMED_VALUE");
  return parsed.description;
}
function liveDraft(db: DatabaseType, qid: string, code: string): DraftRow {
  const row = db
    .prepare("SELECT * FROM CatalogueDrafts WHERE qid = ? AND kind = 'description'")
    .get(qid) as DraftRow | undefined;
  if (!row) correctionRefuse(code);
  const types = db
    .prepare(
      `SELECT ${CATALOGUE_DRAFT_COLUMNS.map((c) => `typeof("${c}")`).join(",")} FROM CatalogueDrafts WHERE qid = ? AND kind = 'description'`,
    )
    .raw()
    .get(qid) as string[];
  if (types.some((t) => t !== "text" && t !== "null")) correctionRefuse("MALFORMED_VALUE");
  draftRowDigest(row);
  return row;
}
export type ScopeDigest = {
  contract: string;
  schema_sha256: string;
  tables: Record<string, { rows: number; sha256: string }>;
  drafts_targets: { rows: number; sha256: string };
  full_sha256: string;
  excl_sha256: string;
};
// SQL identifiers come solely from SQLite's schema inventory and are quoted as identifiers.
const quoteIdentifier = (s: string) => `"${s.replace(/"/g, '""')}"`;
export function scopeDigest(db: DatabaseType, targetQids: readonly string[]): ScopeDigest {
  const inventory = db
    .prepare("SELECT name, type, wr FROM pragma_table_list WHERE schema = 'main'")
    .all() as { name: string; type: string; wr: number }[];
  const catalogues = inventory.filter(
    (t) => ["sqlite_schema", "sqlite_master"].includes(t.name) && t.type === "table",
  );
  if (catalogues.length !== 1) correctionRefuse("SCOPE_UNSUPPORTED");
  const schema = db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE tbl_name NOT IN (?, ?) ORDER BY type, name",
    )
    .all(...JOURNAL_TABLES);
  const schema_sha256 = sha256Hex(schema.map((r) => canonicalJson(r) + "\n").join(""));
  const tables: ScopeDigest["tables"] = {};
  const targets = new Set(targetQids);
  const targetHash = createHash("sha256");
  let targetRows = 0;
  for (const t of inventory.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (catalogues.includes(t) || JOURNAL_TABLES.includes(t.name)) continue;
    if (
      /^sqlite_/i.test(t.name) &&
      !(t.type === "table" && ["sqlite_sequence", "sqlite_stat1", "sqlite_stat4"].includes(t.name))
    )
      correctionRefuse("SCOPE_UNSUPPORTED");
    if (t.type === "view") continue;
    if (t.type === "virtual") {
      const sql = (
        db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(t.name) as { sql: string }
      )?.sql;
      if (
        !/^CREATE\s+VIRTUAL\s+TABLE\s+(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[^\s(]+)\s+USING\s+(?:fts3|fts4|fts5|rtree)\s*(?:\(|$)/i.test(
          sql ?? "",
        )
      )
        correctionRefuse("SCOPE_UNSUPPORTED");
      continue;
    }
    if (!["table", "shadow"].includes(t.type)) correctionRefuse("SCOPE_UNSUPPORTED");
    const columns = db
      .prepare("SELECT name, pk FROM pragma_table_xinfo(?) ORDER BY cid")
      .all(t.name) as { name: string; pk: number }[];
    if (columns.some((c) => c.name.toLowerCase() === "_rowid_"))
      correctionRefuse("SCOPE_UNSUPPORTED");
    const cells = columns.map((c) => {
      const id = quoteIdentifier(c.name);
      return `typeof(${id}), CASE WHEN typeof(${id}) = 'text' THEN CAST(${id} AS BLOB) ELSE ${id} END`;
    });
    const pk = columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
    if (t.wr && !pk.length) correctionRefuse("SCOPE_UNSUPPORTED");
    const sql = `SELECT ${t.wr ? "" : "_rowid_, "}${cells.join(", ")} FROM ${quoteIdentifier(t.name)} ORDER BY ${t.wr ? pk.map((c) => quoteIdentifier(c.name)).join(", ") : "_rowid_"}`;
    const hash = createHash("sha256");
    let rows = 0;
    for (const raw of db.prepare(sql).safeIntegers(true).raw().iterate() as Iterable<unknown[]>) {
      const encoded: unknown[] = [];
      let start = 0;
      if (!t.wr) {
        encoded.push(["i", String(raw[0])]);
        start = 1;
      }
      for (let i = start; i < raw.length; i += 2) {
        const type = raw[i];
        const value = raw[i + 1];
        if (type === "null") encoded.push(["n"]);
        else if (type === "integer") encoded.push(["i", String(value)]);
        else if (type === "real") {
          const bytes = Buffer.alloc(8);
          bytes.writeDoubleBE(Number(value));
          encoded.push(["r", bytes.toString("hex")]);
        } else if ((type === "text" || type === "blob") && Buffer.isBuffer(value))
          encoded.push([type === "text" ? "t" : "b", value.toString("hex")]);
        else correctionRefuse("SCOPE_UNSUPPORTED");
      }
      const line = canonicalJson(encoded) + "\n";
      const q = columns.findIndex((c) => c.name === "qid");
      const k = columns.findIndex((c) => c.name === "kind");
      const isTarget =
        t.name === "CatalogueDrafts" &&
        q >= 0 &&
        k >= 0 &&
        Buffer.isBuffer(raw[start + 2 * q + 1]) &&
        targets.has((raw[start + 2 * q + 1] as Buffer).toString("utf8")) &&
        Buffer.isBuffer(raw[start + 2 * k + 1]) &&
        (raw[start + 2 * k + 1] as Buffer).toString("utf8") === "description";
      if (isTarget) {
        targetHash.update(line);
        targetRows++;
      } else {
        hash.update(line);
        rows++;
      }
    }
    tables[t.name] = { rows, sha256: hash.digest("hex") };
  }
  const base = { contract: "mgpl-sqlite-scope/3", schema_sha256, tables };
  const drafts_targets = { rows: targetRows, sha256: targetHash.digest("hex") };
  return {
    ...base,
    drafts_targets,
    full_sha256: sha256Hex(canonicalJson({ ...base, drafts_targets })),
    excl_sha256: sha256Hex(canonicalJson(base)),
  };
}
const JOURNAL_QUERY = `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE tbl_name IN ('CatalogueDescriptionRevisionBatches', 'CatalogueDescriptionRevisions') OR name IN ('CatalogueDescriptionRevisionBatches', 'CatalogueDescriptionRevisions', 'idx_catalogue_description_revisions_qid', 'catalogue_description_revision_batches_no_update', 'catalogue_description_revision_batches_no_delete', 'catalogue_description_revisions_no_update', 'catalogue_description_revisions_no_delete') ORDER BY type, name`;
let referenceJournal: unknown;
export function verifyCorrectionSchema(db: DatabaseType, writing = false): "absent" | "exact" {
  if (!referenceJournal) {
    const reference = new Database(":memory:");
    try {
      reference.exec(CATALOGUE_DESCRIPTION_REVISION_DDL);
      referenceJournal = reference.prepare(JOURNAL_QUERY).all();
    } finally {
      reference.close();
    }
  }
  const columns = db
    .prepare(
      'SELECT cid, name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid',
    )
    .all("CatalogueDrafts");
  const nullable = new Set(["sourced", "overrides", "run_id", "attempt_id"]);
  const expected = CATALOGUE_DRAFT_COLUMNS.map((name, cid) => ({
    cid,
    name,
    type: "TEXT",
    notnull: nullable.has(name) ? 0 : 1,
    dflt_value: null,
    pk: cid < 2 ? cid + 1 : 0,
    hidden: 0,
  }));
  const table = db
    .prepare(
      "SELECT type, wr FROM pragma_table_list WHERE schema = 'main' AND name = 'CatalogueDrafts'",
    )
    .all();
  const triggers = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'CatalogueDrafts'")
    .get();
  if (!equal(columns, expected) || !equal(table, [{ type: "table", wr: 0 }]) || triggers)
    correctionRefuse("SCHEMA_MISMATCH");
  if (hasTable(db, "CatalogueEmbeddings")) {
    const c = db
      .prepare(
        "SELECT name FROM pragma_table_xinfo('CatalogueEmbeddings') WHERE name IN ('qid', 'description_sha256')",
      )
      .all();
    if (c.length !== 2) correctionRefuse("SCHEMA_MISMATCH");
  }
  if (
    (db.prepare("SELECT count(*) AS n FROM sqlite_temp_master").get() as { n: number }).n !== 0 ||
    (writing && db.pragma("foreign_keys", { simple: true }) !== 1)
  )
    correctionRefuse("SCHEMA_MISMATCH");
  const objects = db.prepare(JOURNAL_QUERY).all();
  if (!objects.length) return "absent";
  if (!equal(objects, referenceJournal)) correctionRefuse("SCHEMA_MISMATCH");
  return "exact";
}
function hasTable(db: DatabaseType, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

const CORRECTION_INPUT_SHAPES: Record<string, unknown> = {
  corrections: {
    status: "string",
    database: "string",
    approval_export_sha256: "string",
    target_count: "number",
    records: {
      type: "array",
      count: 66,
      item_shapes: [
        {
          qid: "string",
          title: "string",
          expected_description_sha256: "string",
          expected_full_row_sha256: "string",
          approved_description: "string",
          approved_description_sha256: "string",
          before_image_file: "string",
          approval_file: "string",
        },
      ],
    },
    untouched_guards: "string",
    hold_qids: { type: "array", count: 4, item_shapes: ["string"] },
    applied: "boolean",
  },
  before_images: {
    status: "string",
    rows: {
      type: "array",
      count: 66,
      item_shapes: [
        {
          qid: "string",
          kind: "string",
          value: "string",
          label: "string",
          sourced: "null",
          overrides: "null",
          text_sha256: "string",
          links: "string",
          model: "string",
          prompt_version: "string",
          run_id: "string",
          attempt_id: "string",
          drafted_at: "string",
          sample_summary_sha256: "string",
          sample_seed: "string",
          accepted_by: "string",
          promoted_at: "string",
        },
      ],
    },
  },
  guards: {
    status: "string",
    rows: {
      type: "array",
      count: 70,
      item_shapes: [
        { group: "string", qid: "string", row_present: "boolean", row_digest_sha256: "string" },
      ],
    },
  },
  approval: {
    status: "string",
    recorded_at_utc: "string",
    authority: "string",
    operator_message: "string",
    approval_scope: "string",
    final_recommendations_sha256: "string",
    final_report_sha256: "string",
    prior_pilot_approval_file: "string",
    approved_new_qids: { type: "array", count: 127, item_shapes: ["string"] },
    approved_new_revisions: "number",
    approved_new_retentions: "number",
    holds: { type: "array", count: 4, item_shapes: [{ qid: "string", title: "string" }] },
    catalogue_writeback: "boolean",
    reviewed_artifact_integrity_matches: "number",
  },
  approval_export: {
    status: "string",
    source_recommendations_sha256: "string",
    approval_file: "string",
    revisions: {
      type: "array",
      count: 66,
      item_shapes: [
        {
          qid: "string",
          title: "string",
          original_description_sha256: "string",
          approved_description: "string",
          approved_description_sha256: "string",
          approval_file: "string",
          applied: "boolean",
        },
      ],
    },
    retentions: {
      type: "array",
      count: 66,
      item_shapes: [{ qid: "string", title: "string", approved_description_sha256: "string" }],
    },
    holds: { type: "array", count: 4, item_shapes: [{ qid: "string", title: "string" }] },
    catalogue_writeback: "boolean",
  },
  pilot_approval: {
    status: "string",
    evidence: "string",
    operator_message: "string",
    approved_qids: { type: "array", count: 5, item_shapes: ["string"] },
    approved_recommendations_sha256: "string",
    catalogue_writeback: "boolean",
  },
};
function surveyedShape(value: unknown, schema: unknown, name: string): void {
  if (typeof schema === "string") {
    if (schema === "null" ? value !== null : typeof value !== schema)
      correctionRefuse(`INPUT_SHAPE ${name}`);
    return;
  }
  const spec = schema as Obj;
  if (spec.type === "array") {
    if (!Array.isArray(value)) correctionRefuse(`INPUT_SHAPE ${name}`);
    for (const item of value) surveyedShape(item, (spec.item_shapes as unknown[])[0], name);
  } else {
    exactKeys(value, Object.keys(spec), name);
    for (const key of Object.keys(spec)) {
      // Before-images use the normative string-or-null rule, not the surveyed value's type.
      if (name === "before_images.rows") continue;
      surveyedShape(value[key], spec[key], `${name}.${key}`);
    }
  }
}
type CorrectionTarget = {
  seq: number;
  qid: string;
  approval_ref: string;
  approval_sha256: string;
  old_text_sha256: string;
  old_row_sha256: string;
  new_text_sha256: string;
  new_row_sha256: string;
};
type CorrectionGuard = { group: string; qid: string; row_digest_sha256: string };
type CorrectionStatic = {
  inputs: Record<CorrectionInputName, { basename: string; sha256: string }>;
  approval_chain: Obj;
  counts: { targets: number; retentions: number; holds: number };
  targets: CorrectionTarget[];
  guards: CorrectionGuard[];
};
export type CorrectionPlan = {
  contract: string;
  static: CorrectionStatic;
  observed: {
    db_realpath_sha256: string;
    journal: "absent" | "present_empty";
    description_row_count: number;
    embeddings: { present: boolean; target_rows: number };
    scope: { full_sha256: string; excl_sha256: string };
  };
};
export type CorrectionBundle = {
  plan: CorrectionPlan;
  planSha256: string;
  before: Map<string, DraftRow>;
  newValues: Map<string, string>;
};
function loadCorrectionInputs(files: CorrectionFiles, hashes?: CorrectionHashes) {
  const inputs = {} as CorrectionStatic["inputs"];
  const data: Record<string, any> = {};
  for (const name of INPUT_NAMES) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(files[name]);
    } catch {
      return correctionRefuse("INPUT_SHAPE file");
    }
    const hash = sha256Hex(bytes);
    if (hashes && hash !== hashes[name]) correctionRefuse("PLAN_MISMATCH");
    try {
      data[name] = JSON.parse(bytes.toString("utf8"));
    } catch {
      return correctionRefuse("INPUT_SHAPE json");
    }
    surveyedShape(data[name], CORRECTION_INPUT_SHAPES[name], name);
    inputs[name] = { basename: path.basename(files[name]), sha256: hash };
  }
  const c = data.corrections,
    a = data.approval,
    p = data.pilot_approval,
    e = data.approval_export;
  const records = c.records as Obj[];
  const guards = data.guards.rows as Obj[];
  if (
    c.target_count !== 66 ||
    records.length !== 66 ||
    !Number.isInteger(c.target_count) ||
    guards.length !== 70
  )
    correctionRefuse("COUNT_MISMATCH");
  const targetsQids = qids(records.map((r) => r.qid));
  const guardQids = qids(guards.map((r) => r.qid));
  const oldRows = data.before_images.rows as DraftRow[];
  if (!setEqual(qids(oldRows.map((r) => r.qid)), targetsQids)) correctionRefuse("COUNT_MISMATCH");
  const before = new Map(oldRows.map((r) => [r.qid as string, r]));
  const newValues = new Map<string, string>();
  const refs: Record<string, number> = { [APPROVAL_REFS[0]]: 0, [APPROVAL_REFS[1]]: 0 };
  const newQids = qids(a.approved_new_qids),
    pilotQids = qids(p.approved_qids);
  const hashFields = [
    "expected_description_sha256",
    "expected_full_row_sha256",
    "approved_description_sha256",
  ];
  const targets = records
    .sort((x, y) => numericQid(x.qid as string, y.qid as string))
    .map((r, i): CorrectionTarget => {
      for (const field of Object.keys(r)) stringField(r[field], hashFields.includes(field));
      const qid = r.qid as string;
      if (guardQids.includes(qid)) correctionRefuse("PROTECTED_TARGET");
      const ref = r.approval_file as string;
      const index = APPROVAL_REFS.indexOf(ref);
      if (index < 0 || !(index === 0 ? newQids : pilotQids).includes(qid))
        correctionRefuse("APPROVAL_CHAIN");
      refs[ref]++;
      const row = before.get(qid)!;
      if (row.kind !== "description" || draftRowDigest(row) !== r.expected_full_row_sha256)
        correctionRefuse("STALE_TARGET");
      const oldText = parseDescriptionValue(row.value);
      if (
        row.text_sha256 !== r.expected_description_sha256 ||
        sha256Hex(oldText) !== row.text_sha256
      )
        correctionRefuse("HASH_INCONSISTENT");
      const description = r.approved_description as string;
      if (!wellFormed(description)) correctionRefuse("MALFORMED_VALUE");
      if (
        sha256Hex(description) !== r.approved_description_sha256 ||
        r.approved_description_sha256 === row.text_sha256
      )
        correctionRefuse("APPROVAL_CHAIN");
      const value = JSON.stringify({ description });
      newValues.set(qid, value);
      return {
        seq: i + 1,
        qid,
        approval_ref: ref,
        approval_sha256: inputs[index === 0 ? "approval" : "pilot_approval"].sha256,
        old_text_sha256: row.text_sha256!,
        old_row_sha256: r.expected_full_row_sha256 as string,
        new_text_sha256: r.approved_description_sha256 as string,
        new_row_sha256: draftRowDigest({
          ...row,
          value,
          text_sha256: r.approved_description_sha256,
        }),
      };
    });
  if (refs[APPROVAL_REFS[0]] !== 64 || refs[APPROVAL_REFS[1]] !== 2)
    correctionRefuse("APPROVAL_CHAIN");
  if (
    inputs.approval_export.sha256 !== c.approval_export_sha256 ||
    e.source_recommendations_sha256 !== a.final_recommendations_sha256
  )
    correctionRefuse("APPROVAL_CHAIN");
  const exportQids = qids(e.revisions.map((r: Obj) => r.qid));
  const pairSort = (v: unknown[]) => [...v].map((x) => canonicalJson(x)).sort();
  if (
    exportQids.length !== 66 ||
    !equal(
      pairSort(e.revisions.map((r: Obj) => [r.qid, r.approved_description_sha256])),
      pairSort(targets.map((t) => [t.qid, t.new_text_sha256])),
    )
  )
    correctionRefuse("APPROVAL_CHAIN");
  if (guards.some((g) => !["holds", "retentions"].includes(g.group as string)))
    correctionRefuse("INPUT_SHAPE guards group");
  const holds = qids(c.hold_qids);
  const holdGuards = guards.filter((g) => g.group === "holds");
  const retentions = guards.filter((g) => g.group === "retentions");
  if (
    holds.length !== 4 ||
    retentions.length !== 66 ||
    !setEqual(
      holds,
      holdGuards.map((g) => g.qid as string),
    ) ||
    !setEqual(holds, qids(a.holds.map((r: Obj) => r.qid))) ||
    !setEqual(holds, qids(e.holds.map((r: Obj) => r.qid))) ||
    !setEqual(
      retentions.map((g) => g.qid as string),
      qids(e.retentions.map((r: Obj) => r.qid)),
    )
  )
    correctionRefuse("APPROVAL_CHAIN");
  const cleanGuards = guards
    .map((g): CorrectionGuard => {
      if (g.row_present !== true) correctionRefuse("GUARD_UNSUPPORTED");
      if (!["holds", "retentions"].includes(g.group as string))
        correctionRefuse("INPUT_SHAPE guards group");
      stringField(g.row_digest_sha256, true);
      return {
        group: g.group as string,
        qid: g.qid as string,
        row_digest_sha256: g.row_digest_sha256,
      };
    })
    .sort((x, y) => numericQid(x.qid, y.qid));
  const stat: CorrectionStatic = {
    inputs,
    approval_chain: { C1: true, C2: true, C3: true, C4: true, C5: true, C6: true, C7: true, refs },
    counts: { targets: 66, retentions: 66, holds: 4 },
    targets,
    guards: cleanGuards,
  };
  return { stat, before, newValues };
}
function checkGuards(db: DatabaseType, plan: CorrectionPlan) {
  for (const g of plan.static.guards)
    if (draftRowDigest(liveDraft(db, g.qid, "GUARD_DRIFT")) !== g.row_digest_sha256)
      correctionRefuse("GUARD_DRIFT");
}
function checkEmbeddings(db: DatabaseType, plan: CorrectionPlan) {
  const present = hasTable(db, "CatalogueEmbeddings");
  let target_rows = 0;
  if (present)
    for (const t of plan.static.targets) {
      const rows = db
        .prepare("SELECT description_sha256 FROM CatalogueEmbeddings WHERE qid = ?")
        .all(t.qid) as { description_sha256: string }[];
      if (rows.some((r) => r.description_sha256 !== t.old_text_sha256))
        correctionRefuse("EMBEDDING_ANOMALY");
      target_rows += rows.length;
    }
  return { present, target_rows };
}
export function buildCorrectionPlan(
  db: DatabaseType,
  files: CorrectionFiles,
  hashes: CorrectionHashes,
  realpath: string,
  expectCount = 66,
): CorrectionBundle {
  if (expectCount !== 66) correctionRefuse("COUNT_MISMATCH");
  const loaded = loadCorrectionInputs(files, hashes);
  const journal = verifyCorrectionSchema(db);
  if (
    journal === "exact" &&
    ((db.prepare(`SELECT count(*) AS n FROM ${BATCH_TABLE}`).get() as { n: number }).n ||
      (db.prepare(`SELECT count(*) AS n FROM ${REVISION_TABLE}`).get() as { n: number }).n)
  )
    correctionRefuse("OTHER_REVISION_PRESENT");
  const plan: CorrectionPlan = {
    contract: "mgpl-description-correction-plan/2",
    static: loaded.stat,
    observed: {
      db_realpath_sha256: sha256Hex(realpath),
      journal: journal === "absent" ? "absent" : "present_empty",
      description_row_count: (
        db
          .prepare("SELECT count(*) AS n FROM CatalogueDrafts WHERE kind = 'description'")
          .get() as { n: number }
      ).n,
      embeddings: { present: false, target_rows: 0 },
      scope: { full_sha256: "", excl_sha256: "" },
    },
  };
  for (const t of plan.static.targets) {
    const row = liveDraft(db, t.qid, "STALE_TARGET");
    const description = parseDescriptionValue(row.value);
    if (sha256Hex(description) !== row.text_sha256) correctionRefuse("HASH_INCONSISTENT");
    if (draftRowDigest(row) !== t.old_row_sha256) correctionRefuse("STALE_TARGET");
  }
  checkGuards(db, plan);
  plan.observed.embeddings = checkEmbeddings(db, plan);
  const scope = scopeDigest(
    db,
    plan.static.targets.map((t) => t.qid),
  );
  plan.observed.scope = { full_sha256: scope.full_sha256, excl_sha256: scope.excl_sha256 };
  return {
    plan,
    planSha256: sha256Hex(canonicalJson(plan) + "\n"),
    before: loaded.before,
    newValues: loaded.newValues,
  };
}
export function readCorrectionPlan(
  file: string,
  hash: string,
  files: CorrectionFiles,
): CorrectionBundle {
  let bytes: Buffer;
  let plan: CorrectionPlan;
  try {
    bytes = readFileSync(file);
    plan = JSON.parse(bytes.toString("utf8"));
  } catch {
    return correctionRefuse("PLAN_MISMATCH");
  }
  if (
    !HEX.test(hash) ||
    sha256Hex(bytes) !== hash ||
    bytes.toString("utf8") !== canonicalJson(plan) + "\n" ||
    !isObj(plan) ||
    plan.contract !== "mgpl-description-correction-plan/2"
  )
    correctionRefuse("PLAN_MISMATCH");
  try {
    exactKeys(plan, ["contract", "static", "observed"]);
    exactKeys(plan.observed, [
      "db_realpath_sha256",
      "journal",
      "description_row_count",
      "embeddings",
      "scope",
    ]);
    const observed = plan.observed;
    if (
      typeof observed.db_realpath_sha256 !== "string" ||
      !HEX.test(observed.db_realpath_sha256) ||
      !["absent", "present_empty"].includes(observed.journal) ||
      !Number.isSafeInteger(observed.description_row_count) ||
      observed.description_row_count < 66
    )
      correctionRefuse("PLAN_MISMATCH");
    exactKeys(observed.embeddings, ["present", "target_rows"]);
    if (
      typeof observed.embeddings.present !== "boolean" ||
      !Number.isSafeInteger(observed.embeddings.target_rows) ||
      observed.embeddings.target_rows < 0 ||
      (!observed.embeddings.present && observed.embeddings.target_rows !== 0)
    )
      correctionRefuse("PLAN_MISMATCH");
    exactKeys(observed.scope, ["full_sha256", "excl_sha256"]);
    if (
      typeof observed.scope.full_sha256 !== "string" ||
      typeof observed.scope.excl_sha256 !== "string" ||
      !HEX.test(observed.scope.full_sha256) ||
      !HEX.test(observed.scope.excl_sha256)
    )
      correctionRefuse("PLAN_MISMATCH");
  } catch {
    return correctionRefuse("PLAN_MISMATCH");
  }
  let loaded: ReturnType<typeof loadCorrectionInputs>;
  try {
    loaded = loadCorrectionInputs(
      files,
      Object.fromEntries(
        INPUT_NAMES.map((n) => [n, plan.static.inputs[n].sha256]),
      ) as CorrectionHashes,
    );
  } catch {
    return correctionRefuse("PLAN_MISMATCH");
  }
  if (!equal(loaded.stat, plan.static)) correctionRefuse("PLAN_MISMATCH");
  return { plan, planSha256: hash, before: loaded.before, newValues: loaded.newValues };
}
type BatchRow = Record<string, string | number | null>;
type RevisionRow = Record<string, string | number | null>;
export type CorrectionState = {
  state: string;
  apply?: BatchRow;
  rollback?: BatchRow;
  guards_match: boolean;
};
export function classifyCorrectionState(
  db: DatabaseType,
  bundle: CorrectionBundle,
): CorrectionState {
  const { plan, planSha256 } = bundle;
  const journal = verifyCorrectionSchema(db);
  const batches =
    journal === "absent" ? [] : (db.prepare(`SELECT * FROM ${BATCH_TABLE}`).all() as BatchRow[]);
  const revisions =
    journal === "absent"
      ? []
      : (db.prepare(`SELECT * FROM ${REVISION_TABLE} ORDER BY seq`).all() as RevisionRow[]);
  const result = (state: string, apply?: BatchRow, rollback?: BatchRow): CorrectionState => {
    let guards_match = true;
    try {
      checkGuards(db, plan);
    } catch {
      guards_match = false;
    }
    return { state, apply, rollback, guards_match };
  };
  if (
    batches.some((b) => b.plan_sha256 !== planSha256) ||
    revisions.some((r) => !batches.some((b) => b.batch_id === r.batch_id))
  )
    return result("OTHER_REVISION_PRESENT");
  const apply = batches.find((b) => b.action === "apply"),
    rollback = batches.find((b) => b.action === "rollback");
  if (batches.length && (!apply || batches.length !== (rollback ? 2 : 1)))
    return result("JOURNAL_INCONSISTENT");
  for (const batch of batches) {
    const rows = revisions.filter((r) => r.batch_id === batch.batch_id);
    const action = batch.action;
    if (
      batch.contract !== "mgpl-description-correction/2" ||
      batch.factual_certification !== "none" ||
      batch.target_count !== 66 ||
      batch.guard_count !== 70 ||
      rows.length !== 66 ||
      (action === "rollback" && batch.rolls_back_batch_id !== apply?.batch_id)
    )
      return result("JOURNAL_INCONSISTENT");
    for (const name of INPUT_NAMES)
      if (batch[`${name}_sha256`] !== plan.static.inputs[name].sha256)
        return result("JOURNAL_INCONSISTENT");
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i],
        t = plan.static.targets[i];
      const expectedOld =
        action === "apply"
          ? bundle.before.get(t.qid)!
          : {
              ...bundle.before.get(t.qid)!,
              value: bundle.newValues.get(t.qid)!,
              text_sha256: t.new_text_sha256,
            };
      const expectedNew =
        action === "apply" ? bundle.newValues.get(t.qid)! : bundle.before.get(t.qid)!.value;
      if (
        r.seq !== t.seq ||
        r.qid !== t.qid ||
        r.kind !== "description" ||
        r.old_row !== canonicalJson(expectedOld) ||
        r.old_row_sha256 !== sha256Hex(r.old_row as string) ||
        r.old_row_sha256 !== (action === "apply" ? t.old_row_sha256 : t.new_row_sha256) ||
        r.old_text_sha256 !== (action === "apply" ? t.old_text_sha256 : t.new_text_sha256) ||
        r.new_value !== expectedNew ||
        r.new_text_sha256 !== (action === "apply" ? t.new_text_sha256 : t.old_text_sha256) ||
        r.new_row_sha256 !== (action === "apply" ? t.new_row_sha256 : t.old_row_sha256) ||
        r.approval_ref !== (action === "apply" ? t.approval_ref : null) ||
        r.approval_sha256 !== (action === "apply" ? t.approval_sha256 : null)
      )
        return result("JOURNAL_INCONSISTENT");
    }
  }
  const digests = plan.static.targets.map((t) => {
    try {
      return draftRowDigest(liveDraft(db, t.qid, "STALE_TARGET"));
    } catch {
      return "absent";
    }
  });
  const old = digests.every((d, i) => d === plan.static.targets[i].old_row_sha256),
    fresh = digests.every((d, i) => d === plan.static.targets[i].new_row_sha256);
  if (apply)
    return result(
      (rollback ? old : fresh) ? (rollback ? "ROLLED_BACK" : "APPLIED") : "DRIFTED",
      apply,
      rollback,
    );
  if (revisions.length) return result("JOURNAL_INCONSISTENT");
  return result(old ? "READY" : fresh ? "NEW_STATE_WITHOUT_RECEIPT" : "MIXED");
}
export type CorrectionBackup = {
  name: string;
  sha256: string;
  scope: ScopeDigest;
  integrity: "ok";
};
export async function backupTarget(
  db: DatabaseType,
  options: {
    dbPath: string;
    backupDir: string;
    repoRoot: string;
    targetQids: string[];
    now?: Date;
  },
): Promise<CorrectionBackup> {
  const { backupDir, repoRoot } = options;
  if (!path.isAbsolute(backupDir) || !existsSync(backupDir) || !statSync(backupDir).isDirectory())
    correctionRefuse("UNSAFE_TARGET");
  const dir = realpathSync.native(backupDir);
  const repo = realpathSync.native(repoRoot);
  const rel = path.relative(repo, dir);
  if (!rel || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel)))
    correctionRefuse("UNSAFE_TARGET");
  const name = `${path.basename(options.dbPath)}.pre-${(options.now ?? new Date()).toISOString().replace(/[-:.]/g, "")}.sqlite`;
  const file = path.join(dir, name);
  // Reserve exclusively before invoking SQLite's online backup API.
  try {
    writeFileSync(file, "", { flag: "wx" });
  } catch {
    return correctionRefuse("UNSAFE_TARGET");
  }
  await db.backup(file);
  const hash = sha256Hex(readFileSync(file));
  const backup = new Database(file, { fileMustExist: true, readonly: true });
  let scope: ScopeDigest;
  try {
    backup.pragma("query_only = ON");
    const integrity = backup.pragma("integrity_check") as { integrity_check: string }[];
    if (!equal(integrity, [{ integrity_check: "ok" }])) correctionRefuse("SCHEMA_MISMATCH");
    scope = scopeDigest(backup, options.targetQids);
  } finally {
    backup.close();
  }
  if (sha256Hex(readFileSync(file)) !== hash) correctionRefuse("SCOPE_DRIFT");
  return { name, sha256: hash, scope, integrity: "ok" };
}
export function renderCorrectionReceipt(db: DatabaseType, batchId: string): string {
  const batch = db.prepare(`SELECT * FROM ${BATCH_TABLE} WHERE batch_id = ?`).get(batchId) as
    BatchRow | undefined;
  if (!batch) correctionRefuse("JOURNAL_INCONSISTENT");
  const rows = db
    .prepare(
      `SELECT seq, qid, old_row_sha256, new_row_sha256, new_text_sha256, approval_sha256 FROM ${REVISION_TABLE} WHERE batch_id = ? ORDER BY seq`,
    )
    .raw()
    .all(batchId);
  return (
    canonicalJson({
      ...batch,
      revision_count: rows.length,
      revisions_sha256: sha256Hex(canonicalJson(rows)),
    }) + "\n"
  );
}
export function writeCorrectionOutput(file: string, bytes: string, receipt = false) {
  if (receipt && existsSync(file)) {
    if (readFileSync(file, "utf8") !== bytes) correctionRefuse("RECEIPT_MISMATCH");
    return;
  }
  writeFileSync(file, bytes, { flag: "wx" });
}
export type CorrectionWriteOptions = {
  dbPath: string;
  backupDir: string;
  repoRoot: string;
  acceptedBy: string;
  now?: Date;
  afterBackup?: () => void;
  applyBatch?: string;
  reason?: string;
};
function acceptedIdentity(s: string) {
  if (!s.trim() || s.trim().length > 80 || /\n/.test(s))
    correctionRefuse("INPUT_SHAPE accepted_by");
}
async function writeDescriptionCorrections(
  db: DatabaseType,
  bundle: CorrectionBundle,
  options: CorrectionWriteOptions,
  action: "apply" | "rollback",
) {
  acceptedIdentity(options.acceptedBy);
  const initial = classifyCorrectionState(db, bundle);
  if (action === "apply" && initial.state === "APPLIED")
    return { batchId: initial.apply!.batch_id as string, replay: true };
  if (
    action === "rollback" &&
    initial.state === "ROLLED_BACK" &&
    options.applyBatch === initial.apply?.batch_id
  )
    return { batchId: initial.rollback!.batch_id as string, replay: true };
  if (action === "rollback") {
    if (!options.reason || options.reason.length > 200 || /[\r\n]/.test(options.reason))
      correctionRefuse("INPUT_SHAPE reason");
    if (initial.state === "DRIFTED" && initial.apply && !initial.rollback)
      correctionRefuse("LATER_EDIT");
    if (initial.state !== "APPLIED" || options.applyBatch !== initial.apply?.batch_id)
      correctionRefuse(initial.state);
  } else if (initial.state !== "READY") {
    if (initial.state === "MIXED") {
      // A valid mixture of the two planned states is distinct from an unplanned edit.
      const plannedMixture = bundle.plan.static.targets.every((t) => {
        const digest = draftRowDigest(liveDraft(db, t.qid, "STALE_TARGET"));
        return digest === t.old_row_sha256 || digest === t.new_row_sha256;
      });
      if (!plannedMixture) correctionRefuse("STALE_TARGET");
    }
    correctionRefuse(initial.state);
  }
  checkGuards(db, bundle.plan);
  const backup = await backupTarget(db, {
    ...options,
    targetQids: bundle.plan.static.targets.map((t) => t.qid),
  });
  options.afterBackup?.();
  const batchId = randomUUID();
  const now = (options.now ?? new Date()).toISOString();
  db.transaction(() => {
    verifyCorrectionSchema(db, true);
    const locked = classifyCorrectionState(db, bundle);
    if (locked.state !== (action === "apply" ? "READY" : "APPLIED"))
      correctionRefuse(action === "rollback" ? "LATER_EDIT" : "STALE_TARGET");
    checkGuards(db, bundle.plan);
    const scope = scopeDigest(
      db,
      bundle.plan.static.targets.map((t) => t.qid),
    );
    if (
      scope.full_sha256 !== backup.scope.full_sha256 ||
      (action === "apply" && scope.full_sha256 !== bundle.plan.observed.scope.full_sha256)
    )
      correctionRefuse("SCOPE_DRIFT");
    const embeddings =
      action === "apply"
        ? checkEmbeddings(db, bundle.plan)
        : { present: hasTable(db, "CatalogueEmbeddings"), target_rows: 0 };
    if (action === "rollback" && embeddings.present)
      for (const t of bundle.plan.static.targets)
        embeddings.target_rows += (
          db.prepare("SELECT count(*) AS n FROM CatalogueEmbeddings WHERE qid = ?").get(t.qid) as {
            n: number;
          }
        ).n;
    if (verifyCorrectionSchema(db, true) === "absent") db.exec(CATALOGUE_DESCRIPTION_REVISION_DDL);
    if (verifyCorrectionSchema(db, true) !== "exact") correctionRefuse("SCHEMA_MISMATCH");
    const batch: BatchRow = {
      batch_id: batchId,
      contract: "mgpl-description-correction/2",
      action,
      rolls_back_batch_id: action === "rollback" ? options.applyBatch! : null,
      reason: action === "rollback" ? options.reason! : null,
      plan_sha256: bundle.planSha256,
      ...Object.fromEntries(
        INPUT_NAMES.map((n) => [`${n}_sha256`, bundle.plan.static.inputs[n].sha256]),
      ),
      correction_accepted_by: options.acceptedBy,
      factual_certification: "none",
      target_count: 66,
      guard_count: 70,
      pre_scope_sha256: backup.scope.full_sha256,
      scope_excl_sha256: backup.scope.excl_sha256,
      backup_name: backup.name,
      backup_sha256: backup.sha256,
      backup_integrity: "ok",
      embeddings_table_present: embeddings.present ? 1 : 0,
      embedding_rows: embeddings.target_rows,
      applied_at: now,
    };
    db.prepare(
      `INSERT INTO ${BATCH_TABLE} (${Object.keys(batch).join(",")}) VALUES (${Object.keys(batch)
        .map(() => "?")
        .join(",")})`,
    ).run(...Object.values(batch));
    for (const t of bundle.plan.static.targets) {
      const original = bundle.before.get(t.qid)!;
      const old =
        action === "apply"
          ? original
          : { ...original, value: bundle.newValues.get(t.qid)!, text_sha256: t.new_text_sha256 };
      const nextValue = action === "apply" ? bundle.newValues.get(t.qid)! : original.value!;
      const nextHash = action === "apply" ? t.new_text_sha256 : t.old_text_sha256;
      if (draftRowDigest(liveDraft(db, t.qid, "STALE_TARGET")) !== draftRowDigest(old))
        correctionRefuse(action === "apply" ? "STALE_TARGET" : "LATER_EDIT");
      const result = db
        .prepare(
          "UPDATE CatalogueDrafts SET value = ?, text_sha256 = ? WHERE qid = ? AND kind = 'description' AND value = ? AND text_sha256 = ?",
        )
        .run(nextValue, nextHash, t.qid, old.value, old.text_sha256);
      if (result.changes !== 1) correctionRefuse("STALE_TARGET");
      db.prepare(
        `INSERT INTO ${REVISION_TABLE} (batch_id,seq,qid,kind,old_row,old_row_sha256,old_text_sha256,new_value,new_text_sha256,new_row_sha256,approval_ref,approval_sha256) VALUES (?,?,?,'description',?,?,?,?,?,?,?,?)`,
      ).run(
        batchId,
        t.seq,
        t.qid,
        canonicalJson(old),
        draftRowDigest(old),
        old.text_sha256,
        nextValue,
        nextHash,
        action === "apply" ? t.new_row_sha256 : t.old_row_sha256,
        action === "apply" ? t.approval_ref : null,
        action === "apply" ? t.approval_sha256 : null,
      );
    }
    for (const t of bundle.plan.static.targets)
      if (
        draftRowDigest(liveDraft(db, t.qid, "STALE_TARGET")) !==
        (action === "apply" ? t.new_row_sha256 : t.old_row_sha256)
      )
        correctionRefuse("STALE_TARGET");
    checkGuards(db, bundle.plan);
    if (
      scopeDigest(
        db,
        bundle.plan.static.targets.map((t) => t.qid),
      ).excl_sha256 !== backup.scope.excl_sha256
    )
      correctionRefuse("SCOPE_DRIFT");
    if (
      (
        db
          .prepare(`SELECT count(*) AS n FROM ${REVISION_TABLE} WHERE batch_id = ?`)
          .get(batchId) as { n: number }
      ).n !== 66
    )
      correctionRefuse("JOURNAL_INCONSISTENT");
    if (verifyCorrectionSchema(db, true) !== "exact") correctionRefuse("SCHEMA_MISMATCH");
  }).immediate();
  return { batchId, replay: false };
}
export const applyDescriptionCorrections = (
  db: DatabaseType,
  bundle: CorrectionBundle,
  options: CorrectionWriteOptions,
) => writeDescriptionCorrections(db, bundle, options, "apply");
export const rollbackDescriptionCorrections = (
  db: DatabaseType,
  bundle: CorrectionBundle,
  options: CorrectionWriteOptions,
) => writeDescriptionCorrections(db, bundle, options, "rollback");
