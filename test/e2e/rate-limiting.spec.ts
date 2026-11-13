import { test, expect, request as pwRequest } from "@playwright/test";
import type { APIRequestContext, APIResponse } from "@playwright/test";
import { gzipSync } from "node:zlib";
import { INTEGRATION_KEYS, INTEGRATION_EVENTS } from "../../src/services/integrationMonitor";

/**
 * Dedicated API rate-limiting regression suite (Gap-4).
 *
 * The global API limiter (300/15 min) is deliberately raised to 100000 in test
 * mode so the E2E suite never trips it. This spec instead targets the fixed,
 * low-window per-endpoint limiters that are the real DoS surface in production:
 *
 *   GET /api/dpm/health            -> 5 req / 1s   (src/routes/dpm.ts)
 *   GET /api/dpm/metrics           -> 10 req / 5s  (src/routes/dpm.ts)
 *   GET /api/observability/health  -> 5 req / 1s   (src/routes/observability.ts)
 *
 * Each test verifies the full contract:
 *   - a 429 is returned once the window quota is consumed,
 *   - the 429 body is sanitized JSON (status/message only — no stack/paths),
 *   - a `retry-after` header is present on the limited response,
 *   - normal traffic recovers automatically after the window elapses.
 *
 * These windows are short (1s / 5s) and the spec runs serially (single worker),
 * so the transient 429 state can never bleed into later specs.
 *
 * S1-171 (bounded body limits), tests 4-8:
 *   4. An ordinary route rejects a body over 2 MiB with 413 before its handler runs.
 *   5. Case, trailing-slash and query variants of POST /api/state/import and /validate
 *      keep the 25 MiB snapshot parser and the admin / public policy. Import variants use
 *      the whole export; public validation uses a separate valid synthetic candidate that
 *      is never imported.
 *   6. Unsupported methods and unknown /api/state/* paths reach the Express 404 (no
 *      invented 405); an oversized body on an unknown path fails at the ordinary parser
 *      with 413 before the 404.
 *   7. Unrelated probes are unaffected, and POST /api/observability/record parses its
 *      JSON only after its dedicated limiter.
 *   8. "Cache-Control: private, no-store" accompanies every early 400/401/403/413/415/429.
 * Tests that mutate the database restore the original seeded state in a finally block.
 * The 2 MiB limit is a chosen finite request contract, not a proved largest legitimate body.
 */

const BASE = "http://localhost:4000";

const ALEX = { email: "alex.gamer@mgpl.io", password: "GamerPass2026!" };
// AI-084 (#163): export and import are admin-only (test/global-setup.ts seeds this account).
const ADMIN = { email: "admin.ops@mgpl.io", password: "AdminPass2026!" };

const NORMAL_BODY_LIMIT = 2 * 1024 * 1024;
const SNAPSHOT_BODY_LIMIT = 25 * 1024 * 1024;
const NO_STORE = "private, no-store";
const JSON_HEADERS = { "Content-Type": "application/json" };

// Deterministic ASCII value (exactly 2,500,000 bytes) for AppTracking."Notes", a real mapped
// column of an existing seeded tracking row.
const FIXTURE_NOTES = "A1".repeat(1_250_000);

// The non-optional snapshot keys the validator requires as arrays.
const REQUIRED_SNAPSHOT_KEYS = [
  "fleet",
  "deals",
  "alerts",
  "mods",
  "hltb",
  "tracking",
  "tags",
  "notes",
];

type Snapshot = { version: number; exportedAt: string; data: Record<string, any[]> };

/** Send `count` rapid sequential GETs and return the responses. */
async function burst(
  request: import("@playwright/test").APIRequestContext,
  url: string,
  count: number,
) {
  return Promise.all(Array.from({ length: count }, () => request.get(url)));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function expectNoStore(res: APIResponse): void {
  expect(res.headers()["cache-control"]).toBe(NO_STORE);
}

async function loginContext(account: {
  email: string;
  password: string;
}): Promise<APIRequestContext> {
  const ctx = await pwRequest.newContext();
  const res = await ctx.post(`${BASE}/api/auth/login`, { data: account });
  if (res.status() !== 200) {
    await ctx.dispose();
  }
  expect(res.status()).toBe(200);
  return ctx;
}

async function exportSnapshot(api: APIRequestContext): Promise<Snapshot> {
  const res = await api.get(`${BASE}/api/state/export`);
  expect(res.status()).toBe(200);
  return (await res.json()) as Snapshot;
}

function rowCounts(snapshot: Snapshot): Record<string, number> {
  return Object.fromEntries(
    Object.entries(snapshot.data).map(([key, rows]) => [key, (rows as any[]).length]),
  );
}

/** An existing seeded tracking row whose GameID also exists in the exported games table. */
function pickFixtureGameId(snapshot: Snapshot): string {
  const games = Array.isArray(snapshot.data.games) ? snapshot.data.games : [];
  const gameIds = new Set(games.map((g: any) => g.GameID));
  const tracking = Array.isArray(snapshot.data.tracking) ? snapshot.data.tracking : [];
  const row = tracking.find((r: any) => typeof r.GameID === "string" && gameIds.has(r.GameID));
  expect(
    row,
    "the seeded export must contain a tracking row whose GameID also exists in games",
  ).toBeTruthy();
  expect(Object.prototype.hasOwnProperty.call(row, "Notes")).toBe(true);
  return row.GameID as string;
}

function noteOf(snapshot: Snapshot, gameId: string): unknown {
  const row = (snapshot.data.tracking || []).find((r: any) => r.GameID === gameId);
  return row ? row.Notes : undefined;
}

function buildLargeSnapshotBody(
  base: Snapshot,
  gameId: string,
  notes: string,
): { body: string; bytes: number } {
  const copy: Snapshot = JSON.parse(JSON.stringify(base));
  const row = copy.data.tracking.find((r: any) => r.GameID === gameId);
  expect(row).toBeTruthy();
  row.Notes = notes;
  const body = JSON.stringify(copy);
  return { body, bytes: Buffer.byteLength(body, "utf8") };
}

/**
 * Validation-only candidate (never sent to import). A whole export is not necessarily a
 * structurally valid validator input (legacy component-price rows lack the deviceId conflict
 * key), so public-validation cases use this separate synthetic candidate: every actual
 * registered key (taken from the export's own data object) as an array, empty except for one
 * tracking row that carries a real existing GameID and the large Notes value.
 */
function buildValidationCandidate(
  actual: Snapshot,
  gameId: string,
  notes: string,
): { body: string; bytes: number; keys: string[] } {
  const keys = Object.keys(actual.data);
  for (const required of REQUIRED_SNAPSHOT_KEYS) {
    expect(keys).toContain(required);
  }
  const data: Record<string, any[]> = {};
  for (const key of keys) {
    data[key] = [];
  }
  const realRow = (actual.data.tracking || []).find((r: any) => r.GameID === gameId);
  expect(realRow).toBeTruthy();
  data.tracking = [{ ...realRow, GameID: gameId, Notes: notes }];
  const candidate = { version: 1, exportedAt: new Date().toISOString(), data };
  const body = JSON.stringify(candidate);
  return { body, bytes: Buffer.byteLength(body, "utf8"), keys };
}

function assertLargeSnapshotBytes(bytes: number): void {
  expect(bytes).toBeGreaterThan(NORMAL_BODY_LIMIT);
  expect(bytes).toBeLessThan(SNAPSHOT_BODY_LIMIT);
  expect(bytes).toBeGreaterThan(FIXTURE_NOTES.length);
}

/** A JSON object whose serialized UTF-8 size is over the 2 MiB ordinary limit. */
function oversizedOrdinaryJson(): { body: string; bytes: number } {
  const body = JSON.stringify({ padding: "A".repeat(NORMAL_BODY_LIMIT + 1024) });
  return { body, bytes: Buffer.byteLength(body, "utf8") };
}

test.describe("API Rate Limiting (per-endpoint limiters)", () => {
  test("1. DPM health limiter (5/sec) returns sanitized 429 + Retry-After, then recovers", async ({
    request,
  }) => {
    const responses = await burst(request, `${BASE}/api/dpm/health`, 8);
    const limited = responses.filter((r) => r.status() === 429);
    const passed = responses.filter((r) => r.status() === 200);

    // Window quota is 5; a burst of 8 must trip the limiter.
    expect(limited.length).toBeGreaterThan(0);
    expect(passed.length).toBeLessThanOrEqual(5);

    const firstLimited = limited[0];
    expect(firstLimited.headers()["retry-after"]).toBeDefined();
    const body = await firstLimited.json();
    expect(body).toHaveProperty("status", "error");
    expect(typeof body.message).toBe("string");
    // Sanitized contract: exactly status + message, nothing else.
    expect(Object.keys(body).sort()).toEqual(["message", "status"]);

    // Window recovery: after ~1.1s the counter resets.
    await sleep(1200);
    const recovered = await request.get(`${BASE}/api/dpm/health`);
    expect(recovered.status()).toBe(200);
  });

  test("2. DPM metrics limiter (10/5s) returns 429 + Retry-After, then recovers", async ({
    request,
  }) => {
    const responses = await burst(request, `${BASE}/api/dpm/metrics`, 14);
    const limited = responses.filter((r) => r.status() === 429);
    const passed = responses.filter((r) => r.status() === 200);

    expect(limited.length).toBeGreaterThan(0);
    expect(passed.length).toBeLessThanOrEqual(10);
    expect(limited[0].headers()["retry-after"]).toBeDefined();

    // 5s window recovery.
    await sleep(5200);
    const recovered = await request.get(`${BASE}/api/dpm/metrics`);
    expect(recovered.status()).toBe(200);
  });

  test("3. Observability health limiter (5/sec) returns sanitized 429, then recovers", async ({
    request,
  }) => {
    const responses = await burst(request, `${BASE}/api/observability/health`, 8);
    const limited = responses.filter((r) => r.status() === 429);
    const passed = responses.filter((r) => r.status() === 200);

    expect(limited.length).toBeGreaterThan(0);
    expect(passed.length).toBeLessThanOrEqual(5);
    expect(limited[0].headers()["retry-after"]).toBeDefined();

    const body = await limited[0].json();
    expect(body).toHaveProperty("status", "error");
    expect(Object.keys(body).sort()).toEqual(["message", "status"]);

    await sleep(1200);
    const recovered = await request.get(`${BASE}/api/observability/health`);
    expect(recovered.status()).toBe(200);
  });

  test("4. An ordinary route rejects a body over 2 MiB with 413 before its handler runs", async () => {
    test.setTimeout(60_000);

    const admin = await loginContext(ADMIN);
    try {
      const before = await exportSnapshot(admin);
      const beforeCounts = rowCounts(before);

      const { body, bytes } = oversizedOrdinaryJson();
      expect(bytes).toBeGreaterThan(NORMAL_BODY_LIMIT);

      const res = await admin.post(`${BASE}/api/library/import`, {
        headers: JSON_HEADERS,
        data: body,
      });
      expect(res.status()).toBe(413);
      expectNoStore(res);
      const json = await res.json();
      expect(json.success).toBe(false);
      expect(typeof json.error).toBe("string");
      // Sanitized: the oversized payload is never echoed back.
      expect(JSON.stringify(json).length).toBeLessThan(2048);

      // The handler never ran, so no rows were inserted anywhere.
      const after = await exportSnapshot(admin);
      expect(rowCounts(after)).toEqual(beforeCounts);
    } finally {
      await admin.dispose();
    }
  });

  test("5. Case, trailing-slash and query variants of state import and validate keep the large-parser policy", async () => {
    test.setTimeout(240_000);

    const importVariants = [
      "/API/STATE/IMPORT",
      "/api/state/Import/",
      "/api/state/import?x=1",
      "/api/state/import/?x=1",
    ];
    const validateVariants = [
      "/API/STATE/VALIDATE",
      "/api/state/Validate/",
      "/api/state/validate?x=1",
    ];

    const admin = await loginContext(ADMIN);
    const guest = await pwRequest.newContext();
    let original: Snapshot | undefined;
    let gameId = "";
    try {
      original = await exportSnapshot(admin);
      const originalCounts = rowCounts(original);
      gameId = pickFixtureGameId(original);

      // Admin import: each variant carries a distinct >2 MiB Notes value, so a 200 plus the
      // exact re-exported value proves that very request ran requireAdmin and the 25 MiB parser.
      for (let i = 0; i < importVariants.length; i++) {
        const variant = importVariants[i];
        const notes = `variant-${i}|${FIXTURE_NOTES}`;
        const { body, bytes } = buildLargeSnapshotBody(original, gameId, notes);
        expect(bytes).toBeGreaterThan(NORMAL_BODY_LIMIT);
        expect(bytes).toBeLessThan(SNAPSHOT_BODY_LIMIT);

        const res = await admin.post(`${BASE}${variant}`, { headers: JSON_HEADERS, data: body });
        expect(res.status(), variant).toBe(200);
        expectNoStore(res);
        expect((await res.json()).success).toBe(true);

        const after = await exportSnapshot(admin);
        expect(noteOf(after, gameId) === notes, `${variant} persisted the exact Notes`).toBe(true);
        expect(rowCounts(after)).toEqual(originalCounts);
      }

      // The same variants without a session keep the admin-only policy (refused 401).
      const largeForGuest = buildLargeSnapshotBody(original, gameId, FIXTURE_NOTES);
      assertLargeSnapshotBytes(largeForGuest.bytes);
      for (const variant of importVariants) {
        const res = await guest.post(`${BASE}${variant}`, {
          headers: JSON_HEADERS,
          data: largeForGuest.body,
        });
        expect(res.status(), `guest ${variant}`).toBe(401);
        expectNoStore(res);
      }

      // Database state AFTER the legitimate imports above: the non-mutation comparison for
      // public validation uses this current state, not the state at the start of the test.
      const afterImports = await exportSnapshot(admin);
      const afterImportsCounts = rowCounts(afterImports);
      const afterImportsNotes = noteOf(afterImports, gameId) ?? null;

      // Public validate variants accept a separate valid synthetic candidate (never imported)
      // without authentication.
      const candidate = buildValidationCandidate(original, gameId, FIXTURE_NOTES);
      assertLargeSnapshotBytes(candidate.bytes);
      const expectedSummary = Object.fromEntries(
        candidate.keys.map((k) => [k, k === "tracking" ? 1 : 0]),
      );
      for (const variant of validateVariants) {
        const res = await guest.post(`${BASE}${variant}`, {
          headers: JSON_HEADERS,
          data: candidate.body,
        });
        expect(res.status(), variant).toBe(200);
        expectNoStore(res);
        const json = await res.json();
        expect(json.valid).toBe(true);
        // The summary describes the candidate only, not the database.
        expect(json.summary).toEqual(expectedSummary);
      }

      // Validation wrote nothing: current counts and the chosen Notes are unchanged.
      const afterValidation = await exportSnapshot(admin);
      expect(rowCounts(afterValidation)).toEqual(afterImportsCounts);
      expect((noteOf(afterValidation, gameId) ?? null) === afterImportsNotes).toBe(true);
    } finally {
      try {
        if (original) {
          const restore = await admin.post(`${BASE}/api/state/import`, {
            headers: JSON_HEADERS,
            data: JSON.stringify(original),
          });
          expect(restore.status()).toBe(200);
          const restored = await exportSnapshot(admin);
          expect((noteOf(restored, gameId) ?? null) === (noteOf(original, gameId) ?? null)).toBe(
            true,
          );
        }
      } finally {
        await guest.dispose();
        await admin.dispose();
      }
    }
  });

  test("6. Unsupported methods and unknown state paths reach the Express 404; oversized unknown paths fail at the ordinary parser", async () => {
    test.setTimeout(60_000);

    const admin = await loginContext(ADMIN);
    try {
      const small = JSON.stringify({ ok: true });

      // Unsupported methods on real state paths: actual Express 404, never an invented 405.
      const unsupported: Array<{ label: string; res: APIResponse }> = [
        { label: "GET /import", res: await admin.get(`${BASE}/api/state/import`) },
        { label: "GET /validate", res: await admin.get(`${BASE}/api/state/validate`) },
        {
          label: "PUT /import",
          res: await admin.put(`${BASE}/api/state/import`, { headers: JSON_HEADERS, data: small }),
        },
        {
          label: "PUT /validate",
          res: await admin.put(`${BASE}/api/state/validate`, {
            headers: JSON_HEADERS,
            data: small,
          }),
        },
        {
          label: "POST unknown state path",
          res: await admin.post(`${BASE}/api/state/does-not-exist`, {
            headers: JSON_HEADERS,
            data: small,
          }),
        },
      ];
      for (const c of unsupported) {
        expect(c.res.status(), c.label).toBe(404);
        expect(c.res.status(), c.label).not.toBe(405);
        expect(c.res.headers()["allow"], c.label).toBeUndefined();
        expectNoStore(c.res);
      }

      // An oversized supported JSON body on an unknown state path fails at the ordinary
      // (2 MiB) parser with 413 before the 404 is reached.
      const { body, bytes } = oversizedOrdinaryJson();
      expect(bytes).toBeGreaterThan(NORMAL_BODY_LIMIT);
      const oversized = await admin.post(`${BASE}/api/state/does-not-exist`, {
        headers: JSON_HEADERS,
        data: body,
      });
      expect(oversized.status()).toBe(413);
      expectNoStore(oversized);
    } finally {
      await admin.dispose();
    }
  });

  test("7. Unrelated probes are unaffected and observability record parses its body after its limiter", async ({
    request,
  }) => {
    // Probes without a request body stay reachable and unchanged.
    const probes = [
      "/healthz",
      "/livez",
      "/api/dpm/health",
      "/api/dpm/metrics",
      "/api/observability/health",
      "/api/observability/metrics",
    ];
    for (const probe of probes) {
      const res = await request.get(`${BASE}${probe}`);
      expect(res.status(), probe).toBe(200);
      if (probe.startsWith("/api/")) {
        expectNoStore(res);
      }
    }

    // Tiny valid record body -> 200 (valid names come from the registry the router validates against).
    const valid = await request.post(`${BASE}/api/observability/record`, {
      headers: JSON_HEADERS,
      data: JSON.stringify({ integration: INTEGRATION_KEYS[0], event: INTEGRATION_EVENTS[0] }),
    });
    expect(valid.status()).toBe(200);
    expectNoStore(valid);
    expect((await valid.json()).success).toBe(true);

    // POST without a body: req.body is {} -> the handler answers 400 "Unknown integration."
    const noBodyPost = await request.post(`${BASE}/api/observability/record`);
    expect(noBodyPost.status()).toBe(400);
    expectNoStore(noBodyPost);
    const noBodyPostJson = await noBodyPost.json();
    expect(typeof noBodyPostJson.error).toBe("string");
    expect(noBodyPostJson.error).toContain("Unknown integration");

    // Malformed JSON: the parser runs after the dedicated limiter and answers 400.
    const canary = "RECORD_PAYLOAD_CANARY_171";
    const malformed = await request.post(`${BASE}/api/observability/record`, {
      headers: JSON_HEADERS,
      data: `{ not valid json ${"x".repeat(96)} ${canary}`,
    });
    expect(malformed.status()).toBe(400);
    expectNoStore(malformed);
    const malformedJson = await malformed.json();
    expect(malformedJson.success).toBe(false);
    expect(typeof malformedJson.error).toBe("string");
    expect(JSON.stringify(malformedJson)).not.toContain(canary);

    // Disclosed boundary: a record body over 2 MiB (valid fields plus an ignored field) is 413.
    const padded = JSON.stringify({
      integration: INTEGRATION_KEYS[0],
      event: INTEGRATION_EVENTS[0],
      ignored: "A".repeat(NORMAL_BODY_LIMIT + 1024),
    });
    expect(Buffer.byteLength(padded, "utf8")).toBeGreaterThan(NORMAL_BODY_LIMIT);
    const oversized = await request.post(`${BASE}/api/observability/record`, {
      headers: JSON_HEADERS,
      data: padded,
    });
    expect(oversized.status()).toBe(413);
    expectNoStore(oversized);
  });

  test("8. Cache-Control private, no-store accompanies every early 400/401/403/413/415/429 reply", async ({
    request,
  }) => {
    test.setTimeout(60_000);

    const alex = await loginContext(ALEX);
    const admin = await loginContext(ADMIN);
    try {
      const smallSnapshot = JSON.stringify({ version: 1, data: {} });

      // 401: no session.
      const unauthorized = await request.post(`${BASE}/api/state/import`, {
        headers: JSON_HEADERS,
        data: smallSnapshot,
      });
      expect(unauthorized.status()).toBe(401);
      expectNoStore(unauthorized);

      // 403: signed in without the admin role.
      const forbidden = await alex.post(`${BASE}/api/state/import`, {
        headers: JSON_HEADERS,
        data: smallSnapshot,
      });
      expect(forbidden.status()).toBe(403);
      expectNoStore(forbidden);

      // 400: raw syntax failure answered by the terminal handler (public validate route).
      const badSyntax = await request.post(`${BASE}/api/state/validate`, {
        headers: JSON_HEADERS,
        data: "{ this is not valid json",
      });
      expect(badSyntax.status()).toBe(400);
      expectNoStore(badSyntax);

      // 413: ordinary parser limit (unknown path, no authentication needed to reach the parser).
      const { body: oversizedBody, bytes } = oversizedOrdinaryJson();
      expect(bytes).toBeGreaterThan(NORMAL_BODY_LIMIT);
      const tooLarge = await request.post(`${BASE}/api/state/does-not-exist`, {
        headers: JSON_HEADERS,
        data: oversizedBody,
      });
      expect(tooLarge.status()).toBe(413);
      expectNoStore(tooLarge);

      // 415: unsupported Content-Encoding values are refused by the real parsers.
      const brotli = await request.post(`${BASE}/api/state/validate`, {
        headers: { ...JSON_HEADERS, "Content-Encoding": "br" },
        data: "{}",
      });
      expect(brotli.status()).toBe(415);
      expectNoStore(brotli);

      const unknownEncoding = await request.post(`${BASE}/api/state/validate`, {
        headers: { ...JSON_HEADERS, "Content-Encoding": "x-unsupported" },
        data: "{}",
      });
      expect(unknownEncoding.status()).toBe(415);
      expectNoStore(unknownEncoding);

      // An admin reaches the snapshot parser, which refuses the same encoding.
      const adminBrotli = await admin.post(`${BASE}/api/state/import`, {
        headers: { ...JSON_HEADERS, "Content-Encoding": "br" },
        data: "{}",
      });
      expect(adminBrotli.status()).toBe(415);
      expectNoStore(adminBrotli);

      // gzip is decoded normally by the same parser (a minimal valid snapshot validates).
      const minimalSnapshot = JSON.stringify({
        version: 1,
        data: {
          fleet: [],
          deals: [],
          alerts: [],
          mods: [],
          hltb: [],
          tracking: [],
          tags: [],
          notes: [],
        },
      });
      const gzipped = await request.post(`${BASE}/api/state/validate`, {
        headers: { ...JSON_HEADERS, "Content-Encoding": "gzip" },
        data: gzipSync(Buffer.from(minimalSnapshot, "utf8")),
      });
      expect(gzipped.status()).toBe(200);
      expectNoStore(gzipped);
      expect((await gzipped.json()).valid).toBe(true);

      // 429: a dedicated limiter reply also carries the header. Run last: it spends the
      // 1s DPM health window, which is allowed to recover before the test ends.
      const responses = await burst(request, `${BASE}/api/dpm/health`, 8);
      const limited = responses.filter((r) => r.status() === 429);
      expect(limited.length).toBeGreaterThan(0);
      for (const res of limited) {
        expectNoStore(res);
      }
      await sleep(1200);
    } finally {
      await alex.dispose();
      await admin.dispose();
    }
  });
});
