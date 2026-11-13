// WU-032 (#199, task proposal 032): the description embeddings script. Offline only: the global
// fetch throws for the whole file, the SDK gets a stub fetch and a stub credential, the run guard
// works in a temporary records folder with a temporary AGENTS.md that carries a test entry, and
// every file goes to a temporary folder. Invented games only.
// cspell:words aiplatform genai vertexai wikidata Driftwood Lanterns Emberfall unpriceable xids
import { createHash } from "crypto";
import { spawnSync } from "child_process";
import { EventEmitter } from "events";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const ROOT = process.cwd();
const NOW = Date.parse("2026-10-20T12:00:00Z");
const ENTRY = "#992";
const DESC_MARK = "lantern-lit canals";

let em: any;
let lib: any;
let GoogleGenAI: any;
const realFetch = globalThis.fetch;
const dirs: string[] = [];

beforeAll(async () => {
  globalThis.fetch = (() => {
    throw new Error("network access in a catalogue embedding test");
  }) as typeof fetch;
  lib = await import("../../scripts/probes/act08/lib.mjs");
  em = await import("../../scripts/catalogue/embed-descriptions.mjs");
  ({ GoogleGenAI } = await import("@google/genai"));
});
afterAll(() => {
  globalThis.fetch = realFetch;
});
afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const tmp = (prefix: string) => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
};
const jsonl = (file: string, rows: unknown[]) =>
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
const lines = (file: string) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

describe("embedding resume records", () => {
  const record = (hash = "first") => ({
    schema: "mgpl-embedding/1",
    model: "text-embedding-005",
    dimensions: 768,
    text_kind: "title",
    qid: "Q1",
    text_sha256: hash,
  });

  it("keeps the latest matching hash across byte chunks and preserves dry-run bytes", () => {
    const file = path.join(tmp("embed-chunks-"), "vectors.jsonl");
    const empty = JSON.stringify({ ...record(), padding: "" });
    const first = JSON.stringify({
      ...record(),
      padding: "x".repeat(65535 - (empty.length - 2)) + "é🎮",
    });
    const content =
      first + "\r\n\n" + JSON.stringify(record("latest")) + "\n" + JSON.stringify(record("tail"));
    writeFileSync(file, content);
    expect(em.doneHashes(file, { kind: "title" }).get("Q1")).toBe("latest");
    expect(readFileSync(file, "utf8")).toBe(content);
    expect(em.doneHashes(file, { kind: "title", repair: true }).get("Q1")).toBe("tail");
    expect(readFileSync(file, "utf8")).toBe(content + "\n");
  });

  it("truncates only an interrupted tail and refuses earlier corruption without modifying bytes", () => {
    const file = path.join(tmp("embed-tail-"), "vectors.jsonl");
    const prefix = JSON.stringify(record()) + "\n";
    writeFileSync(file, prefix + '{"partial":');
    expect(em.doneHashes(file, { kind: "title", repair: true }).get("Q1")).toBe("first");
    expect(readFileSync(file, "utf8")).toBe(prefix);
    const corrupt = prefix + "invalid\n" + '{"partial":';
    writeFileSync(file, corrupt);
    expect(() => em.doneHashes(file, { kind: "title", repair: true })).toThrow(
      /line 2 is not JSON/,
    );
    expect(readFileSync(file, "utf8")).toBe(corrupt);
  });

  it("reads a file beyond Node's string limit with a small heap in both modes", () => {
    const file = path.join(tmp("embed-large-"), "vectors.jsonl");
    const moduleUrl = new URL("../../scripts/catalogue/embed-descriptions.mjs", import.meta.url)
      .href;
    const script = `
      import { openSync, writeSync, closeSync, statSync } from 'node:fs';
      import { doneHashes } from ${JSON.stringify(moduleUrl)};
      const file = ${JSON.stringify(file)};
      const row = ${JSON.stringify(record())};
      const line = JSON.stringify({...row, padding: 'x'.repeat(8000)}) + '\\n';
      const block = line.repeat(128);
      const fd = openSync(file, 'w');
      try { for (let i = 0; i < 530; i++) writeSync(fd, block); }
      finally { closeSync(fd); }
      if (statSync(file).size <= 0x1fffffe8) throw Error('fixture too small');
      for (const repair of [false, true]) {
        const result = doneHashes(file, {kind: 'title', repair});
        if (result.size !== 1 || result.get('Q1') !== 'first') throw Error('wrong hashes');
      }
    `;
    const result = spawnSync(
      process.execPath,
      ["--max-old-space-size=128", "--input-type=module", "-e", script],
      {
        encoding: "utf8",
        timeout: 60000,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  }, 65000);
});

const desc = (qid: string, status: string, at: string, text?: string) => ({
  schema: "mgpl-enrichment/1",
  qid,
  task: "description",
  status,
  label: "generated",
  generated: {
    description: status === "ok" ? (text ?? `A quiet game of ${DESC_MARK} for ${qid}.`) : null,
  },
  run_id: "run-d",
  attempt_id: `run-d:${qid}`,
  at,
});

/** An output folder with description drafts for Q1..Qn, and a catalogue with their labels. */
function fixtures(n = 5, extra: { none?: unknown[]; noLabel?: string[] } = {}) {
  const out = tmp("embed-out-");
  const wiki = Array.from({ length: n }, (_, i) => desc(`Q${i + 1}`, "ok", "2026-10-14T01:00:00Z"));
  wiki.push(desc("Q900", "insufficient", "2026-10-14T01:00:00Z"));
  jsonl(path.join(out, "enrich-gemini-description-wikipedia.jsonl"), wiki);
  jsonl(path.join(out, "enrich-gemini-description-none.jsonl"), extra.none ?? []);
  const cat = tmp("embed-cat-");
  const names = ["Driftwood Lanterns", "Emberfall Tactics", "Harbor of Echoes", "Copper Orchard"];
  jsonl(
    path.join(cat, "wikidata.jsonl"),
    Array.from({ length: n }, (_, i) => `Q${i + 1}`)
      .filter((q) => !(extra.noLabel ?? []).includes(q))
      .map((q, i) => ({ qid: q, label: names[i % names.length] + ` ${i + 1}` })),
  );
  return { out, cat };
}

function records() {
  const dir = tmp("embed-gcp-");
  writeFileSync(
    path.join(dir, "credit-position-1.json"),
    JSON.stringify({ read_at: new Date(NOW - 3_600_000).toISOString(), balance_usd: 271 }),
  );
  return dir;
}

/** AGENTS.md with one more ledger row: a test entry naming this script and the output folder. */
function agentsWithEntry(out: string, cap = "3000", usd = "$5") {
  // Historical ledger fixture, never active authorization for a real run.
  const text = readFileSync(
    path.join(ROOT, "DOCS/governance/history/pre-cli-adoption-2026-11-10/AGENTS.md"),
    "utf8",
  );
  const row = `| ${ENTRY} (EMB) | \`scripts/catalogue/embed-descriptions.mjs\`: test entry | \`us-central1-aiplatform.googleapis.com\`, location \`us-central1\`, \`predict\` only | Principal Operator | ${cap} | ${usd} | \`${out}\` | 2026-10-12 | 2026-11-06 |`;
  const ls = text.split("\n");
  const at = ls.findIndex((l) => l.startsWith("| #117 (P-9)"));
  ls.splice(at + 1, 0, row);
  const file = path.join(tmp("embed-agents-"), "AGENTS.md");
  writeFileSync(file, ls.join("\n"));
  return file;
}

function makeClient(holder: any, httpOptions: any = {}) {
  return new GoogleGenAI({
    vertexai: true,
    project: "example-project",
    location: "us-central1",
    googleAuthOptions: {
      authClient: { getRequestHeaders: async () => new Headers({ Authorization: "Bearer test" }) },
    },
    httpOptions: { ...httpOptions, fetch: holder.fetch },
  });
}

const vec = (seed: number) => Array.from({ length: 768 }, (_, i) => Math.sin(seed + i) / 3);

/** A stub Vertex: answers each predict with one 768-value vector per text. */
function stubVertex(
  opts: { fail?: number[]; badSize?: boolean; badCalls?: number[]; noMetadata?: boolean } = {},
) {
  let call = 0;
  const bodies: string[] = [];
  const fn = vi.fn(async (_url: string, init: any) => {
    call++;
    bodies.push(init.body);
    if (opts.fail?.includes(call)) return new Response("{}", { status: 503 });
    const req = JSON.parse(init.body);
    const n = req.instances.length;
    return new Response(
      JSON.stringify({
        predictions: req.instances.map((_: unknown, i: number) => ({
          embeddings: {
            values: opts.badSize || opts.badCalls?.includes(call) ? [0.1] : vec(call * 1000 + i),
            statistics: { token_count: 10, truncated: false },
          },
        })),
        ...(opts.noMetadata ? {} : { metadata: { billableCharacterCount: 40 * n } }),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  return Object.assign(fn, { bodies });
}

const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const descFiles = (out: string) =>
  ["wikipedia", "none"]
    .map((c) => path.join(out, `enrich-gemini-description-${c}.jsonl`))
    .filter((f) => existsSync(f));

/** An accepted description sample-check summary, with its sheet and meta file, naming `files`. */
function acceptedSummary(
  out: string,
  over: Record<string, unknown> = {},
  files: string[] = descFiles(out),
) {
  const dir = tmp("embed-sample-");
  const sheet = path.join(dir, "sample-description-t1.csv");
  const meta = path.join(dir, "sample-description-t1.meta.json");
  writeFileSync(sheet, "n,qid,verdict\n1,Q1,correct\n");
  writeFileSync(meta, '{"schema":"mgpl-sample-check/1"}\n');
  const summary = {
    schema: "mgpl-sample-check-summary/1",
    kind: "description",
    seed: "t1",
    sheet: path.basename(sheet),
    sheet_sha256: sha(readFileSync(sheet)),
    meta_sha256: sha(readFileSync(meta)),
    inputs: files.map((f) => ({
      file: path.basename(f),
      sha256: sha(readFileSync(f)),
      records: 1,
    })),
    n: 100,
    counts: { correct: 97, minor: 0, wrong: 3, unverifiable: 0, unchecked: 0 },
    checked: 100,
    complete: true,
    meets_line: true,
    accepted_by: "Principal Operator",
    accepted_at: "2026-10-14T15:00:00Z",
    ...over,
  };
  const file = path.join(dir, "sample-description-t1.summary.json");
  writeFileSync(file, JSON.stringify(summary));
  return file;
}

async function runMain(
  extra: string[] = [],
  opts: {
    out?: string;
    cat?: string;
    dir?: string;
    stub?: any;
    agents?: string;
    sleep?: any;
    onCapture?: (c: any) => void;
    afterSnapshot?: () => void;
    /** The --sample-summary to pass: by default an accepted one for the current files; null omits it. */
    summary?: string | null;
  } = {},
) {
  const fx = opts.out ? { out: opts.out, cat: opts.cat as string } : fixtures();
  const summary = opts.summary === undefined ? acceptedSummary(fx.out) : opts.summary;
  const dir = opts.dir ?? records();
  const stub = opts.stub ?? stubVertex();
  const logs: string[] = [];
  const sleep = opts.sleep ?? vi.fn(async () => {});
  const code = await em.main(
    [
      "--run",
      "--entry",
      ENTRY,
      "--reserve",
      "1",
      "--out",
      fx.out,
      ...(summary === null ? [] : ["--sample-summary", summary]),
      ...extra,
    ],
    {
      dir,
      catalogue: fx.cat,
      agentsPath: opts.agents ?? agentsWithEntry(fx.out),
      now: () => NOW,
      sleep,
      baseFetch: stub,
      makeClient,
      log: (s: string) => logs.push(s),
      interrupts: new EventEmitter(),
      onCapture: opts.onCapture,
      afterSnapshot: opts.afterSnapshot,
    },
  );
  return { code, out: fx.out, cat: fx.cat, dir, logs, stub, sleep };
}

describe("texts and batches", () => {
  it("joins the label and the description with one full stop", () => {
    expect(em.textFor("Harbor of Echoes", "A game.")).toBe("Harbor of Echoes. A game.");
    expect(em.textFor("Wait, What?", "A game.")).toBe("Wait, What? A game.");
  });

  it("takes the latest ok description per game, ordered by QID, and counts what it skips", () => {
    const wiki = [desc("Q10", "ok", "t1"), desc("Q2", "ok", "t1"), desc("Q3", "ok", "t1")];
    const none = [desc("Q3", "insufficient", "t2"), desc("Q2", "ok", "t2", "Second draft.")];
    const labels = new Map([
      ["Q10", "Ten"],
      ["Q2", "Two"],
    ]);
    const b = em.buildItems([wiki, none], labels);
    expect(b.items.map((i: any) => i.qid)).toEqual(["Q2", "Q10"]);
    expect(b.items[0].text).toBe("Two. Second draft.");
    expect(b.items[0].text_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toMatchObject({ eligible: 2, no_title: 0, too_long: 0 });
    // The limit is UTF-8 bytes, not characters: "L. " plus 1,000 "é" is 1,003 characters but
    // 2,003 bytes, over the 2,000-byte limit. "L. " plus 1,997 ASCII letters is exactly 2,000.
    const long = em.buildItems(
      [[desc("Q1", "ok", "t", "é".repeat(1_000))], [desc("Q2", "ok", "t", "a".repeat(1_997))]],
      new Map([
        ["Q1", "L"],
        ["Q2", "L"],
      ]),
    );
    expect(em.MAX_TEXT_BYTES).toBe(2_000);
    expect(long).toMatchObject({ too_long: 1 });
    expect(long.items.map((i: any) => i.qid)).toEqual(["Q2"]);
    expect(em.buildItems([wiki], new Map()).no_title).toBe(3);
  });

  it("cuts batches by count and by UTF-8 bytes, within the model's token limits", () => {
    // 19,000 bytes a request: ten texts of 1,900 bytes fill one exactly.
    expect(em.MAX_REQUEST_BYTES).toBe(19_000);
    const ascii = Array.from({ length: 25 }, (_, i) => ({ qid: `Q${i}`, text: "a".repeat(1_900) }));
    expect(em.planBatches(ascii, 100).map((b: any[]) => b.length)).toEqual([10, 10, 5]);
    // 950 "é" is 950 characters and 1,900 bytes: batches are cut by bytes, not characters.
    const accented = ascii.map((it) => ({ ...it, text: "é".repeat(950) }));
    expect(em.planBatches(accented, 100).map((b: any[]) => b.length)).toEqual([10, 10, 5]);
    // A request's texts never exceed 19,000 bytes, and a text over 2,000 bytes is never planned.
    for (const b of em.planBatches(accented, 250))
      expect(
        b.reduce((n: number, it: any) => n + Buffer.byteLength(it.text), 0),
      ).toBeLessThanOrEqual(19_000);
    expect(() => em.planBatches([{ qid: "Q1", text: "a".repeat(2_001) }])).toThrow(/byte limit/);
    const small = Array.from({ length: 7 }, (_, i) => ({ qid: `Q${i}`, text: "a" }));
    expect(em.planBatches(small, 3).map((b: any[]) => b.length)).toEqual([3, 3, 1]);
  });

  it("builds the body @google/genai sends, byte for byte", async () => {
    let sent = "";
    const ai = makeClient({
      fetch: async (_u: string, init: any) => {
        sent = init.body;
        return new Response(
          JSON.stringify({
            predictions: [
              { embeddings: { values: [0], statistics: {} } },
              { embeddings: { values: [0], statistics: {} } },
            ],
          }),
          { status: 200 },
        );
      },
    });
    const texts = ["One. A game.", "Two été. “Quoted”"];
    await ai.models.embedContent(em.embedParams(texts));
    expect(sent).toBe(em.predictBody(texts));
  });

  it("round-trips a vector through little-endian float32", () => {
    const v = vec(3);
    const back = em.decodeVector(em.encodeVector(v));
    expect(back).toHaveLength(768);
    back.forEach((x: number, i: number) => expect(x).toBeCloseTo(v[i], 6));
    expect(Buffer.from(em.encodeVector([1]), "base64")).toEqual(Buffer.from([0, 0, 0x80, 0x3f]));
  });

  it("rejects answers of the wrong count or size, non-finite values and truncated texts", () => {
    const good = { embeddings: [{ values: vec(1), statistics: { truncated: false } }] };
    expect(em.answerProblem(good, 1)).toBeNull();
    expect(em.answerProblem(good, 2)).toMatch(/number/);
    expect(em.answerProblem({ embeddings: [{ values: [1] }] }, 1)).toMatch(/size/);
    const nan = vec(1);
    nan[5] = NaN;
    expect(em.answerProblem({ embeddings: [{ values: nan }] }, 1)).toMatch(/finite/);
    expect(
      em.answerProblem({ embeddings: [{ values: vec(1), statistics: { truncated: true } }] }, 1),
    ).toMatch(/truncated/);
  });
});

describe("the run", () => {
  it("embeds every game once, records each vector with its text hash, and logs no text", async () => {
    const r = await runMain(["--batch", "2"]);
    expect(r.code).toBe(0);
    const recs = lines(em.vectorsFile(r.out));
    expect(recs.map((x: any) => x.qid)).toEqual(["Q1", "Q2", "Q3", "Q4", "Q5"]);
    for (const x of recs) {
      expect(x).toMatchObject({
        schema: "mgpl-embedding/1",
        model: "text-embedding-005",
        dimensions: 768,
        task_type: "SEMANTIC_SIMILARITY",
      });
      expect(em.decodeVector(x.vector_f32le_b64)).toHaveLength(768);
      expect(x.attempt_id).toMatch(/:\d+$/);
    }
    expect(r.stub).toHaveBeenCalledTimes(3);
    const led = lines(path.join(r.dir, "spend-ledger.jsonl"));
    expect(
      led.filter((l: any) => l.type === "attempt").every((l: any) => l.method === "predict"),
    ).toBe(true);
    const results = led.filter((l: any) => l.type === "result");
    expect(results.map((l: any) => l.outcome)).toEqual(["priced", "priced", "priced"]);
    expect(results[0].computed_cost_usd).toBeCloseTo((80 / 1000) * 0.000025, 12);
    expect(led.at(-1)).toMatchObject({ type: "end", status: "completed" });
    expect(existsSync(path.join(r.dir, "spend-ledger.lock"))).toBe(false);
    const all =
      r.logs.join("\n") +
      readdirSync(r.out)
        .filter((f) => f.endsWith("aggregate.json"))
        .map((f) => readFileSync(path.join(r.out, f), "utf8"))
        .join("");
    expect(all).not.toContain(DESC_MARK);
    expect(all).not.toContain("Driftwood");
    expect(r.logs[0]).toMatch(/games embedded 5, failed 0/);
  });

  it("keeps no text or vector in memory once a request settles", async () => {
    let cap: any = null;
    await runMain(["--batch", "2"], { onCapture: (c: any) => (cap = c) });
    expect(cap.exchanges).toHaveLength(3);
    for (const ex of cap.exchanges) {
      expect(ex.request_body).toBeNull();
      expect(ex.response_body).toBeNull();
      expect(ex.guard.outcome).toBe("priced");
    }
  });

  it("resumes: a second run has nothing to do, and a changed description is embedded again", async () => {
    const first = await runMain();
    const again = runMain([], { out: first.out, cat: first.cat, dir: first.dir });
    await expect(again).rejects.toThrow(/nothing to do/);
    jsonl(path.join(first.out, "enrich-gemini-description-none.jsonl"), [
      desc("Q2", "ok", "2026-10-14T05:00:00Z", "A new draft."),
    ]);
    const third = await runMain([], { out: first.out, cat: first.cat, dir: first.dir });
    expect(third.code).toBe(0);
    const recs = lines(em.vectorsFile(first.out));
    expect(recs.filter((x: any) => x.qid === "Q2")).toHaveLength(2);
    expect(third.logs[0]).toMatch(/games embedded 1,/);
  });

  it("retries a 503 after a pause, and every attempt is on the ledger", async () => {
    const stub = stubVertex({ fail: [1] });
    const r = await runMain([], { stub });
    expect(r.code).toBe(0);
    expect(r.sleep).toHaveBeenCalledWith(5_000);
    const led = lines(path.join(r.dir, "spend-ledger.jsonl"));
    expect(led.filter((l: any) => l.type === "attempt")).toHaveLength(2);
    expect(led.filter((l: any) => l.type === "result").map((l: any) => l.outcome)).toEqual([
      "http_error",
      "priced",
    ]);
  });

  it("writes nothing for an answer of the wrong size, and stops after three in a row", async () => {
    const r = await runMain(["--batch", "1"], { stub: stubVertex({ badSize: true }) });
    expect(r.code).toBe(1);
    expect(existsSync(em.vectorsFile(r.out)) ? lines(em.vectorsFile(r.out)) : []).toEqual([]);
    expect(r.stub).toHaveBeenCalledTimes(3);
    expect(r.logs[0]).toMatch(/3 unusable answers in a row/);
  });

  it("ends as failed, with exit 1, when the last batch's answer is unusable", async () => {
    const r = await runMain(["--batch", "2"], { stub: stubVertex({ badCalls: [3] }) });
    expect(r.code).toBe(1);
    expect(lines(em.vectorsFile(r.out)).map((x: any) => x.qid)).toEqual(["Q1", "Q2", "Q3", "Q4"]);
    expect(r.logs[0]).toMatch(/1 games had unusable answers.*failed; .*games embedded 4, failed 1/);
    const led = lines(path.join(r.dir, "spend-ledger.jsonl"));
    expect(led.at(-1)).toMatchObject({ type: "end", status: "failed" });
  });

  it("ends as failed when a bad batch is followed by good ones, and a rerun embeds the rest", async () => {
    const r = await runMain(["--batch", "2"], { stub: stubVertex({ badCalls: [1] }) });
    expect(r.stub).toHaveBeenCalledTimes(3);
    expect(r.code).toBe(1);
    expect(r.logs[0]).toMatch(/games embedded 3, failed 2/);
    const again = await runMain(["--batch", "2"], { out: r.out, cat: r.cat, dir: r.dir });
    expect(again.code).toBe(0);
    expect(again.logs[0]).toMatch(/games embedded 2, failed 0/);
  });

  it("ends as failed when the only batch's answer is unusable", async () => {
    const r = await runMain([], { stub: stubVertex({ badSize: true }) });
    expect(r.stub).toHaveBeenCalledTimes(1);
    expect(r.code).toBe(1);
    expect(existsSync(em.vectorsFile(r.out)) ? lines(em.vectorsFile(r.out)) : []).toEqual([]);
  });

  it("repairs the vectors file only under the run's lock", async () => {
    // An interrupted run left an incomplete last line. While another run holds the lock, this run
    // is refused and the file is left exactly as it was.
    const first = await runMain(["--limit", "2"]);
    const file = em.vectorsFile(first.out);
    const torn = readFileSync(file, "utf8") + '{"schema":"mgpl-embedding/1","qid":"Q3"';
    writeFileSync(file, torn);
    writeFileSync(
      path.join(first.dir, "spend-ledger.lock"),
      JSON.stringify({ run_id: "other", entry: ENTRY, pid: 1, at: new Date(NOW).toISOString() }),
    );
    await expect(runMain([], { out: first.out, cat: first.cat, dir: first.dir })).rejects.toThrow();
    expect(readFileSync(file, "utf8")).toBe(torn);
    // With the lock free, the run repairs the file, then embeds the rest.
    rmSync(path.join(first.dir, "spend-ledger.lock"));
    const r = await runMain([], { out: first.out, cat: first.cat, dir: first.dir });
    expect(r.code).toBe(0);
    expect(lines(file).map((x: any) => x.qid)).toEqual(["Q1", "Q2", "Q3", "Q4", "Q5"]);
  });

  it("stops at once, as cap_reached, when the request cap is used up", async () => {
    const fx = fixtures();
    const r = await runMain(["--batch", "1"], { ...fx, agents: agentsWithEntry(fx.out, "2") });
    expect(r.stub).toHaveBeenCalledTimes(2);
    expect(r.sleep).not.toHaveBeenCalled();
    expect(r.code).toBe(0);
    const led = lines(path.join(r.dir, "spend-ledger.jsonl"));
    expect(led.at(-1)).toMatchObject({ type: "end", status: "cap_reached" });
    expect(lines(em.vectorsFile(r.out))).toHaveLength(2);
  });

  it("records which accepted sample it ran under, without the operator's name", async () => {
    const fx = fixtures();
    const summary = acceptedSummary(fx.out, { accepted_by: "Ada Reviewer" });
    const r = await runMain([], { ...fx, summary });
    expect(r.code).toBe(0);
    const agg = JSON.parse(
      readFileSync(
        path.join(r.out, readdirSync(r.out).find((f) => f.endsWith("aggregate.json")) as string),
        "utf8",
      ),
    );
    expect(agg.sample_check).toEqual({
      summary: path.basename(summary),
      summary_sha256: sha(readFileSync(summary)),
      seed: "t1",
      accepted_at: "2026-10-14T15:00:00Z",
      inputs_order: [
        "enrich-gemini-description-wikipedia.jsonl",
        "enrich-gemini-description-none.jsonl",
      ],
    });
    expect(JSON.stringify(agg) + r.logs.join("\n")).not.toContain("Ada Reviewer");
  });

  it("builds the plan in the order the accepted sample was drawn in", async () => {
    // Q1 has two ok drafts with the same time, one in each file. On a tie the file read later
    // wins, so the order decides which draft is embedded.
    const fx = fixtures();
    const t = "2026-10-14T01:00:00Z";
    const wiki = path.join(fx.out, "enrich-gemini-description-wikipedia.jsonl");
    const none = path.join(fx.out, "enrich-gemini-description-none.jsonl");
    jsonl(wiki, [desc("Q1", "ok", t, "The draft in the wikipedia file.")]);
    jsonl(none, [desc("Q1", "ok", t, "The draft in the none file.")]);
    const label = "Driftwood Lanterns 1";
    // Drawn as none, then wikipedia: the wikipedia draft is the latest.
    const r = await runMain([], { ...fx, summary: acceptedSummary(fx.out, {}, [none, wiki]) });
    expect(r.code).toBe(0);
    expect(lines(em.vectorsFile(r.out))[0].text_sha256).toBe(
      sha(`${label}. The draft in the wikipedia file.`),
    );
    // Drawn as wikipedia, then none: the none draft is the latest.
    const fx2 = fixtures();
    jsonl(path.join(fx2.out, "enrich-gemini-description-wikipedia.jsonl"), [
      desc("Q1", "ok", t, "The draft in the wikipedia file."),
    ]);
    jsonl(path.join(fx2.out, "enrich-gemini-description-none.jsonl"), [
      desc("Q1", "ok", t, "The draft in the none file."),
    ]);
    const r2 = await runMain([], { ...fx2 });
    expect(lines(em.vectorsFile(r2.out))[0].text_sha256).toBe(
      sha(`${label}. The draft in the none file.`),
    );
  });

  it("checks the acceptance against the bytes it embeds, read once", async () => {
    // The summary describes a replacement file; the file is swapped in only after the run has
    // read it. The run must refuse: what it read is not what was accepted.
    const fx = fixtures();
    const none = path.join(fx.out, "enrich-gemini-description-none.jsonl");
    const original = readFileSync(none);
    jsonl(none, [desc("Q2", "ok", "2026-10-14T05:00:00Z", "A replacement draft.")]);
    const replacement = readFileSync(none);
    const summary = acceptedSummary(fx.out);
    writeFileSync(none, original);
    const dir = records();
    await expect(
      runMain([], { ...fx, dir, summary, afterSnapshot: () => writeFileSync(none, replacement) }),
    ).rejects.toThrow(/not the description files read now/);
    expect(existsSync(path.join(dir, "spend-ledger.jsonl"))).toBe(false);
  });

  it("refuses, before opening a run, without the operator's accepted sample check", async () => {
    const cases: Array<[string, (out: string) => string | null, RegExp]> = [
      ["no --sample-summary", () => null, /needs --sample-summary/],
      [
        "not accepted",
        (o) => acceptedSummary(o, { accepted_by: "", accepted_at: "" }),
        /not filled in/,
      ],
      ["accepted_at empty", (o) => acceptedSummary(o, { accepted_at: "" }), /not filled in/],
      ["accepted_by blank", (o) => acceptedSummary(o, { accepted_by: "  " }), /not filled in/],
      ["accepted_at not a date", (o) => acceptedSummary(o, { accepted_at: "soon" }), /not a date/],
      [
        "4 wrong",
        (o) => acceptedSummary(o, { counts: { wrong: 4, unchecked: 0 } }),
        /meet its line/,
      ],
      ["line not met", (o) => acceptedSummary(o, { meets_line: false }), /meet its line/],
      ["99 rows", (o) => acceptedSummary(o, { n: 99 }), /meet its line/],
      ["incomplete", (o) => acceptedSummary(o, { complete: false }), /meet its line/],
      [
        "unchecked rows",
        (o) => acceptedSummary(o, { counts: { wrong: 0, unchecked: 2 } }),
        /meet its line/,
      ],
      ["a friction summary", (o) => acceptedSummary(o, { kind: "friction" }), /not a description/],
      ["another schema", (o) => acceptedSummary(o, { schema: "x" }), /not a description/],
      ["a sheet with a path", (o) => acceptedSummary(o, { sheet: "../x.csv" }), /name its sheet/],
      [
        "the sheet edited after scoring",
        (o) => {
          const f = acceptedSummary(o);
          writeFileSync(f.replace(/\.summary\.json$/, ".csv"), "n,qid,verdict\n1,Q1,wrong\n");
          return f;
        },
        /sheet changed/,
      ],
      [
        "the meta file edited after scoring",
        (o) => {
          const f = acceptedSummary(o);
          writeFileSync(f.replace(/\.summary\.json$/, ".meta.json"), "{}\n");
          return f;
        },
        /meta file changed/,
      ],
      [
        "a draft file changed after the sample was drawn",
        (o) => {
          const f = acceptedSummary(o);
          jsonl(path.join(o, "enrich-gemini-description-none.jsonl"), [
            desc("Q2", "ok", "2026-10-14T05:00:00Z", "A later draft."),
          ]);
          return f;
        },
        /not the description files read now/,
      ],
      [
        "a summary of only one of the files",
        (o) => acceptedSummary(o, {}, descFiles(o).slice(0, 1)),
        /not the description files read now/,
      ],
      [
        "one file listed twice",
        (o) => acceptedSummary(o, {}, [descFiles(o)[0], descFiles(o)[0]]),
        /not the description files read now/,
      ],
      ["a missing summary", (o) => path.join(o, "nowhere.summary.json"), /cannot be read/],
    ];
    for (const [name, make, err] of cases) {
      const fx = fixtures();
      const dir = records();
      await expect(runMain([], { ...fx, dir, summary: make(fx.out) }), name).rejects.toThrow(err);
      expect(existsSync(path.join(dir, "spend-ledger.jsonl")), name).toBe(false);
      expect(existsSync(em.vectorsFile(fx.out)), name).toBe(false);
    }
  });

  it("counts an answer with no billable count at its bound", async () => {
    const r = await runMain([], { stub: stubVertex({ noMetadata: true }) });
    const led = lines(path.join(r.dir, "spend-ledger.jsonl"));
    expect(led.find((l: any) => l.type === "result").outcome).toBe("unpriceable");
  });

  it("refuses an output folder the entry does not name, or one inside the repository", async () => {
    const fx = fixtures();
    await expect(
      runMain([], { out: fx.out, cat: fx.cat, agents: agentsWithEntry(tmp("elsewhere-")) }),
    ).rejects.toThrow(/output location entry/);
    await expect(
      em.main(["--run", "--entry", ENTRY, "--reserve", "1", "--out", path.join(ROOT, "test")], {}),
    ).rejects.toThrow(/outside the repository/);
  });

  it("refuses a reserve above the cap or the entry's headroom", async () => {
    await expect(runMain(["--reserve", "6"])).rejects.toThrow(/at most 5/);
    const fx = fixtures();
    await expect(
      runMain(["--reserve", "2"], {
        out: fx.out,
        cat: fx.cat,
        agents: agentsWithEntry(fx.out, "3000", "$1"),
      }),
    ).rejects.toThrow(/has \$1 left/);
  });

  it("dry run: sends nothing, writes nothing and repairs nothing", async () => {
    const fx = fixtures();
    const file = em.vectorsFile(fx.out);
    writeFileSync(file, '{"schema":"mgpl-embedding/1","qid":"Q1"');
    const before = readFileSync(file, "utf8");
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((s: string) => {
      logs.push(s);
    });
    const code = await em.main(["--out", fx.out], { catalogue: fx.cat });
    expect(code).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readdirSync(fx.out).sort()).toEqual([
      "embed-descriptions-text-embedding-005-768.jsonl",
      "enrich-gemini-description-none.jsonl",
      "enrich-gemini-description-wikipedia.jsonl",
    ]);
  });

  it("WU-034: handles title, friction, and genre modes, whole-QID title skips, and pre-override hashes", () => {
    const out = tmp("embed-wu034-");
    expect(path.basename(em.vectorsFile(out, "description"))).toBe(
      "embed-descriptions-text-embedding-005-768.jsonl",
    );
    expect(path.basename(em.vectorsFile(out, "title"))).toBe(
      "embed-descriptions-title-text-embedding-005-768.jsonl",
    );
    expect(path.basename(em.vectorsFile(out, "friction"))).toBe(
      "embed-descriptions-friction-text-embedding-005-768.jsonl",
    );
    expect(path.basename(em.vectorsFile(out, "genre"))).toBe(
      "embed-descriptions-genre-text-embedding-005-768.jsonl",
    );
    const cat = tmp("embed-cat-wu034-");
    jsonl(path.join(cat, "wikidata.jsonl"), [
      { qid: "Q10", label: "Beta" },
      { qid: "Q2", label: "Alpha" },
      { qid: "Q3", label: "Oversized" },
    ]);
    jsonl(path.join(cat, "wikidata-xids.jsonl"), [
      { qid: "Q2", aliases: ["Zed", "Alpha", "  "] },
      { qid: "Q3", aliases: ["x".repeat(80_001)] },
    ]);
    const titles = em.buildTitleItems(cat);
    expect(titles.too_long).toBe(1);
    expect(titles.items.map((x: any) => `${x.qid}:${x.text}`)).toEqual([
      "Q2:Alpha\nZed",
      "Q10:Beta",
    ]);
  });
});

// WU-034 corrected-mode tests. Every value and file below is synthetic.
const CORR_BATCH = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
function correctedFixture(n = 3, lengths?: number[]) {
  const out = tmp("corrected-vectors-"),
    cat = tmp("corrected-labels-"),
    bundle = tmp("corrected-input-");
  const rows = Array.from({ length: n }, (_, i) => {
    const qid = `Q${i + 1}`,
      title = i === 1 ? "Wait, What?" : `Glass Harbor ${i + 1}`;
    const description = lengths
      ? "x".repeat(lengths[i] - Buffer.byteLength(em.textFor(title, "")))
      : n === 66
        ? "x".repeat(380)
        : `Corrected words for ${qid}.`;
    return {
      schema: "mgpl-corrected-description-embedding-input/1",
      qid,
      correction_batch_id: CORR_BATCH,
      revision_seq: i + 1,
      title,
      description,
      description_sha256: sha(description),
      text_sha256: sha(em.textFor(title, description)),
      stale_text_sha256: sha(em.textFor(title, `Old words for ${qid}.`)),
      generation: {
        run_id: "run-d",
        attempt_id: `run-d:${qid}`,
        promoted_at: "now",
        sample_summary_sha256: "a".repeat(64),
      },
      revision_approval_sha256: null,
    };
  });
  const file = path.join(
    out,
    `embed-descriptions-corrected-description-${CORR_BATCH}-text-embedding-005-768.jsonl`,
  );
  const history = em.vectorsFile(out),
    manifest: any = {
      schema: "mgpl-corrected-description-export/1",
      mode: "corrected-description-embedding",
      exporter: { sha256: "a".repeat(64), dirty: false },
      correction: {
        batch_id: CORR_BATCH,
        contract: "mgpl-description-correction/2",
        action: "apply",
        factual_certification: "none",
        rolled_back: false,
        target_count: n,
        ...Object.fromEntries(
          [
            "plan_sha256",
            "corrections_sha256",
            "before_images_sha256",
            "guards_sha256",
            "approval_sha256",
            "pilot_approval_sha256",
            "approval_export_sha256",
          ].map((k) => [k, "a".repeat(64)]),
        ),
      },
    };
  function save() {
    const bytes = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    writeFileSync(path.join(bundle, "snapshot.jsonl"), bytes);
    manifest.snapshot = {
      file: "snapshot.jsonl",
      bytes: Buffer.byteLength(bytes),
      records: rows.length,
      sha256: sha(bytes),
    };
    writeFileSync(path.join(bundle, "manifest.json"), JSON.stringify(manifest));
  }
  save();
  jsonl(
    path.join(cat, "wikidata.jsonl"),
    rows.map((r) => ({ qid: r.qid, label: r.title })),
  );
  jsonl(history, [
    { schema: em.SCHEMA, model: em.MODEL, dimensions: 768, qid: "Q1", text_sha256: "older" },
    ...rows.map((r) => ({
      schema: em.SCHEMA,
      model: em.MODEL,
      dimensions: 768,
      qid: r.qid,
      text_sha256: r.stale_text_sha256,
      description: { run_id: r.generation.run_id, attempt_id: r.generation.attempt_id },
    })),
  ]);
  const context = () => ({
    manifest,
    snapshotHash: manifest.snapshot.sha256,
    byQid: new Map(rows.map((r) => [r.qid, r])),
  });
  const record = (i = 0) => ({
    schema: em.SCHEMA,
    qid: rows[i].qid,
    model: em.MODEL,
    dimensions: 768,
    task_type: em.TASK_TYPE,
    text_kind: "description",
    text_sha256: rows[i].text_sha256,
    description: { run_id: rows[i].generation.run_id, attempt_id: rows[i].generation.attempt_id },
    correction: {
      batch_id: CORR_BATCH,
      revision_seq: rows[i].revision_seq,
      description_sha256: rows[i].description_sha256,
      input_snapshot_sha256: manifest.snapshot.sha256,
      approval_sha256: manifest.correction.approval_sha256,
    },
    vector_f32le_b64: em.encodeVector(vec(1)),
    run_id: "emb-1",
    attempt_id: "emb-1:1",
    at: "2026-10-24T00:00:00.000Z",
  });
  return {
    out,
    cat,
    bundle,
    file,
    history,
    rows,
    manifest,
    save,
    context,
    record,
    argv: [
      "--corrected-input",
      bundle,
      "--correction-batch",
      CORR_BATCH,
      "--expect-targets",
      String(n),
      "--out",
      out,
    ],
  };
}

/** F-GUARD mirrors the consumer contract, not the real guard's private admission. */
function correctedDouble(
  out: string,
  opts: { requests?: number; unpriceable?: number; refuse?: number } = {},
) {
  const calls: string[] = [],
    handle = {
      run_id: "emb-test",
      end: vi.fn((status: string) => {
        calls.push(`end:${status}`);
      }),
    };
  let captured: any;
  const correctedGuard = {
    entryHeadroom: vi.fn(async (args: any) => {
      expect(args.mode).toBe("corrected-description");
      calls.push("headroom");
      return { writes_to: out, usd: 5, requests: opts.requests ?? 100, lane: "synthetic" };
    }),
    openRun: vi.fn((args: any) => {
      expect(args.mode).toBe("corrected-description");
      calls.push("open");
      return handle;
    }),
    createCapture: vi.fn(({ guard, maxRequests, baseFetch }: any) => {
      calls.push("capture");
      expect(guard).toBe(handle);
      expect(maxRequests).toBe(opts.requests ?? 100);
      expect(typeof baseFetch).toBe("function");
      const exchanges: any[] = [];
      let attempts = 0;
      captured = {
        exchanges,
        get attempts() {
          return attempts;
        },
        async fetch(input: any, init: any) {
          if (attempts >= maxRequests)
            throw Object.assign(Error("synthetic cap"), { capReached: true });
          if (opts.refuse === attempts + 1)
            throw new lib.GuardRefusal("synthetic", "synthetic refusal");
          const exchange: any = {
            attempt: ++attempts,
            request_body: init.body,
            response_body: null,
            guard: null,
          };
          exchanges.push(exchange);
          const answer = await baseFetch(input, init);
          exchange.guard = answer.ok
            ? opts.unpriceable === attempts
              ? { outcome: "unpriceable" }
              : { outcome: "priced", computed_cost_usd: 0.000001 }
            : { outcome: "http_error" };
          return answer;
        },
      };
      return captured;
    }),
  };
  return { correctedGuard, calls, handle, capture: () => captured };
}

async function runCorrected(f: any, extra: string[] = [], options: any = {}) {
  const d = correctedDouble(f.out, options),
    logs: string[] = [],
    stub = options.stub ?? stubVertex(),
    sleep = vi.fn(async () => {});
  const client = vi.fn((holder: any, httpOptions: any) => {
      d.calls.push("client");
      return makeClient(holder, httpOptions);
    }),
    dir = tmp("corrected-records-");
  const code = await em.main(
    [...f.argv, "--run", "--entry", "#199", "--reserve", options.reserve ?? "1", ...extra],
    {
      catalogue: f.cat,
      dir,
      correctedGuard: d.correctedGuard,
      makeClient: client,
      baseFetch: stub,
      sleep,
      log: (s: string) => logs.push(s),
      now: () => NOW,
      interrupts: new EventEmitter(),
      beforeOpenRun: options.beforeOpenRun,
    },
  );
  const aggregate = JSON.parse(
    readFileSync(
      path.join(
        f.out,
        readdirSync(f.out).find((v) => v.endsWith("aggregate.json"))!,
      ),
      "utf8",
    ),
  );
  expect(readdirSync(dir)).toEqual([]);
  return { code, ...d, stub, sleep, client, logs, aggregate };
}

describe("corrected description embeddings", () => {
  it.each(["missing", "new", "other", "generation"])(
    "R8 refuses latest history %s",
    async (mode) => {
      const f = correctedFixture(),
        history = lines(f.history);
      if (mode === "missing") history.pop();
      else if (mode === "generation") history.at(-1).description.run_id = "other";
      else history.at(-1).text_sha256 = mode === "new" ? f.rows[2].text_sha256 : "b".repeat(64);
      jsonl(f.history, history);
      const before = sha(readFileSync(f.history)),
        listing = readdirSync(f.out);
      await expect(em.main(f.argv, { catalogue: f.cat })).rejects.toMatchObject({
        code: "WU034_CORR_HISTORY",
      });
      expect(sha(readFileSync(f.history))).toBe(before);
      expect(readdirSync(f.out)).toEqual(listing);
    },
  );
  it.each([
    "held-extra",
    "duplicate",
    "gap",
    "unsorted",
    "manifest-batch",
    "hash-type",
    "stale-forged",
    "title",
  ])("R9/R10/R11 refuses %s", async (mode) => {
    const f = correctedFixture();
    if (mode === "held-extra") f.rows.push({ ...f.rows[0], qid: "Q4", revision_seq: 4 });
    if (mode === "duplicate") f.rows[1].qid = "Q1";
    if (mode === "gap") f.rows[1].revision_seq = 3;
    if (mode === "unsorted") [f.rows[0], f.rows[1]] = [f.rows[1], f.rows[0]];
    if (mode === "manifest-batch")
      f.manifest.correction.batch_id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    if (mode === "hash-type") f.rows[0].revision_approval_sha256 = ["a".repeat(64)] as any;
    if (mode === "stale-forged") f.rows[0].stale_text_sha256 = "b".repeat(64);
    if (mode === "title")
      jsonl(
        path.join(f.cat, "wikidata.jsonl"),
        f.rows.map((r: any) => ({
          qid: r.qid,
          label: r.qid === "Q1" ? "Glass Harbour 1" : r.title,
        })),
      );
    f.save();
    const before = readdirSync(f.out);
    await expect(em.main(f.argv, { catalogue: f.cat })).rejects.toThrow();
    expect(readdirSync(f.out)).toEqual(before);
  });
  it("R5/R18 validates candidate correction metadata and preserves a completed candidate", async () => {
    const f = correctedFixture(),
      bad = f.record();
    bad.correction.revision_seq = 9;
    writeFileSync(f.file, JSON.stringify(bad));
    const original = sha(readFileSync(f.file));
    await expect(em.main(f.argv, { catalogue: f.cat })).rejects.toMatchObject({
      code: "WU034_CORR_OUTPUT",
    });
    expect(sha(readFileSync(f.file))).toBe(original);
    const complete = f.rows.map((_: any, i: number) => JSON.stringify(f.record(i))).join("\n");
    writeFileSync(f.file, complete);
    await expect(em.main(f.argv, { catalogue: f.cat })).rejects.toMatchObject({
      code: "WU034_NOTHING_TO_DO",
    });
    expect(readFileSync(f.file, "utf8")).toBe(complete);
  });
  it("R1/R2/R3/R15 writes an isolated reader-compatible cohort, then refuses replay", async () => {
    const f = correctedFixture(),
      history = sha(readFileSync(f.history)),
      logs: string[] = [];
    expect(await em.main(f.argv, { catalogue: f.cat, log: (v: string) => logs.push(v) })).toBe(0);
    expect(JSON.parse(logs[0])).toMatchObject({
      targets: 3,
      history_stale: 3,
      already_refreshed: 0,
      queued: 3,
      candidate_tail: 0,
      torn_tail: 0,
    });
    expect(readdirSync(f.out)).toHaveLength(1);
    const result = await runCorrected(f);
    expect(result.code).toBe(0);
    expect(result.calls).toEqual(["headroom", "open", "capture", "client", "end:completed"]);
    expect(result.aggregate.requests_sent).toBe(result.capture().attempts);
    const records = lines(f.file);
    expect(records).toHaveLength(3);
    records.forEach((r) => expect(em.validateCorrectedRecord(r, f.context())).toBe(r));
    expect(sha(readFileSync(f.history))).toBe(history);
    expect(
      result
        .capture()
        .exchanges.every((e: any) => e.request_body === null && e.response_body === null),
    ).toBe(true);
    expect(result.aggregate.games).toMatchObject({ targets: 3, embedded: 3, queued: 3 });
    for (const row of f.rows) {
      expect(JSON.stringify(result.aggregate)).not.toContain(row.title);
      expect(JSON.stringify(result.logs)).not.toContain(row.description);
    }
    const before = sha(readFileSync(f.file)),
      listing = readdirSync(f.out);
    await expect(em.main(f.argv, { catalogue: f.cat })).rejects.toMatchObject({
      code: "WU034_NOTHING_TO_DO",
    });
    expect(sha(readFileSync(f.file))).toBe(before);
    expect(readdirSync(f.out)).toEqual(listing);
    for (const withDouble of [false, true]) {
      const d = correctedDouble(f.out);
      await expect(
        em.main([...f.argv, "--run"], {
          catalogue: f.cat,
          ...(withDouble
            ? { correctedGuard: d.correctedGuard, makeClient, baseFetch: stubVertex() }
            : {}),
        }),
      ).rejects.toMatchObject({ code: "WU034_NOTHING_TO_DO" });
      expect(d.calls).toEqual([]);
      expect(sha(readFileSync(f.file))).toBe(before);
      expect(readdirSync(f.out)).toEqual(listing);
    }
    const { loadCatalogueEmbeddings } = await import("../../src/services/catalogueSimilarity");
    const Database = (await import("better-sqlite3")).default,
      db = new Database(":memory:");
    try {
      const source = readFileSync(path.resolve("src/db.ts"), "utf8");
      for (const table of ["CatalogueGames", "CatalogueDrafts", "CatalogueEmbeddings"])
        db.exec(
          source.match(
            new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n    \\);`),
          )![0],
        );
      for (const row of f.rows) {
        db.prepare(
          "INSERT INTO CatalogueGames(qid,title,wikidata_url,loaded_at) VALUES(?,?,'synthetic','now')",
        ).run(row.qid, row.title);
        db.prepare(
          "INSERT INTO CatalogueDrafts(qid,kind,value,label,text_sha256,links,model,prompt_version,run_id,attempt_id,drafted_at,sample_summary_sha256,sample_seed,accepted_by,promoted_at) VALUES(?,'description',?,'generated',?,'{}','synthetic','synthetic',?,?,'now',?,'synthetic','synthetic','now')",
        ).run(
          row.qid,
          JSON.stringify({ description: row.description }),
          row.description_sha256,
          row.generation.run_id,
          row.generation.attempt_id,
          "a".repeat(64),
        );
      }
      expect(
        (await loadCatalogueEmbeddings(db, { inputFile: f.file, reviewConfirmed: true })).loaded,
      ).toBe(3);
      // Give history valid vectors/metadata so the failure is freshness, not record shape.
      jsonl(
        f.history,
        records.map((r, i) => ({ ...r, text_sha256: f.rows[i].stale_text_sha256 })),
      );
      await expect(
        loadCatalogueEmbeddings(db, { inputFile: f.history, reviewConfirmed: true }),
      ).rejects.toMatchObject({ code: "TEXT_HASH_MISMATCH" });
    } finally {
      db.close();
    }
  });
  it.each(["candidate", "torn", "whitespace"])(
    "R4/R5 repairs only locked %s tails",
    async (type) => {
      const f = correctedFixture(),
        prefix = JSON.stringify(f.record());
      const content =
        type === "candidate"
          ? prefix
          : prefix + "\n" + (type === "torn" ? JSON.stringify(f.record(1)).slice(0, 40) : " ");
      writeFileSync(f.file, content);
      const logs: string[] = [];
      await em.main(f.argv, { catalogue: f.cat, log: (v: string) => logs.push(v) });
      expect(readFileSync(f.file, "utf8")).toBe(content);
      expect(JSON.parse(logs[0])).toMatchObject({
        already_refreshed: 1,
        queued: 2,
        candidate_tail: type === "candidate" ? 1 : 0,
        torn_tail: type === "candidate" ? 0 : 1,
      });
      const r = await runCorrected(f, ["--batch", "2"]);
      expect(r.code).toBe(0);
      expect(lines(f.file).map((v) => v.qid)).toEqual(["Q1", "Q2", "Q3"]);
      expect(readFileSync(f.file, "utf8").startsWith(prefix + "\n")).toBe(true);
      expect(JSON.parse(r.stub.bodies[0]).instances).toHaveLength(2);
    },
  );
  it.each([
    (r: any) => {
      r.task_type = "RETRIEVAL_DOCUMENT";
    },
    (r: any) => {
      r.description.run_id = "other";
    },
    (r: any) => {
      delete r.description;
    },
    (r: any) => {
      r.at = "invalid";
    },
    (r: any) => {
      r.at = "2026-10-24";
    },
    (r: any) => {
      r.run_id = "";
    },
    (r: any) => {
      r.attempt_id = "";
    },
    (r: any) => {
      r.attempt_id = "other:1";
    },
    (r: any) => {
      r.correction.revision_seq = 9;
    },
    (r: any) => {
      r.correction.description_sha256 = "b".repeat(64);
    },
    (r: any) => {
      r.correction.approval_sha256 = "b".repeat(64);
    },
    (r: any) => {
      r.description.run_id = null;
    },
    (r: any) => {
      delete r.text_kind;
    },
    (r: any) => {
      r.text_kind = "title";
    },
    (r: any) => {
      r.extra = 1;
    },
    (r: any) => {
      r.correction.extra = 1;
    },
    (r: any) => {
      r.vector_f32le_b64 = "AAAA";
    },
    (r: any) => {
      r.vector_f32le_b64 = Buffer.alloc(3072).toString("base64");
    },
    (r: any) => {
      r.vector_f32le_b64 += " ";
    },
    (r: any) => {
      r.qid = "Q5";
    },
    (r: any) => {
      r.correction.batch_id = "other";
    },
    (r: any) => {
      r.correction.input_snapshot_sha256 = "b".repeat(64);
    },
  ])("R6/R7/R18 refuses malformed output before admission %#", async (mutate) => {
    const f = correctedFixture(),
      r = f.record();
    mutate(r);
    jsonl(f.file, [r]);
    const before = sha(readFileSync(f.file)),
      listing = readdirSync(f.out),
      d = correctedDouble(f.out);
    await expect(
      em.main([...f.argv, "--run"], {
        catalogue: f.cat,
        correctedGuard: d.correctedGuard,
        makeClient,
        baseFetch: stubVertex(),
      }),
    ).rejects.toMatchObject({ code: "WU034_CORR_OUTPUT" });
    expect(d.calls).toEqual([]);
    expect(sha(readFileSync(f.file))).toBe(before);
    expect(readdirSync(f.out)).toEqual(listing);
  });
  it("R5b/c/R7 rejects invalid candidate, foreign candidate and duplicate tails", async () => {
    const f = correctedFixture();
    for (const tail of [
      "123",
      JSON.stringify({ ...f.record(1), task_type: "RETRIEVAL_DOCUMENT" }),
      JSON.stringify(f.record()),
    ]) {
      writeFileSync(f.file, JSON.stringify(f.record()) + "\n" + tail);
      const before = sha(readFileSync(f.file));
      for (const mode of ["dry", "real", "double"]) {
        const d = correctedDouble(f.out),
          listing = readdirSync(f.out);
        await expect(
          em.main([...f.argv, ...(mode === "dry" ? [] : ["--run"])], {
            catalogue: f.cat,
            ...(mode === "double"
              ? { correctedGuard: d.correctedGuard, makeClient, baseFetch: stubVertex() }
              : {}),
          }),
        ).rejects.toMatchObject({ code: "WU034_CORR_OUTPUT" });
        expect(d.calls).toEqual([]);
        expect(sha(readFileSync(f.file))).toBe(before);
        expect(readdirSync(f.out)).toEqual(listing);
      }
    }
  });
  it("R18 allows exact null generation pairs and refuses a string against null", async () => {
    const f = correctedFixture();
    f.rows[0].generation.run_id = null as any;
    f.rows[0].generation.attempt_id = null as any;
    f.save();
    const r = f.record();
    jsonl(f.file, [r]);
    expect(em.scanCorrectedFile(f.file, f.context()).done.size).toBe(1);
    r.description.run_id = "run-d" as any;
    jsonl(f.file, [r]);
    expect(() => em.scanCorrectedFile(f.file, f.context())).toThrow();
  });
  it("R19/R21 handles completion races and refuses lost done rows without capture", async () => {
    const f = correctedFixture();
    jsonl(f.file, [f.record(), f.record(1)]);
    const complete = await runCorrected(f, [], {
      beforeOpenRun: () => jsonl(f.file, [f.record(), f.record(1), f.record(2)]),
    });
    expect(complete.code).toBe(0);
    expect(complete.client).not.toHaveBeenCalled();
    expect(complete.correctedGuard.createCapture).not.toHaveBeenCalled();
    expect(complete.aggregate.games).toMatchObject({
      queued_before_lock: 1,
      queued: 0,
      embedded: 0,
    });
    const g = correctedFixture();
    jsonl(g.file, [g.record()]);
    const lost = await runCorrected(g, [], { beforeOpenRun: () => writeFileSync(g.file, "") });
    expect(lost.code).toBe(1);
    expect(lost.aggregate.stop_reason).toBe("WU034_CORR_OUTPUT");
    expect(lost.client).not.toHaveBeenCalled();
    expect(readFileSync(g.file, "utf8")).toBe("");
  });
  it("R20 replaces the batches and reservation bound after locking", async () => {
    const f = correctedFixture(3, [1900, 100, 1900]),
      rates = await lib.loadRates();
    const items = f.rows.map((r: any) => ({ ...r, text: em.textFor(r.title, r.description) }));
    const pre = em.rebuildCorrectedPlan(items, new Map(), 2, rates),
      locked = em.rebuildCorrectedPlan(items, new Map([["Q2", "done"]]), 2, rates);
    expect(locked.bound).toBeGreaterThan(pre.bound);
    const r = await runCorrected(f, ["--batch", "2"], {
      reserve: pre.bound.toFixed(12),
      beforeOpenRun: () => jsonl(f.file, [f.record(1)]),
    });
    expect(r.code).toBe(1);
    expect(r.client).not.toHaveBeenCalled();
    expect(r.aggregate.stop_reason).toMatch(/cannot hold/);
    const g = correctedFixture(3, [1900, 100, 1900]);
    const ok = await runCorrected(g, ["--batch", "2"], {
      beforeOpenRun: () => jsonl(g.file, [g.record(1)]),
    });
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stub.bodies[0]).instances.map((v: any) => v.content)).toEqual([
      items[0].text,
      items[2].text,
    ]);
  });
  it("R14 plans 66 targets in two byte-bounded requests", async () => {
    const f = correctedFixture(66),
      r = await runCorrected(f);
    expect(r.stub).toHaveBeenCalledTimes(2);
    expect(lines(f.file)).toHaveLength(66);
    for (const b of r.stub.bodies)
      expect(
        JSON.parse(b).instances.reduce((n: number, v: any) => n + Buffer.byteLength(v.content), 0),
      ).toBeLessThanOrEqual(19000);
  });
  it.each(["retry", "cap", "bad", "unpriceable", "refusal"])(
    "R23 exercises real producer loop through %s capture contract",
    async (mode) => {
      const f = correctedFixture(),
        stub = stubVertex({ fail: mode === "retry" ? [1] : [], badSize: mode === "bad" });
      const r = await runCorrected(f, ["--batch", mode === "retry" ? "2" : "1"], {
        stub,
        requests: mode === "cap" ? 1 : 100,
        unpriceable: mode === "unpriceable" ? 1 : undefined,
        refuse: mode === "refusal" ? 2 : undefined,
      });
      if (mode === "retry") {
        expect(r.sleep).toHaveBeenCalledWith(5000);
        expect(r.aggregate.requests_sent).toBe(3);
        expect(r.code).toBe(0);
        expect(r.capture().exchanges.map((e: any) => e.guard.outcome)).toEqual([
          "http_error",
          "priced",
          "priced",
        ]);
      }
      if (mode === "cap") {
        expect(r.code).toBe(0);
        expect(r.aggregate.end_status).toBe("cap_reached");
        expect(lines(f.file)).toHaveLength(1);
        const logs: string[] = [];
        await em.main(f.argv, { catalogue: f.cat, log: (s: string) => logs.push(s) });
        expect(JSON.parse(logs[0])).toMatchObject({ already_refreshed: 1, queued: 2 });
        const resumed = await runCorrected(f, ["--batch", "1"]);
        expect(resumed.code).toBe(0);
        expect(resumed.capture()).not.toBe(r.capture());
        expect(resumed.stub).toHaveBeenCalledTimes(2);
        expect(lines(f.file).map((v) => v.qid)).toEqual(["Q1", "Q2", "Q3"]);
        expect(resumed.aggregate.games).toMatchObject({
          already_refreshed: 1,
          queued: 2,
          embedded: 2,
        });
      }
      if (mode === "bad") {
        expect(r.code).toBe(1);
        expect(r.aggregate.stop_reason).toBe("3 unusable answers in a row");
        expect(existsSync(f.file)).toBe(false);
      }
      if (mode === "unpriceable") expect(r.aggregate.unpriced_requests).toBe(1);
      if (mode === "refusal") {
        expect(r.code).toBe(1);
        expect(r.aggregate.stop_reason).toMatch(/synthetic/);
        expect(r.aggregate.requests_sent).toBe(1);
        expect(lines(f.file).map((v) => v.qid)).toEqual(["Q1"]);
      }
      const bound = em.planBound(
        await lib.loadRates(),
        em.planBatches(
          f.rows.map((v: any) => ({ text: em.textFor(v.title, v.description) })),
          mode === "retry" ? 2 : 1,
        ),
      );
      const expected = r
        .capture()
        .exchanges.reduce(
          (n: number, e: any) =>
            n + (e.guard?.outcome === "priced" ? e.guard.computed_cost_usd : bound),
          0,
        );
      expect(r.aggregate.computed_cost_usd).toBe(lib.round(expected));
      expect(
        r
          .capture()
          .exchanges.every((e: any) => e.request_body === null && e.response_body === null),
      ).toBe(true);
    },
  );
  it("R22 keeps real guard private and rejects partial or unsafe seams before flags", async () => {
    expect(() =>
      lib.createCapture({ guard: { run_id: "test", end() {} }, baseFetch: stubVertex() }),
    ).toThrow(/not a run/);
    const f = correctedFixture();
    for (const run of [false, true])
      for (const key of ["entryHeadroom", "openRun", "createCapture", "makeClient", "baseFetch"])
        for (const invalid of [undefined, "not a function"]) {
          const d = correctedDouble(f.out),
            deps: any = {
              correctedGuard: d.correctedGuard,
              makeClient,
              baseFetch: stubVertex(),
              catalogue: f.cat,
            };
          if (key in d.correctedGuard) (d.correctedGuard as any)[key] = invalid;
          else deps[key] = invalid;
          const listing = readdirSync(f.out),
            history = sha(readFileSync(f.history));
          await expect(em.main([...f.argv, ...(run ? ["--run"] : [])], deps)).rejects.toMatchObject(
            {
              code: "WU034_CORR_SEAM",
            },
          );
          expect(d.calls).toEqual([]);
          expect(readdirSync(f.out)).toEqual(listing);
          expect(sha(readFileSync(f.history))).toBe(history);
        }
    const d = correctedDouble(f.out);
    await em.main(f.argv, {
      catalogue: f.cat,
      correctedGuard: d.correctedGuard,
      makeClient,
      baseFetch: stubVertex(),
      log() {},
    });
    expect(d.calls).toEqual([]);
    const source = readFileSync(path.resolve("scripts/catalogue/embed-descriptions.mjs"), "utf8");
    expect(source).toMatch(/await main\(argv\)/);
    expect(source).not.toContain("process.env");
    expect(source).not.toContain("GUARD_INTERNALS");
  });
  it("R22 existing description and title routes ignore the corrected seam", async () => {
    const results: any[] = [];
    const forbidden = () => {
      throw Error("corrected seam reached from legacy mode");
    };
    for (const seam of [
      undefined,
      { entryHeadroom: forbidden, openRun: forbidden, createCapture: forbidden },
    ]) {
      const f = fixtures(),
        dir = records(),
        summary = acceptedSummary(f.out);
      const code = await em.main(
        ["--run", "--entry", ENTRY, "--reserve", "1", "--out", f.out, "--sample-summary", summary],
        {
          catalogue: f.cat,
          dir,
          agentsPath: agentsWithEntry(f.out),
          now: () => NOW,
          sleep: async () => {},
          baseFetch: stubVertex(),
          makeClient,
          correctedGuard: seam,
          interrupts: new EventEmitter(),
          log() {},
        },
      );
      results.push({
        code,
        records: lines(em.vectorsFile(f.out)).map((r) => [r.qid, r.text_sha256]),
        ledger: lines(path.join(dir, "spend-ledger.jsonl")).map((r) => r.type),
      });
      expect(
        await em.main(["--text", "title", "--out", f.out], {
          catalogue: f.cat,
          correctedGuard: seam,
        }),
      ).toBe(0);
    }
    expect(results[0]).toEqual(results[1]);
  });
  it("R13 CLI refuses every synthetic ledger label without a reachable seam", () => {
    const f = correctedFixture(),
      root = tmp("corrected-cli-root-"),
      dir = tmp("corrected-cli-records-");
    cpSync(path.resolve("scripts"), path.join(root, "scripts"), { recursive: true });
    const preload = path.join(root, "deny-network.mjs");
    writeFileSync(preload, 'globalThis.fetch = () => { throw new Error("network forbidden"); };');
    const authorization = readFileSync(agentsWithEntry(f.out), "utf8");
    for (const label of ["EMB", "EMB-2", "TEST-CORRECTED"]) {
      writeFileSync(
        path.join(root, "AGENTS.md"),
        authorization.replace("#992 (EMB)", `#992 (${label})`),
      );
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          pathToFileURL(preload).href,
          path.join(root, "scripts/catalogue/embed-descriptions.mjs"),
          ...f.argv,
          "--run",
          "--entry",
          "#992",
          "--reserve",
          "1",
          "--catalogue",
          f.cat,
          "--show-refusal",
        ],
        { encoding: "utf8", env: { ...process.env, MGPL_GCP_DIR: dir } },
      );
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain("RUN GUARD REFUSED (mode)");
      expect(result.stderr).toContain('mode "corrected-description"');
      expect(readdirSync(dir)).toEqual([]);
    }
  });
  it("R8-R12 rejects history, forged inputs, labels, retention and flag conflicts before writes", async () => {
    for (const mode of [
      "history",
      "tail",
      "label",
      "extra",
      "retention",
      "dirty",
      "snapshot",
      "rolled",
    ]) {
      const f = correctedFixture();
      if (mode === "history") jsonl(f.history, []);
      if (mode === "tail") writeFileSync(f.history, readFileSync(f.history, "utf8").trimEnd());
      if (mode === "label") jsonl(path.join(f.cat, "wikidata.jsonl"), []);
      if (mode === "extra") {
        (f.rows[0] as any).extra = true;
        f.save();
      }
      if (mode === "retention") {
        f.rows[0].stale_text_sha256 = f.rows[0].text_sha256;
        f.save();
      }
      if (mode === "dirty") {
        f.manifest.exporter.dirty = true;
        f.save();
        const logs: string[] = [],
          listing = readdirSync(f.out),
          history = sha(readFileSync(f.history));
        expect(await em.main(f.argv, { catalogue: f.cat, log: (s: string) => logs.push(s) })).toBe(
          0,
        );
        expect(JSON.parse(logs[0])).toMatchObject({ exporter_dirty: true, queued: 3 });
        expect(readdirSync(f.out)).toEqual(listing);
        expect(sha(readFileSync(f.history))).toBe(history);
      }
      if (mode === "snapshot") writeFileSync(path.join(f.bundle, "snapshot.jsonl"), "edited");
      if (mode === "rolled") {
        f.manifest.correction.rolled_back = true;
        f.save();
      }
      const before = readdirSync(f.out);
      await expect(
        em.main([...f.argv, ...(mode === "dirty" ? ["--run"] : [])], { catalogue: f.cat }),
      ).rejects.toThrow();
      expect(readdirSync(f.out)).toEqual(before);
    }
    const f = correctedFixture();
    for (const extra of [
      ["--sample-summary", "x"],
      ["--promoted-input", "x"],
      ["--text", "title"],
    ])
      await expect(em.main([...f.argv, ...extra])).rejects.toMatchObject({
        code: "WU034_CORR_FLAGS",
      });
    for (const entry of ["#199", "#208"]) {
      const dir = tmp("corrected-real-refusal-");
      await expect(
        em.main([...f.argv, "--run", "--entry", entry, "--reserve", "1"], {
          catalogue: f.cat,
          dir,
          agentsPath: path.join(
            ROOT,
            "DOCS/governance/history/pre-cli-adoption-2026-11-10/AGENTS.md",
          ),
        }),
      ).rejects.toMatchObject({ code: "WU034_MODE_ENTRY" });
      expect(readdirSync(dir)).toEqual([]);
    }
    expect(
      await em.cli(
        [...f.argv, "--run", "--entry", "#199", "--reserve", "1", "--catalogue", f.cat],
        () => {},
      ),
    ).toBe(2);
  });
});

// Admission WUD r2: selected G10 supersedes only the earlier corrected --limit refusal.
function correctedPolicyBase(text: string) {
  let binding = false;
  return text
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      if (trimmed === "#### Corrected-description binding") {
        binding = true;
        return false;
      }
      if (binding && /^#{1,4} /.test(trimmed)) binding = false;
      return !binding && !/^\|[^|]*\(EMB-CORR\)\s*\|/.test(trimmed);
    })
    .join("\n");
}

describe("corrected admission producer wiring", () => {
  it.each([false, true])(
    "T18 drives actual producer/private guard/SDK with inherited authority %s",
    async (inherited) => {
      const f = correctedFixture(66),
        dir = records(),
        agentsPath = agentsWithEntry(f.out, "32", "$1");
      const binding = `\nSynthetic binding.\n\n#### Corrected-description binding\n\n| Entry | Correction batch | Target count | Manifest SHA-256 | Snapshot SHA-256 | Credit record age |\n| --- | --- | --- | --- | --- | --- |\n| ${ENTRY} | ${CORR_BATCH} | 66 | ${sha(readFileSync(path.join(f.bundle, "manifest.json")))} | ${sha(readFileSync(path.join(f.bundle, "snapshot.jsonl")))} | 168 hours |\n\n`;
      let authority = readFileSync(agentsPath, "utf8");
      if (inherited) {
        const priorRow = authority
          .split("\n")
          .find((line) => line.startsWith(`| ${ENTRY} (EMB)`))!
          .replace(`${ENTRY} (EMB)`, "#999991 (EMB-CORR)");
        authority = authority
          .replace(/^### 3\.2/m, `${binding.replaceAll(ENTRY, "#999991")}### 3.2`)
          .replace(/^(\| #208[^\n]*\n)/m, (_match, previous) => `${previous}${priorRow}\n`);
      }
      writeFileSync(
        agentsPath,
        correctedPolicyBase(authority)
          .replace(`${ENTRY} (EMB)`, `${ENTRY} (EMB-CORR)`)
          .replace(/^### 3\.2/m, `${binding}### 3.2`),
      );
      writeFileSync(
        path.join(dir, "permissions.json"),
        JSON.stringify({ read_at: new Date(NOW - 3_600_000).toISOString() }),
      );
      const stub = stubVertex(),
        log = vi.fn();
      expect(
        await em.main([...f.argv, "--run", "--entry", ENTRY, "--reserve", "0.05"], {
          catalogue: f.cat,
          dir,
          agentsPath,
          now: () => NOW,
          makeClient,
          baseFetch: stub,
          sleep: async () => {},
          interrupts: new EventEmitter(),
          log,
        }),
      ).toBe(0);
      expect(stub).toHaveBeenCalledTimes(2);
      expect(lines(f.file)).toHaveLength(66);
      const ledger = lines(path.join(dir, "spend-ledger.jsonl"));
      expect(ledger[0]).toMatchObject({
        corrected_binding: { batch_id: CORR_BATCH, target_count: 66 },
        credit_age_limit_hours: 168,
      });
      expect(ledger.filter((row) => row.type === "attempt")).toHaveLength(2);
      expect(ledger.filter((row) => row.type === "result").map((row) => row.outcome)).toEqual([
        "priced",
        "priced",
      ]);
      expect(ledger.at(-1)).toMatchObject({ type: "end", status: "completed" });
      expect(existsSync(path.join(dir, lib.LOCK_FILE))).toBe(false);
    },
  );
  it("G9 passes the original P3 buffers even when files change before reservation", async () => {
    const f = correctedFixture(),
      manifest = readFileSync(path.join(f.bundle, "manifest.json")),
      snapshot = readFileSync(path.join(f.bundle, "snapshot.jsonl"));
    const r = await runCorrected(f, [], {
      beforeOpenRun: () => {
        writeFileSync(path.join(f.bundle, "manifest.json"), "not the original manifest");
        writeFileSync(path.join(f.bundle, "snapshot.jsonl"), "not the original snapshot");
      },
    });
    expect(r.code).toBe(0);
    const passed = r.correctedGuard.openRun.mock.calls[0][0].corrected;
    expect(Buffer.isBuffer(passed.manifestBytes)).toBe(true);
    expect(Buffer.isBuffer(passed.snapshotBytes)).toBe(true);
    expect(passed.manifestBytes.equals(manifest)).toBe(true);
    expect(passed.snapshotBytes.equals(snapshot)).toBe(true);
  });
  it("T20 limit5 locks Q1-Q5 and never refills a concurrently completed Q1 with Q6", async () => {
    const f = correctedFixture(66),
      r = await runCorrected(f, ["--limit", "5", "--batch", "100"], {
        beforeOpenRun: () => jsonl(f.file, [f.record()]),
      });
    expect(r.code).toBe(0);
    expect(r.stub).toHaveBeenCalledTimes(1);
    const texts = JSON.parse(r.stub.bodies[0]).instances.map((v: any) => v.content);
    expect(texts).toEqual(
      f.rows.slice(1, 5).map((row: any) => em.textFor(row.title, row.description)),
    );
    expect(texts).not.toContain(em.textFor(f.rows[5].title, f.rows[5].description));
    expect(lines(f.file).map((row) => row.qid)).toEqual(["Q1", "Q2", "Q3", "Q4", "Q5"]);
    expect(r.aggregate.games).toMatchObject({ queued_before_lock: 5, queued: 4, embedded: 4 });
  });
  it.each(["0", "-1", "1.5", "abc", "67"])(
    "T21 refuses corrected limit %s before any writes",
    async (limit) => {
      const f = correctedFixture(66),
        dir = records(),
        d = correctedDouble(f.out),
        listing = readdirSync(f.out),
        before = sha(readFileSync(f.history));
      const ledgerBefore = readdirSync(dir);
      await expect(
        em.main([...f.argv, "--run", "--limit", limit], {
          catalogue: f.cat,
          dir,
          correctedGuard: d.correctedGuard,
          makeClient,
          baseFetch: stubVertex(),
        }),
      ).rejects.toMatchObject({ code: "WU034_CORR_FLAGS" });
      expect(d.calls).toEqual([]);
      expect(readdirSync(f.out)).toEqual(listing);
      expect(sha(readFileSync(f.history))).toBe(before);
      expect(readdirSync(dir)).toEqual(ledgerBefore);
    },
  );
  it("T21 limit66 queues the complete 66-row binding", async () => {
    const f = correctedFixture(66),
      logs: string[] = [];
    expect(
      await em.main([...f.argv, "--limit", "66"], {
        catalogue: f.cat,
        log: (s: string) => logs.push(s),
      }),
    ).toBe(0);
    expect(JSON.parse(logs[0])).toMatchObject({ targets: 66, queued: 66 });
    const r = await runCorrected(f, ["--limit", "66"]);
    expect(r.code).toBe(0);
    expect(lines(f.file)).toHaveLength(66);
  });
  it("T23 complete66 candidate remains byte-identical and refuses before guard or output in dry/run", async () => {
    const f = correctedFixture(66),
      dir = tmp("corrected-no-work-records-");
    writeFileSync(
      f.file,
      f.rows.map((_: any, i: number) => JSON.stringify(f.record(i))).join("\n"),
    );
    const before = sha(readFileSync(f.file)),
      listing = readdirSync(f.out);
    const agentsPath = agentsWithEntry(f.out, "32", "$1"),
      text = readFileSync(agentsPath, "utf8");
    const binding = `\nSynthetic binding.\n\n#### Corrected-description binding\n\n| Entry | Correction batch | Target count | Manifest SHA-256 | Snapshot SHA-256 | Credit record age |\n| --- | --- | --- | --- | --- | --- |\n| ${ENTRY} | ${CORR_BATCH} | 66 | ${sha(readFileSync(path.join(f.bundle, "manifest.json")))} | ${sha(readFileSync(path.join(f.bundle, "snapshot.jsonl")))} | 168 hours |\n\n`;
    writeFileSync(
      agentsPath,
      correctedPolicyBase(text)
        .replace("#992 (EMB)", "#992 (EMB-CORR)")
        .replace(/^### 3\.2/m, `${binding}### 3.2`),
    );
    for (const run of [false, true]) {
      const d = correctedDouble(f.out),
        log = vi.fn(),
        client = vi.fn(makeClient);
      await expect(
        em.main([...f.argv, ...(run ? ["--run", "--entry", ENTRY, "--reserve", "0.05"] : [])], {
          catalogue: f.cat,
          dir,
          agentsPath,
          correctedGuard: d.correctedGuard,
          makeClient: client,
          baseFetch: stubVertex(),
          log,
        }),
      ).rejects.toMatchObject({ code: "WU034_NOTHING_TO_DO" });
      expect(d.calls).toEqual([]);
      expect(client).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      expect(readdirSync(dir)).toEqual([]);
      expect(readdirSync(f.out)).toEqual(listing);
      expect(sha(readFileSync(f.file))).toBe(before);
    }
  });
  it.each([429, 500])(
    "T15 corrected retry %s uses5/20/60 pacing and never a fifth attempt",
    async (status) => {
      const f = correctedFixture(),
        bodies: string[] = [];
      const stub = Object.assign(
        vi.fn(async (_url: string, init: any) => {
          bodies.push(init.body);
          return new Response("{}", { status });
        }),
        { bodies },
      );
      const r = await runCorrected(f, [], { stub });
      expect(r.code).toBe(1);
      expect(stub).toHaveBeenCalledTimes(4);
      expect(r.sleep.mock.calls.map((call) => call[0])).toEqual([5000, 20000, 60000]);
      expect(r.aggregate.requests_sent).toBe(4);
      expect(existsSync(f.file)).toBe(false);
    },
  );
  it("T15 a corrected guard refusal is never retried", async () => {
    const f = correctedFixture(),
      r = await runCorrected(f, [], { refuse: 1 });
    expect(r.code).toBe(1);
    expect(r.sleep).not.toHaveBeenCalled();
    expect(r.stub).not.toHaveBeenCalled();
    expect(r.aggregate.requests_sent).toBe(0);
    expect(existsSync(f.file)).toBe(false);
  });
  it("T8/T16 old sample never opens and no new CLI switch exists", async () => {
    const f = correctedFixture(),
      absent = path.join(tmp("corrected-absent-sample-"), "not-present.json"),
      listing = readdirSync(f.out);
    await expect(
      em.main([...f.argv, "--sample-summary", absent], { catalogue: f.cat }),
    ).rejects.toMatchObject({ code: "WU034_CORR_FLAGS" });
    expect(existsSync(absent)).toBe(false);
    expect(readdirSync(f.out)).toEqual(listing);
    const messages: string[] = [];
    expect(
      await em.cli([...f.argv, "--corrected-admission-bypass"], (s: string) => messages.push(s)),
    ).toBe(2);
    expect(messages.join(" ")).toContain("Unknown flag");
  });
});
