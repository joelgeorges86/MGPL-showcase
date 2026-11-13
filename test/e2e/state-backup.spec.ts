import { test, expect, request as pwRequest } from "@playwright/test";
import type { APIRequestContext, APIResponse } from "@playwright/test";

const BASE = "http://localhost:4000";

const ALEX = { email: "alex.gamer@mgpl.io", password: "GamerPass2026!" };
// AI-084 (#163): export and import are admin-only (test/global-setup.ts seeds this account).
const ADMIN = { email: "admin.ops@mgpl.io", password: "AdminPass2026!" };

// S1-171: bounded body limits. The ordinary parser accepts 2 MiB; the snapshot parser
// (POST /api/state/import after requireAdmin, and POST /api/state/validate) accepts 25 MiB.
const NORMAL_BODY_LIMIT = 2 * 1024 * 1024;
const SNAPSHOT_BODY_LIMIT = 25 * 1024 * 1024;
const NO_STORE = "private, no-store";
const JSON_HEADERS = { "Content-Type": "application/json" };
const SESSION_COOKIE_NAME = "mgpl_session";

// Deterministic ASCII fixture value for AppTracking."Notes": exactly 2,500,000 bytes.
// It is written to a real, mapped, existing column of an existing seeded tracking row.
const FIXTURE_NOTES = "A1".repeat(1_250_000);

// Structurally valid JWT carrying a garbage signature (same synthetic value the resilience
// suite injects). It is not a credential: signature verification always rejects it.
const TAMPERED_TOKEN =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9" +
  ".eyJ1c2VySWQiOiJhdXRoLXVzZXItYWxleC1nYW1lciIsInJvbGUiOiJ1c2VyIiwiZXhwIjo5OTk5OTk5OTk5fQ" +
  ".tampered-signature-value";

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

/**
 * Choose an existing seeded tracking row whose GameID already has a row in the exported
 * games table (no invented GameID, no invented foreign key).
 */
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

/**
 * Start from the actual valid seeded export, keep every registered key and every row, and
 * replace only the chosen tracking row's Notes. Returns the serialized body and its real
 * UTF-8 byte length. Used for real RESTORE (import) cases only.
 */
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
 * key), so the public-validation cases use this separate synthetic candidate: every actual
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

function assertLargeBody(bytes: number): void {
  expect(bytes).toBeGreaterThan(NORMAL_BODY_LIMIT);
  expect(bytes).toBeLessThan(SNAPSHOT_BODY_LIMIT);
  expect(bytes).toBeGreaterThan(FIXTURE_NOTES.length);
}

async function postImport(api: APIRequestContext, body: string): Promise<APIResponse> {
  return api.post(`${BASE}/api/state/import`, { headers: JSON_HEADERS, data: body });
}

/** Put the original seeded state back and prove the chosen row's Notes is restored. */
async function restoreOriginal(
  api: APIRequestContext,
  original: Snapshot,
  gameId: string,
): Promise<void> {
  const res = await postImport(api, JSON.stringify(original));
  expect(res.status()).toBe(200);
  const after = await exportSnapshot(api);
  const restoredNotes = noteOf(after, gameId) ?? null;
  const originalNotes = noteOf(original, gameId) ?? null;
  expect(restoredNotes === originalNotes).toBe(true);
}

/**
 * Sprint 17 (FEAT-0149) — State Export/Import, Database Snapshot Engine & Cloud-Ready Backup.
 *
 * Test 1: Trigger JSON export, verify snapshot structure and table keys.
 * Test 2: Import a mock JSON state payload, validate data upsert into SQLite.
 * Test 3: Handle malformed import payloads gracefully with descriptive validation errors.
 * Test 4: Verify persistence of restored data across navigation tabs.
 *
 * Sprint (EPIC-TEST-STD-0001): The fleet UI (/api/devices, src/routes/fleet.ts) is
 * tenant-scoped behind requireAuth and reads from AppDevices. The export "fleet"
 * key round-trips the legacy Devices table, so the persistence assertions
 * authenticate as the seeded user and also import "appDevices" (AppDevices,
 * user-scoped) which the /api/devices read path actually serves.
 *
 * AI-084 (#163): export and import are admin-only, so each test signs in as
 * the seeded admin to call them, then signs in as Alex to read Alex's fleet.
 * Test 5 proves the 401 and 403 paths.
 *
 * S1-171 (bounded body limits): tests 6-8 use a snapshot built from the real seeded export
 * whose chosen tracking row carries a 2,500,000-byte Notes value, so the serialized body is
 * over the 2 MiB ordinary limit and under the 25 MiB snapshot limit. They prove the denied
 * callers are answered before any parse and that an admin (cookie and Bearer) restore persists
 * the exact field. Test 9 sends a separate, valid synthetic candidate (never imported) to the
 * public validator and proves it writes nothing. Every test that mutates the database
 * restores the original seeded state in a finally block.
 */
test.describe("State Export/Import & Database Snapshot Engine (FEAT-0149)", () => {
  test.beforeEach(async ({ page }) => {
    const login = await page.request.post(`${BASE}/api/auth/login`, { data: ADMIN });
    expect(login.status()).toBe(200);
  });

  test("1. Export produces a versioned snapshot with all table keys", async ({
    page,
  }: {
    page: any;
  }) => {
    const res = await page.request.get("http://localhost:4000/api/state/export");
    expect(res.ok()).toBeTruthy();

    // Attachment download header should be present for browser download
    const disposition = res.headers()["content-disposition"] || "";
    expect(disposition).toContain("attachment");
    expect(disposition).toContain("mgpl-backup-");

    const snapshot = await res.json();
    expect(snapshot.version).toBe(1);
    expect(typeof snapshot.exportedAt).toBe("string");
    expect(new Date(snapshot.exportedAt).getTime()).not.toBeNaN();

    // All six data keys must be present (tracking included)
    const data = snapshot.data;
    expect(data).toBeTruthy();
    for (const key of ["fleet", "deals", "alerts", "mods", "hltb", "tracking"]) {
      expect(Array.isArray(data[key])).toBe(true);
    }
  });

  test("2. Import upserts a mock payload into SQLite", async ({ page }: { page: any }) => {
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      data: {
        fleet: [
          {
            deviceId: "e2e-import-device",
            deviceName: "E2E Import Device",
            formFactor: "Desktop",
            gpuModel: "RTX 4090",
            vramGb: 24,
            cpuModel: "Ryzen 9 7950X",
            ramGb: 64,
            isArchived: 0,
          },
        ],
        // AppDevices row (user-scoped) so the fleet UI (/api/devices) surfaces it.
        appDevices: [
          {
            id: "e2e-import-device",
            userId: "auth-user-alex-gamer",
            deviceName: "E2E Import Device",
            deviceType: "desktop",
            cpuModel: "Ryzen 9 7950X",
            ramGb: 64,
            gpuModel: "RTX 4090",
            vramGb: 24,
            gpuType: "dedicated",
            storageType: "SSD",
            storageFreeGb: 1000,
            isPortable: 0,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        deals: [{ steamAppId: "123456", gameTitle: "E2E Import Deal", targetPrice: 19.99 }],
        alerts: [
          {
            userId: "auth-user-alex-gamer",
            gameId: "G00001",
            title: "E2E Import Deal",
            targetPrice: 24.99,
          },
        ],
        mods: [
          {
            gameId: "G00001",
            gameDomain: "nexusmods.com",
            modId: "999999",
            modName: "E2E Import Mod",
            isActive: 1,
          },
        ],
        hltb: [
          {
            gameTitle: "E2E Import Deal",
            mainStory: 10,
            mainExtra: 15,
            completionist: 25,
            hltbScore: 8,
          },
        ],
        tracking: [{ GameID: "G00001", "Play Status": "Playing", "Hours Played": 5 }],
        tags: [
          {
            userId: "auth-user-alex-gamer",
            gameId: "G00001",
            tagName: "ImportedTag",
            colorHex: "#3b82f6",
          },
        ],
        notes: [
          {
            userId: "auth-user-alex-gamer",
            gameId: "G00001",
            noteMarkdown: "Imported note content",
          },
        ],
      },
    };

    const res = await page.request.post("http://localhost:4000/api/state/import", {
      data: payload,
    });
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    expect(body.success).toBe(true);

    const restored = body.restored;
    expect(restored.fleetCount).toBeGreaterThanOrEqual(1);
    expect(restored.dealsCount).toBeGreaterThanOrEqual(1);
    expect(restored.alertsCount).toBeGreaterThanOrEqual(1);
    expect(restored.modsCount).toBeGreaterThanOrEqual(1);
    expect(restored.hltbCount).toBeGreaterThanOrEqual(1);

    // Verify the imported device actually persisted via the devices API
    // The fleet read path is per user: sign in as Alex, who owns the restored row.
    const alexLogin = await page.request.post(`${BASE}/api/auth/login`, { data: ALEX });
    expect(alexLogin.status()).toBe(200);
    const devicesRes = await page.request.get("http://localhost:4000/api/devices");
    const devicesBody = await devicesRes.json();
    const imported = (devicesBody.devices || []).find(
      (d: any) => (d.id || d.deviceId) === "e2e-import-device",
    );
    expect(imported).toBeTruthy();
    expect(imported.gpuModel).toBe("RTX 4090");
  });

  test("3. Malformed import payloads return descriptive validation errors", async ({
    page,
  }: {
    page: any;
  }) => {
    // Case A: not an object
    const notObject = await page.request.post("http://localhost:4000/api/state/import", {
      data: [1, 2, 3],
    });
    expect(notObject.status()).toBe(400);
    const notObjectBody = await notObject.json();
    expect(notObjectBody.success).toBe(false);
    expect(notObjectBody.error).toContain("JSON object");

    // Case B: wrong version
    const wrongVersion = await page.request.post("http://localhost:4000/api/state/import", {
      data: { version: 99, data: {} },
    });
    expect(wrongVersion.status()).toBe(400);
    const wrongVersionBody = await wrongVersion.json();
    expect(wrongVersionBody.success).toBe(false);
    expect(wrongVersionBody.error).toContain("Unsupported snapshot version");

    // Case C: missing data object
    const missingData = await page.request.post("http://localhost:4000/api/state/import", {
      data: { version: 1 },
    });
    expect(missingData.status()).toBe(400);
    const missingDataBody = await missingData.json();
    expect(missingDataBody.success).toBe(false);
    expect(missingDataBody.error).toContain("data");

    // Case D: missing required array keys
    const missingKeys = await page.request.post("http://localhost:4000/api/state/import", {
      data: { version: 1, data: { fleet: [] } },
    });
    expect(missingKeys.status()).toBe(400);
    const missingKeysBody = await missingKeys.json();
    expect(missingKeysBody.success).toBe(false);
    expect(missingKeysBody.error).toContain("missing required array keys");
  });

  test("4. Restored data persists across navigation tabs", async ({ page }: { page: any }) => {
    // Import a known device, then navigate to the fleet page and confirm it renders.
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      data: {
        fleet: [
          {
            deviceId: "e2e-persist-device",
            deviceName: "E2E Persist Device",
            formFactor: "Laptop",
            gpuModel: "RTX 3080",
            vramGb: 16,
            cpuModel: "i9-13900H",
            ramGb: 32,
            isArchived: 0,
          },
        ],
        // AppDevices row (user-scoped) so the fleet UI (/api/devices) surfaces it.
        appDevices: [
          {
            id: "e2e-persist-device",
            userId: "auth-user-alex-gamer",
            deviceName: "E2E Persist Device",
            deviceType: "laptop",
            cpuModel: "i9-13900H",
            ramGb: 32,
            gpuModel: "RTX 3080",
            vramGb: 16,
            gpuType: "dedicated",
            storageType: "SSD",
            storageFreeGb: 500,
            isPortable: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        deals: [],
        alerts: [],
        mods: [],
        hltb: [],
        tracking: [],
        tags: [],
        notes: [],
      },
    };

    const importRes = await page.request.post("http://localhost:4000/api/state/import", {
      data: payload,
    });
    expect(importRes.ok()).toBeTruthy();
    const importBody = await importRes.json();
    expect(importBody.success).toBe(true);

    // Verify the restored device is persisted in SQLite via the devices API
    // (authoritative persistence check independent of UI rendering).
    // The fleet read path is per user: sign in as Alex, who owns the restored row.
    const alexLogin = await page.request.post(`${BASE}/api/auth/login`, { data: ALEX });
    expect(alexLogin.status()).toBe(200);
    const devicesRes = await page.request.get("http://localhost:4000/api/devices?status=active");
    const devicesBody = await devicesRes.json();
    const persisted = (devicesBody.devices || []).find(
      (d: any) => (d.id || d.deviceId) === "e2e-persist-device",
    );
    expect(persisted).toBeTruthy();
    expect(persisted.gpuModel).toBe("RTX 3080");

    // Navigate to the fleet route and confirm the restored device is visible.
    // The fleet page lazy-loads devices once per route visit; if the initial fetch
    // transiently fails, re-trigger it via the "Active Fleet" tab before asserting.
    const waitForDevice = async () => {
      await page.waitForFunction(
        () => {
          const container = document.getElementById("fleet-devices-container");
          return (
            container &&
            container.textContent &&
            container.textContent.includes("E2E Persist Device")
          );
        },
        { timeout: 15000 },
      );
    };

    await page.goto("http://localhost:4000/#/fleet");
    await page.waitForSelector("#page-fleet");

    try {
      await waitForDevice();
    } catch {
      // Initial lazy load may have failed transiently; re-trigger via the Active Fleet tab.
      await page.click("#tab-fleet-active");
      await waitForDevice();
    }

    await expect(page.locator("#fleet-devices-container")).toContainText("E2E Persist Device");

    // Navigate away and back — the data should still be present (persisted in SQLite)
    await page.goto("http://localhost:4000/#/home");
    await page.waitForSelector("#page-home");
    await page.goto("http://localhost:4000/#/fleet");
    await page.waitForSelector("#page-fleet");

    try {
      await waitForDevice();
    } catch {
      await page.click("#tab-fleet-active");
      await waitForDevice();
    }

    await expect(page.locator("#fleet-devices-container")).toContainText("E2E Persist Device");
  });

  test("5. Export and import refuse a non-admin (403) and a guest (401)", async ({ page }) => {
    const alexLogin = await page.request.post(`${BASE}/api/auth/login`, { data: ALEX });
    expect(alexLogin.status()).toBe(200);
    const exportAsUser = await page.request.get(`${BASE}/api/state/export`);
    expect(exportAsUser.status()).toBe(403);
    const importAsUser = await page.request.post(`${BASE}/api/state/import`, {
      data: { version: 1, data: {} },
    });
    expect(importAsUser.status()).toBe(403);

    await page.context().clearCookies();
    const exportAsGuest = await page.request.get(`${BASE}/api/state/export`);
    expect(exportAsGuest.status()).toBe(401);
    const importAsGuest = await page.request.post(`${BASE}/api/state/import`, {
      data: { version: 1, data: {} },
    });
    expect(importAsGuest.status()).toBe(401);
  });

  test("6. A snapshot over 2 MiB is refused for guest, invalid session, invalid Bearer and non-admin without changing the database", async ({
    page,
  }: {
    page: any;
  }) => {
    test.setTimeout(120_000);

    const before = await exportSnapshot(page.request);
    const beforeCounts = rowCounts(before);
    const gameId = pickFixtureGameId(before);
    const beforeNotes = noteOf(before, gameId) ?? null;
    const { body, bytes } = buildLargeSnapshotBody(before, gameId, FIXTURE_NOTES);
    assertLargeBody(bytes);

    const guest = await pwRequest.newContext();
    const badCookie = await pwRequest.newContext({
      storageState: {
        cookies: [
          {
            name: SESSION_COOKIE_NAME,
            value: TAMPERED_TOKEN,
            domain: "localhost",
            path: "/",
            expires: -1,
            httpOnly: true,
            secure: false,
            sameSite: "Strict",
          },
        ],
        origins: [],
      },
    });
    const badBearer = await pwRequest.newContext({
      extraHTTPHeaders: { Authorization: `Bearer ${TAMPERED_TOKEN}` },
    });
    const alex = await pwRequest.newContext();
    try {
      const alexLogin = await alex.post(`${BASE}/api/auth/login`, { data: ALEX });
      expect(alexLogin.status()).toBe(200);

      const cases: Array<{ label: string; api: APIRequestContext; status: number }> = [
        { label: "guest", api: guest, status: 401 },
        { label: "invalid session cookie", api: badCookie, status: 401 },
        { label: "invalid Bearer", api: badBearer, status: 401 },
        { label: "non-admin", api: alex, status: 403 },
      ];
      for (const c of cases) {
        const res = await postImport(c.api, body);
        expect(res.status(), c.label).toBe(c.status);
        expectNoStore(res);
      }

      // Nothing was written by any refused request.
      const after = await exportSnapshot(page.request);
      expect(rowCounts(after)).toEqual(beforeCounts);
      expect((noteOf(after, gameId) ?? null) === beforeNotes).toBe(true);
    } finally {
      await guest.dispose();
      await badCookie.dispose();
      await badBearer.dispose();
      await alex.dispose();
    }
  });

  test("7. A valid cookie admin restores a snapshot over 2 MiB and the exact Notes value persists", async ({
    page,
  }: {
    page: any;
  }) => {
    test.setTimeout(120_000);

    const original = await exportSnapshot(page.request);
    const originalCounts = rowCounts(original);
    const gameId = pickFixtureGameId(original);
    expect(noteOf(original, gameId) === FIXTURE_NOTES).toBe(false);
    const { body, bytes } = buildLargeSnapshotBody(original, gameId, FIXTURE_NOTES);
    assertLargeBody(bytes);

    try {
      const res = await postImport(page.request, body);
      expect(res.status()).toBe(200);
      expectNoStore(res);
      const json = await res.json();
      expect(json.success).toBe(true);

      // Exact persistence: re-export and compare the chosen row's Notes byte for byte.
      const after = await exportSnapshot(page.request);
      const persisted = noteOf(after, gameId);
      expect(typeof persisted).toBe("string");
      expect((persisted as string).length).toBe(FIXTURE_NOTES.length);
      expect(persisted === FIXTURE_NOTES).toBe(true);

      // Non-destructive: every registered table keeps its row count.
      expect(rowCounts(after)).toEqual(originalCounts);
    } finally {
      await restoreOriginal(page.request, original, gameId);
    }
  });

  test("8. A Bearer admin restores a snapshot over 2 MiB and the exact Notes value persists", async ({
    page,
  }: {
    page: any;
  }) => {
    test.setTimeout(120_000);

    const original = await exportSnapshot(page.request);
    const originalCounts = rowCounts(original);
    const gameId = pickFixtureGameId(original);
    expect(noteOf(original, gameId) === FIXTURE_NOTES).toBe(false);
    const { body, bytes } = buildLargeSnapshotBody(original, gameId, FIXTURE_NOTES);
    assertLargeBody(bytes);

    // Reuse the signed-in admin's session token as a Bearer credential on a context that
    // holds no cookies, so only the Authorization header can authenticate the request.
    const state = await page.request.storageState();
    const session = (state.cookies as Array<{ name: string; value: string }>).find(
      (c) => c.name === SESSION_COOKIE_NAME,
    );
    expect(session, "the admin login must set the session cookie").toBeTruthy();
    const bearer = await pwRequest.newContext({
      extraHTTPHeaders: { Authorization: `Bearer ${session!.value}` },
    });

    try {
      const res = await postImport(bearer, body);
      expect(res.status()).toBe(200);
      expectNoStore(res);
      const json = await res.json();
      expect(json.success).toBe(true);

      const after = await exportSnapshot(page.request);
      const persisted = noteOf(after, gameId);
      expect(typeof persisted).toBe("string");
      expect((persisted as string).length).toBe(FIXTURE_NOTES.length);
      expect(persisted === FIXTURE_NOTES).toBe(true);
      expect(rowCounts(after)).toEqual(originalCounts);
    } finally {
      await bearer.dispose();
      await restoreOriginal(page.request, original, gameId);
    }
  });

  test("9. The public validator accepts a snapshot over 2 MiB without authentication and writes nothing", async ({
    page,
  }: {
    page: any;
  }) => {
    test.setTimeout(120_000);

    // Current database state (the full export, never sent anywhere). The validation candidate
    // below is a separate reduced synthetic snapshot and is never imported.
    const before = await exportSnapshot(page.request);
    const beforeCounts = rowCounts(before);
    const gameId = pickFixtureGameId(before);
    const beforeNotes = noteOf(before, gameId) ?? null;
    const { body, bytes, keys } = buildValidationCandidate(before, gameId, FIXTURE_NOTES);
    assertLargeBody(bytes);

    const guest = await pwRequest.newContext();
    try {
      const res = await guest.post(`${BASE}/api/state/validate`, {
        headers: JSON_HEADERS,
        data: body,
      });
      expect(res.status()).toBe(200);
      expectNoStore(res);
      const json = await res.json();
      expect(json.valid).toBe(true);
      expect(json.version).toBe(1);
      // The summary describes the candidate only: one tracking row, every other key empty.
      const expectedSummary = Object.fromEntries(keys.map((k) => [k, k === "tracking" ? 1 : 0]));
      expect(json.summary).toEqual(expectedSummary);

      // Zero writes: the full database counts and the chosen row's Notes are untouched.
      const after = await exportSnapshot(page.request);
      expect(rowCounts(after)).toEqual(beforeCounts);
      expect((noteOf(after, gameId) ?? null) === beforeNotes).toBe(true);
    } finally {
      await guest.dispose();
    }
  });
});
