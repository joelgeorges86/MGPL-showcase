import { test, expect, BASE } from "../fixtures";
import type { Page } from "@playwright/test";

/**
 * S1-170-CACHE: private cache isolation in one real browser profile.
 *
 * Synthetic user A signs in, loads personal data and signs out. A guest then
 * uses the same browser context, including while offline. The service worker
 * must never read or write API responses in CacheStorage, and the server must
 * mark every API reply as private and not storable.
 *
 * This run mainly shows CacheStorage isolation. The test runner may switch off
 * the browser HTTP cache, so the no-store request option is checked in the unit
 * tests and the reply headers are checked here and in the server unit tests.
 * The separate IndexedDB layer is not erased or tested here.
 */

const ALEX = { email: "alex.gamer@mgpl.io", password: "GamerPass2026!" };

const LEGACY_API_CACHE = "mgpl-api-cache-v1";
const OLD_SHELL_CACHE = "mgpl-dashboard-v4";
const CURRENT_SHELL_CACHE = "mgpl-dashboard-v5";
const UNRELATED_CACHE = "unrelated-synthetic-cache";

const EXPORT_PATHS = [
  "/api/state/export/me",
  "/API/state/export/me",
  "/api/state/export",
  "/API/state/export",
];

interface ProbeResult {
  ok: boolean;
  status: number;
  text: string;
  cacheControl: string | null;
  error: string;
}

interface SeedItem {
  cache: string;
  url: string;
  body: string;
}

async function waitForControl(page: Page): Promise<void> {
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, {
    timeout: 15000,
  });
}

async function seedCaches(page: Page, items: SeedItem[]): Promise<void> {
  await page.evaluate(async (entries) => {
    for (const entry of entries) {
      const cache = await caches.open(entry.cache);
      await cache.put(entry.url, new Response(entry.body, { status: 200 }));
    }
  }, items);
}

async function readCaches(page: Page): Promise<Record<string, string[]>> {
  return page.evaluate(async () => {
    const out: Record<string, string[]> = {};
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      out[name] = (await cache.keys()).map((request) => new URL(request.url).pathname);
    }
    return out;
  });
}

function apiPathsIn(snapshot: Record<string, string[]>): string[] {
  return Object.values(snapshot)
    .flat()
    .filter(
      (pathname) =>
        decodeURIComponent(pathname).toLowerCase().split("/").filter(Boolean)[0] === "api",
    )
    .sort();
}

async function probe(page: Page, target: string): Promise<ProbeResult> {
  return page.evaluate(async (apiPath) => {
    try {
      const res = await fetch(apiPath);
      return {
        ok: true,
        status: res.status,
        text: await res.text(),
        cacheControl: res.headers.get("cache-control"),
        error: "",
      };
    } catch (err) {
      return { ok: false, status: 0, text: "", cacheControl: null, error: String(err) };
    }
  }, target);
}

async function signInThroughForm(page: Page): Promise<void> {
  await page.click("#btn-auth-open-login");
  await page.fill("#auth-login-email", ALEX.email);
  await page.fill("#auth-login-password", ALEX.password);
  await page.click("#auth-login-form .auth-submit-btn");
  await expect(page.locator("#btn-auth-logout")).toBeVisible({ timeout: 15000 });
}

async function openApp(page: Page): Promise<void> {
  await page.goto(`${BASE}/`);
  await page.waitForSelector("#page-home");
  await waitForControl(page);
}

test.describe("Private cache isolation (S1-170-CACHE)", () => {
  test("activation removes legacy API caches and keeps unrelated ones", async ({ page }) => {
    test.setTimeout(60000);

    // A plain JSON document registers no service worker, so old data can be
    // seeded before the new worker is installed.
    await page.goto(`${BASE}/manifest.json`);
    await seedCaches(page, [
      {
        cache: LEGACY_API_CACHE,
        url: `${BASE}/api/state/export/me`,
        body: JSON.stringify({ marker: "legacy-seed" }),
      },
      {
        cache: OLD_SHELL_CACHE,
        url: `${BASE}/API/state/export/me`,
        body: JSON.stringify({ marker: "legacy-upper-case" }),
      },
      {
        cache: CURRENT_SHELL_CACHE,
        url: `${BASE}/API/auth/me`,
        body: JSON.stringify({ marker: "legacy-in-current" }),
      },
      { cache: UNRELATED_CACHE, url: `${BASE}/unrelated.txt`, body: "keep this" },
    ]);

    await openApp(page);

    const snapshot = await readCaches(page);
    expect(Object.keys(snapshot)).not.toContain(LEGACY_API_CACHE);
    expect(Object.keys(snapshot)).not.toContain(OLD_SHELL_CACHE);
    expect(Object.keys(snapshot)).toContain(CURRENT_SHELL_CACHE);
    expect(snapshot[UNRELATED_CACHE]).toEqual(["/unrelated.txt"]);
    expect(snapshot[CURRENT_SHELL_CACHE]).toContain("/index.html");
    expect(snapshot[CURRENT_SHELL_CACHE]).toContain("/app.js");
    expect(apiPathsIn(snapshot)).toEqual([]);
  });

  test("user A data never comes back for a guest in the same browser profile", async ({
    page,
    context,
  }) => {
    test.setTimeout(120000);
    await openApp(page);

    // A signs in through the real form and loads personal data.
    await signInThroughForm(page);
    const accountA = await probe(page, "/api/auth/me");
    expect(accountA.status).toBe(200);
    expect(accountA.text).toContain(ALEX.email);
    expect(accountA.cacheControl).toBe("private, no-store");
    const exportA = await probe(page, "/api/state/export/me");
    expect(exportA.status).toBe(200);
    expect(exportA.text).toContain('"scope":"user"');
    expect(exportA.cacheControl).toBe("private, no-store");
    expect(apiPathsIn(await readCaches(page))).toEqual([]);

    // While signed in but offline the personal data is not replayed either.
    await seedCaches(page, [
      { cache: LEGACY_API_CACHE, url: `${BASE}/api/state/export/me`, body: exportA.text },
      { cache: CURRENT_SHELL_CACHE, url: `${BASE}/API/state/export/me`, body: exportA.text },
      { cache: UNRELATED_CACHE, url: `${BASE}/unrelated.txt`, body: "keep this" },
    ]);
    await context.setOffline(true);
    const offlineA = await probe(page, "/api/state/export/me");
    expect(offlineA.ok).toBe(false);
    expect(offlineA.text).not.toContain(ALEX.email);
    await context.setOffline(false);

    // A signs out. The purge finishes before the signed-out header appears.
    await page.click("#btn-auth-logout");
    await expect(page.locator("#btn-auth-open-login")).toBeVisible({ timeout: 15000 });
    const afterLogout = await readCaches(page);
    expect(Object.keys(afterLogout)).not.toContain(LEGACY_API_CACHE);
    expect(apiPathsIn(afterLogout)).toEqual([]);
    expect(afterLogout[CURRENT_SHELL_CACHE]).toContain("/index.html");
    expect(afterLogout[UNRELATED_CACHE]).toEqual(["/unrelated.txt"]);

    // A guest in the same context, online, gets no data from A. This includes
    // the personal export and the whole-state export, in two letter cases.
    for (const apiPath of EXPORT_PATHS) {
      const guest = await probe(page, apiPath);
      expect(guest.ok, apiPath).toBe(true);
      expect(guest.status, apiPath).toBeGreaterThanOrEqual(400);
      expect(guest.text, apiPath).not.toContain(ALEX.email);
      expect(guest.text, apiPath).not.toContain('"scope":"user"');
      expect(guest.cacheControl, apiPath).toBe("private, no-store");
    }
    const guestAccount = await probe(page, "/api/auth/me");
    expect(guestAccount.ok).toBe(true);
    expect(guestAccount.text).not.toContain(ALEX.email);
    expect(guestAccount.cacheControl).toBe("private, no-store");

    // Old cache evidence is put back, then the guest goes offline.
    await seedCaches(page, [
      { cache: LEGACY_API_CACHE, url: `${BASE}/api/state/export/me`, body: exportA.text },
      { cache: LEGACY_API_CACHE, url: `${BASE}/api/auth/me`, body: accountA.text },
    ]);
    await context.setOffline(true);
    for (let round = 0; round < 3; round += 1) {
      for (const apiPath of [...EXPORT_PATHS, "/api/auth/me"]) {
        const offline = await probe(page, apiPath);
        expect(offline.ok, apiPath).toBe(false);
        expect(offline.text, apiPath).toBe("");
      }
    }

    // Positive controls: the app shell still works without a network.
    const style = await probe(page, "/style.css");
    expect(style.ok).toBe(true);
    expect(style.status).toBe(200);
    await page.goto(`${BASE}/`);
    await page.waitForSelector("#page-home");
    await context.setOffline(false);

    // Online again: still nothing from A, and nothing new in any API cache.
    for (let round = 0; round < 2; round += 1) {
      const again = await probe(page, "/api/state/export/me");
      expect(again.text).not.toContain(ALEX.email);
      expect(again.cacheControl).toBe("private, no-store");
    }
    // Only the two entries put back above remain. The worker added none.
    const finalState = await readCaches(page);
    expect(apiPathsIn(finalState)).toEqual(["/api/auth/me", "/api/state/export/me"]);
    expect(Object.keys(finalState)).toContain(CURRENT_SHELL_CACHE);
    expect(finalState[UNRELATED_CACHE]).toEqual(["/unrelated.txt"]);
  });

  test("sign-out purges old API caches even when the request fails", async ({ page, context }) => {
    test.setTimeout(90000);
    await openApp(page);
    await signInThroughForm(page);

    await seedCaches(page, [
      {
        cache: LEGACY_API_CACHE,
        url: `${BASE}/api/state/export/me`,
        body: JSON.stringify({ marker: "left-over" }),
      },
      {
        cache: CURRENT_SHELL_CACHE,
        url: `${BASE}/API/auth/me`,
        body: JSON.stringify({ marker: "left-over" }),
      },
      { cache: UNRELATED_CACHE, url: `${BASE}/unrelated.txt`, body: "keep this" },
    ]);

    await context.setOffline(true);
    await page.click("#btn-auth-logout");
    await expect(page.locator("#btn-auth-open-login")).toBeVisible({ timeout: 15000 });
    await context.setOffline(false);

    const snapshot = await readCaches(page);
    expect(Object.keys(snapshot)).not.toContain(LEGACY_API_CACHE);
    expect(apiPathsIn(snapshot)).toEqual([]);
    expect(snapshot[CURRENT_SHELL_CACHE]).toContain("/index.html");
    expect(snapshot[UNRELATED_CACHE]).toEqual(["/unrelated.txt"]);
  });

  test("export routes and other API replies are marked private and not storable", async ({
    request,
  }) => {
    // Access denied (no session): the header must still be present.
    for (const exportPath of EXPORT_PATHS) {
      const denied = await request.get(`${BASE}${exportPath}`);
      expect([401, 403], exportPath).toContain(denied.status());
      expect(denied.headers()["cache-control"], exportPath).toBe("private, no-store");
    }

    // Other API replies, including a body parser failure.
    const me = await request.get(`${BASE}/api/auth/me`);
    expect(me.headers()["cache-control"]).toBe("private, no-store");
    const malformed = await request.post(`${BASE}/api/auth/login`, {
      headers: { "content-type": "application/json" },
      data: Buffer.from("{bad"),
    });
    expect(malformed.status()).toBeGreaterThanOrEqual(400);
    expect(malformed.headers()["cache-control"]).toBe("private, no-store");

    // A signed-in synthetic user gets the same header on success.
    const login = await request.post(`${BASE}/api/auth/login`, { data: ALEX });
    expect(login.status()).toBe(200);
    const mine = await request.get(`${BASE}/api/state/export/me`);
    expect(mine.status()).toBe(200);
    expect(mine.headers()["cache-control"]).toBe("private, no-store");
    const whole = await request.get(`${BASE}/api/state/export`);
    expect([200, 401, 403]).toContain(whole.status());
    expect(whole.headers()["cache-control"]).toBe("private, no-store");
  });
});
