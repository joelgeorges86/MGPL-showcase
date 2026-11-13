import { test, expect } from "../fixtures";
import { request as pwRequest } from "@playwright/test";
import type { APIRequestContext, APIResponse } from "@playwright/test";

const BASE = "http://localhost:4000";

// S1-171 constants and helpers (bounded body limits).
const NORMAL_BODY_LIMIT = 2 * 1024 * 1024;
const SNAPSHOT_BODY_LIMIT = 25 * 1024 * 1024;
const NO_STORE = "private, no-store";
const JSON_HEADERS = { "Content-Type": "application/json" };
const ADMIN_CREDENTIALS = { email: "admin.ops@mgpl.io", password: "AdminPass2026!" };

// Deterministic ASCII value (exactly 2,500,000 bytes) for AppTracking."Notes", a real mapped
// column of an existing seeded tracking row.
const FIXTURE_NOTES = "A1".repeat(1_250_000);

type Snapshot = { version: number; exportedAt: string; data: Record<string, any[]> };

function expectNoStore(res: APIResponse): void {
  expect(res.headers()["cache-control"]).toBe(NO_STORE);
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
 * Sprint 4 (EPIC-TEST-STD-0001) — Disaster Recovery & "What-If" Chaos Resilience.
 *
 * Test 1: Tampered & expired session resilience — an invalid (bad signature) or
 *         properly-signed-but-expired mgpl_session cookie gets a clean 401 from
 *         /api/auth/me and the browser degrades to guest mode.
 * Test 2: State snapshot import protection — malformed JSON, unknown table keys,
 *         and mismatched foreign keys are rejected with structured 400s and the
 *         authoritative tables remain intact and uncorrupted.
 * Test 3: External API network drop degradation — aborted / 500 / 503 provider
 *         outages surface graceful fallback badges with zero uncaught JavaScript
 *         exceptions and no blank white screens.
 * Test 4: Concurrent rapid mutation stress — alternating wishlist add/delete bursts
 *         settle into a consistent final persisted state with zero SQLITE_BUSY.
 *
 * S1-171 (bounded body limits):
 * Test 5: A snapshot over 2 MiB restores through the 25 MiB snapshot parser and the
 *         exact mapped field persists (the original state is restored afterwards).
 * Test 6: Malformed raw JSON is answered by the terminal error handler as
 *         { success: false, error }, sanitized, without echoing the payload; a guest
 *         is refused on /import before any parse.
 * Test 7: Well-formed but invalid snapshots on /validate use the validator shape
 *         { valid: false, errors: [...] }.
 *
 * Non-destructive contract: every mutation in this suite cleans up after itself;
 * test_mgpl.db is left with no corrupted rows or orphaned foreign keys.
 */

test.describe("Sprint 4 (EPIC-TEST-STD-0001) — Disaster Recovery & Chaos Resilience", () => {
  test("1. Tampered and expired session cookies return 401 and degrade the browser to guest mode", async ({
    page,
    context,
  }) => {
    // Inject a structurally-valid JWT with a garbage signature into the httpOnly
    // session cookie. jwt.verify() throws on the bad signature and requireAuth
    // responds 401 — the browser must rehydrate as a guest.
    const tamperedToken =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9" +
      ".eyJ1c2VySWQiOiJhdXRoLXVzZXItYWxleC1nYW1lciIsInJvbGUiOiJ1c2VyIiwiZXhwIjo5OTk5OTk5OTk5fQ" +
      ".tampered-signature-value";

    // A cookie descriptor must supply EITHER url OR path (not both). url alone
    // anchors the cookie to localhost:4000 with path "/" by default.
    async function injectSessionCookie(token: string): Promise<void> {
      await context.addCookies([
        {
          name: "mgpl_session",
          value: token,
          url: BASE,
          httpOnly: true,
          sameSite: "Strict",
        },
      ]);
    }

    // --- Phase A: tampered (bad signature) token ---
    await injectSessionCookie(tamperedToken);

    // The API must reject the tampered token with a clean 401.
    let meRes = await page.request.get(`${BASE}/api/auth/me`);
    expect(meRes.status()).toBe(401);
    const meBody = await meRes.json();
    expect(meBody.error).toBe("Unauthorized");

    // --- Phase B: properly-signed but EXPIRED token ---
    // HS256-signed against the dev JWT secret with exp=1000000000 (long past).
    // jwt.verify() rejects on expiry with the same 401 contract as a torn token.
    const expiredToken =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9" +
      ".eyJ1c2VySWQiOiJhdXRoLXVzZXItYWxleC1nYW1lciIsInJvbGUiOiJ1c2VyIiwiZXhwIjoxMDAwMDAwMDAwfQ" +
      ".hNcHGhsn4pUHvE6hQSwgU4aaIB0vrUk0Ls4Xl9Hr1x0";
    await context.clearCookies();
    await injectSessionCookie(expiredToken);

    meRes = await page.request.get(`${BASE}/api/auth/me`);
    expect(meRes.status()).toBe(401);
    const expiredBody = await meRes.json();
    expect(expiredBody.error).toBe("Unauthorized");

    // Navigate to the shell: auth.js bootstrap calls /me, sees 401, and renders
    // the guest header (Log In button, no user pill).
    await page.goto(`${BASE}/#/home`);
    await page.waitForSelector("#page-home");

    // Guest mode: the Log In button is visible and the user pill is absent.
    await expect(page.locator("#btn-auth-open-login")).toBeVisible();
    await expect(page.locator("#auth-user-pill")).toHaveCount(0);

    // The auth module agrees the client session is guest state.
    const guestUser = await page.evaluate(() => {
      const auth = (window as any).__auth;
      return auth ? auth.getCurrentUser() : null;
    });
    expect(guestUser).toBeNull();
  });

  test("2. Malformed imports, unknown schema keys, and FK mismatches are rejected without corruption", async ({
    page,
    request,
  }) => {
    // AI-084 (#163): import and export are admin-only; sign both clients in as
    // the seeded admin (test/global-setup.ts).
    const ADMIN = { email: "admin.ops@mgpl.io", password: "AdminPass2026!" };
    expect((await page.request.post(`${BASE}/api/auth/login`, { data: ADMIN })).status()).toBe(200);
    expect((await request.post(`${BASE}/api/auth/login`, { data: ADMIN })).status()).toBe(200);

    // --- Case A: malformed JSON body (raw string) ---
    const malformed = await page.request.post(`${BASE}/api/state/import`, {
      headers: { "Content-Type": "application/json" },
      data: "{ this is not valid json",
    });
    expect(malformed.status()).toBe(400);
    const malformedBody = await malformed.json();
    expect(typeof malformedBody.error).toBe("string");

    // --- Case B: unknown/fabricated table schema key ---
    const unknownKeyPayload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      data: {
        fleet: [],
        deals: [],
        alerts: [],
        mods: [],
        hltb: [],
        tracking: [],
        tags: [],
        notes: [],
        evilTable: [{ id: 1 }],
      },
    };
    const unknownKey = await page.request.post(`${BASE}/api/state/import`, {
      data: unknownKeyPayload,
    });
    expect(unknownKey.status()).toBe(400);
    const unknownKeyBody = await unknownKey.json();
    expect(unknownKeyBody.success).toBe(false);
    expect(unknownKeyBody.error).toContain("unknown table keys");
    expect(unknownKeyBody.error).toContain("evilTable");

    // --- Case C: mismatched foreign key (userId not in AuthUsers) ---
    const fkMismatchPayload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      data: {
        fleet: [],
        deals: [],
        alerts: [],
        mods: [],
        hltb: [],
        tracking: [],
        tags: [],
        notes: [],
        wishlist: [
          {
            userId: "ghost-user-nope",
            gameId: "resilience-fk-game",
            title: "FK Mismatch Game",
            targetPrice: 9.99,
          },
        ],
      },
    };
    const fkMismatch = await page.request.post(`${BASE}/api/state/import`, {
      data: fkMismatchPayload,
    });
    expect(fkMismatch.status()).toBe(400);
    const fkMismatchBody = await fkMismatch.json();
    expect(fkMismatchBody.success).toBe(false);
    expect(fkMismatchBody.error).toContain("Foreign key mismatch");
    expect(fkMismatchBody.error).toContain("ghost-user-nope");

    // --- Integrity verification: authoritative tables remain intact ---
    const exportRes = await request.get(`${BASE}/api/state/export`);
    expect(exportRes.ok()).toBeTruthy();
    const snapshot = await exportRes.json();
    const data = snapshot.data;
    expect(Array.isArray(data.fleet)).toBe(true);
    expect(Array.isArray(data.wishlist)).toBe(true);
    // The seeded deterministic fleet device must still exist (rejections were
    // non-destructive; no rows were mutated or dropped).
    const seededDevice = (data.fleet || []).find((d: any) => d.deviceId === "rig-ultra-4080");
    expect(seededDevice).toBeTruthy();
    expect(seededDevice.gpuModel).toContain("RTX 4080");

    // AuthUsers must be intact — the seeded credential pair still authenticates.
    const login = await request.post(`${BASE}/api/auth/login`, {
      data: { email: "alex.gamer@mgpl.io", password: "GamerPass2026!" },
    });
    expect(login.status()).toBe(200);

    // The FK-mismatch game row must NOT have been persisted.
    const wishlistRes = await request.get(`${BASE}/api/wishlist`);
    const wishlistData = await wishlistRes.json();
    const leaked = (wishlistData.wishlist || []).some(
      (i: any) => i.gameId === "resilience-fk-game",
    );
    expect(leaked).toBe(false);
  });

  test("3. Provider network drops degrade to fallback badges without uncaught exceptions", async ({
    page,
  }) => {
    const pageErrors: Error[] = [];
    page.on("pageerror", (err) => pageErrors.push(err));

    // --- Phase A: hard network drop (aborted upstream request) ---
    await page.route("**/api/deals/**", (route) => route.abort());

    await page.goto(`${BASE}/#/deals`);
    await page.waitForSelector("#page-deals");

    // apiFetch throws through the network failure (no offline cache in a fresh
    // context) and fetchDeals renders its graceful fallback badge.
    const container = page.locator("#deals-panel-sales");
    await expect(container).toContainText("Unable to load deals right now.");
    await expect(page.locator("#page-deals")).toBeVisible();

    // --- Phase B: 503 upstream outage ---
    await page.unroute("**/api/deals/**");
    await page.route("**/api/deals/**", (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Upstream provider outage" }),
      }),
    );

    // Re-navigate so fetchDeals runs against the 503 response.
    await page.goto(`${BASE}/#/home`);
    await page.waitForSelector("#page-home");
    await page.goto(`${BASE}/#/deals`);
    await page.waitForSelector("#page-deals");

    // A 503 degrades gracefully through one of the client's fallback branches:
    // either the explicit error badge (catch path) or the empty-state copy
    // (parsed body without a deals array). Both are graceful fallback badges —
    // the acceptance contract is "no uncaught exception, no blank white screen".
    let fallbackCopy = await container.textContent();
    let graceful =
      /Unable to load deals right now\./.test(fallbackCopy || "") ||
      /No active deals found for this filter\./.test(fallbackCopy || "");
    expect(graceful).toBe(true);
    await expect(page.locator("#page-deals")).toBeVisible();

    // --- Phase C: 500 upstream outage (explicit acceptance-criteria code) ---
    await page.unroute("**/api/deals/**");
    await page.route("**/api/deals/**", (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Upstream provider failure" }),
      }),
    );

    // Re-navigate so fetchDeals runs against the 500 response.
    await page.goto(`${BASE}/#/home`);
    await page.waitForSelector("#page-home");
    await page.goto(`${BASE}/#/deals`);
    await page.waitForSelector("#page-deals");

    fallbackCopy = await container.textContent();
    graceful =
      /Unable to load deals right now\./.test(fallbackCopy || "") ||
      /No active deals found for this filter\./.test(fallbackCopy || "");
    expect(graceful).toBe(true);
    await expect(page.locator("#page-deals")).toBeVisible();

    // No simulated outage (abort, 503, or 500) produced an uncaught JavaScript
    // exception or a blank white screen.
    expect(pageErrors.length).toBe(0);
  });

  test("4. Rapid alternating wishlist mutations settle consistently with zero SQLITE_BUSY", async ({
    page,
    request,
  }) => {
    // Authenticate as the seeded tenant so the wishlist endpoints are accessible.
    const login = await request.post(`${BASE}/api/auth/login`, {
      data: { email: "alex.gamer@mgpl.io", password: "GamerPass2026!" },
    });
    expect(login.status()).toBe(200);

    const gameId = "resilience-concurrency-game";

    // Fire 30 rapid alternating add/delete toggles in parallel against the same
    // user + game row. Single-worker WAL + busy_timeout must absorb the burst
    // with zero SQLITE_BUSY / 500 errors.
    const ops: Promise<any>[] = [];
    for (let i = 0; i < 30; i++) {
      if (i % 2 === 0) {
        ops.push(
          request.post(`${BASE}/api/wishlist`, {
            data: { gameId, title: "Concurrency Game", targetPrice: 19.99 },
          }),
        );
      } else {
        ops.push(request.delete(`${BASE}/api/wishlist/${gameId}`));
      }
    }

    const results = await Promise.all(ops);
    expect(results.length).toBe(30);

    let busyErrors = 0;
    for (const res of results) {
      // Expected statuses: 200 for the upsert, 404 when the delete races an
      // already-deleted row. Anything else (especially 500/SQLITE_BUSY) fails.
      expect([200, 404]).toContain(res.status());
      const body = await res.json().catch(() => ({}));
      const text = JSON.stringify(body);
      if (/SQLITE_BUSY|SQLITE_BUSY|database is locked/i.test(text)) {
        busyErrors++;
      }
    }
    expect(busyErrors).toBe(0);

    // Force a deterministic final add so the persisted state is exactly one row.
    const finalAdd = await request.post(`${BASE}/api/wishlist`, {
      data: { gameId, title: "Concurrency Game", targetPrice: 19.99 },
    });
    expect(finalAdd.status()).toBe(200);

    const listRes = await request.get(`${BASE}/api/wishlist`);
    expect(listRes.status()).toBe(200);
    const listData = await listRes.json();
    const matches = (listData.wishlist || []).filter((i: any) => i.gameId === gameId);
    // Exactly one persisted row — no duplicates from the race.
    expect(matches.length).toBe(1);
    expect(matches[0].userId).toBe("auth-user-alex-gamer");

    // Cleanup: remove the stress-test row so test_mgpl.db is left non-corrupted.
    const cleanup = await request.delete(`${BASE}/api/wishlist/${gameId}`);
    expect([200, 404]).toContain(cleanup.status());

    const afterRes = await request.get(`${BASE}/api/wishlist`);
    const afterData = await afterRes.json();
    expect((afterData.wishlist || []).filter((i: any) => i.gameId === gameId).length).toBe(0);
  });

  test("5. A snapshot over 2 MiB restores through the 25 MiB snapshot parser and the exact mapped field persists", async ({
    page,
  }) => {
    test.setTimeout(120_000);

    expect(
      (await page.request.post(`${BASE}/api/auth/login`, { data: ADMIN_CREDENTIALS })).status(),
    ).toBe(200);

    // Start from the actual valid seeded export; replace only one existing tracking row's Notes.
    const original = await exportSnapshot(page.request);
    const originalCounts = rowCounts(original);
    const gameId = pickFixtureGameId(original);
    expect(noteOf(original, gameId) === FIXTURE_NOTES).toBe(false);
    const { body, bytes } = buildLargeSnapshotBody(original, gameId, FIXTURE_NOTES);

    // Measured, not assumed: over the 2 MiB ordinary limit, under the 25 MiB snapshot limit.
    expect(bytes).toBeGreaterThan(NORMAL_BODY_LIMIT);
    expect(bytes).toBeLessThan(SNAPSHOT_BODY_LIMIT);
    expect(bytes).toBeGreaterThan(FIXTURE_NOTES.length);

    try {
      const res = await page.request.post(`${BASE}/api/state/import`, {
        headers: JSON_HEADERS,
        data: body,
      });
      // 200 for a >2 MiB body proves the 25 MiB snapshot parser (not the 2 MiB one) ran.
      expect(res.status()).toBe(200);
      expectNoStore(res);
      const json = await res.json();
      expect(json.success).toBe(true);

      const after = await exportSnapshot(page.request);
      const persisted = noteOf(after, gameId);
      expect(typeof persisted).toBe("string");
      expect((persisted as string).length).toBe(FIXTURE_NOTES.length);
      expect(persisted === FIXTURE_NOTES).toBe(true);
      // Upsert-only restore: no table gained or lost a row.
      expect(rowCounts(after)).toEqual(originalCounts);
    } finally {
      // Restore the original seeded state and prove the chosen row is back to its original value.
      const restore = await page.request.post(`${BASE}/api/state/import`, {
        headers: JSON_HEADERS,
        data: JSON.stringify(original),
      });
      expect(restore.status()).toBe(200);
      const restored = await exportSnapshot(page.request);
      expect((noteOf(restored, gameId) ?? null) === (noteOf(original, gameId) ?? null)).toBe(true);
    }
  });

  test("6. Malformed raw JSON returns the terminal sanitized shape without echoing the payload", async ({
    page,
  }) => {
    expect(
      (await page.request.post(`${BASE}/api/auth/login`, { data: ADMIN_CREDENTIALS })).status(),
    ).toBe(200);

    // The canary sits far past the point where the parser stops, so a sanitized hint can
    // legitimately mention the first bad token but must never echo the later payload text.
    const canary = "RAW_PAYLOAD_CANARY_171";
    const malformedRaw = `{ not valid json ${"x".repeat(96)} ${canary}`;

    const guest = await pwRequest.newContext();
    try {
      // /validate is public: the parser itself rejects the syntax error (400), and the
      // terminal handler answers with { success: false, error } — not the validator shape.
      const validate = await guest.post(`${BASE}/api/state/validate`, {
        headers: JSON_HEADERS,
        data: malformedRaw,
      });
      expect(validate.status()).toBe(400);
      expectNoStore(validate);
      const validateBody = await validate.json();
      expect(validateBody.success).toBe(false);
      expect(typeof validateBody.error).toBe("string");
      expect(validateBody).not.toHaveProperty("valid");
      expect(validateBody).not.toHaveProperty("errors");
      expect(JSON.stringify(validateBody)).not.toContain(canary);

      // A guest posting the same malformed bytes to /import is refused 401 by requireAdmin
      // before the snapshot parser is ever entered, so the syntax error is never reached.
      const guestImport = await guest.post(`${BASE}/api/state/import`, {
        headers: JSON_HEADERS,
        data: malformedRaw,
      });
      expect(guestImport.status()).toBe(401);
      expectNoStore(guestImport);
    } finally {
      await guest.dispose();
    }

    // An admin reaches the snapshot parser, which rejects the syntax error with the same
    // terminal shape.
    const adminImport = await page.request.post(`${BASE}/api/state/import`, {
      headers: JSON_HEADERS,
      data: malformedRaw,
    });
    expect(adminImport.status()).toBe(400);
    expectNoStore(adminImport);
    const adminImportBody = await adminImport.json();
    expect(adminImportBody.success).toBe(false);
    expect(typeof adminImportBody.error).toBe("string");
    expect(JSON.stringify(adminImportBody)).not.toContain(canary);
  });

  test("7. Well-formed but invalid snapshots on /validate return the validator shape", async () => {
    const guest = await pwRequest.newContext();
    try {
      // Wrong version.
      const wrongVersion = await guest.post(`${BASE}/api/state/validate`, {
        headers: JSON_HEADERS,
        data: JSON.stringify({ version: 99, data: {} }),
      });
      expect(wrongVersion.status()).toBe(400);
      expectNoStore(wrongVersion);
      const wrongVersionBody = await wrongVersion.json();
      expect(wrongVersionBody.valid).toBe(false);
      expect(Array.isArray(wrongVersionBody.errors)).toBe(true);
      expect(wrongVersionBody.errors.join(" ")).toContain("Unsupported snapshot version");
      expect(wrongVersionBody).not.toHaveProperty("success");

      // Missing required array keys.
      const missingKeys = await guest.post(`${BASE}/api/state/validate`, {
        headers: JSON_HEADERS,
        data: JSON.stringify({ version: 1, data: { fleet: [] } }),
      });
      expect(missingKeys.status()).toBe(400);
      expectNoStore(missingKeys);
      const missingKeysBody = await missingKeys.json();
      expect(missingKeysBody.valid).toBe(false);
      expect(Array.isArray(missingKeysBody.errors)).toBe(true);
      expect(missingKeysBody.errors.join(" ")).toContain("missing required array keys");
      expect(missingKeysBody).not.toHaveProperty("success");

      // Well-formed JSON that is not an object.
      const notObject = await guest.post(`${BASE}/api/state/validate`, {
        headers: JSON_HEADERS,
        data: JSON.stringify([1, 2, 3]),
      });
      expect(notObject.status()).toBe(400);
      expectNoStore(notObject);
      const notObjectBody = await notObject.json();
      expect(notObjectBody.valid).toBe(false);
      expect(Array.isArray(notObjectBody.errors)).toBe(true);
      expect(notObjectBody.errors.join(" ")).toContain("JSON object");
      expect(notObjectBody).not.toHaveProperty("success");
    } finally {
      await guest.dispose();
    }
  });
});
