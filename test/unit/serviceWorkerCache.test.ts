import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";

/**
 * S1-170-CACHE: run the real public/sw.js and public/auth.js files inside a
 * sandbox with a fake CacheStorage, so these tests exercise the shipped code.
 *
 * A short excerpt of the baseline worker runs through the same harness as a
 * control. It is an excerpt, not the full baseline file. It shows that this
 * harness can see an old response being replayed. Proof from the full baseline
 * file is gathered separately and is not part of this test file.
 */

const ORIGIN = "http://localhost:4000";
const LEGACY_API_CACHE = "mgpl-api-cache-v1";
const OLDER_API_CACHE = "mgpl-api-cache-v0";
const OLD_SHELL_CACHE = "mgpl-dashboard-v4";
const CURRENT_SHELL_CACHE = "mgpl-dashboard-v5";
const UNRELATED_CACHE = "unrelated-synthetic-cache";

const PERSON_A = { user: { id: "synthetic-a", email: "synthetic.a@example.test" } };

const workerSource = fs.readFileSync(path.resolve(process.cwd(), "public", "sw.js"), "utf8");
const authSource = fs.readFileSync(path.resolve(process.cwd(), "public", "auth.js"), "utf8");

// Excerpt of the baseline (672e457) public/sw.js. The app shell list is shorter
// and the sync, message and push handlers are left out. The cache and fetch
// logic is copied as it was in the baseline.
const BASELINE_EXCERPT_SOURCE = `
const CACHE_NAME = "mgpl-dashboard-v4";
const API_CACHE_NAME = "mgpl-api-cache-v1";
const APP_SHELL = ["/", "/index.html", "/app.js", "/style.css"];
const CDN_RESOURCES = ["https://cdn.tailwindcss.com", "https://unpkg.com/lucide@latest"];

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)));
});

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  const networkPromise = fetch(request)
    .then((response) => {
      if (response && response.ok) {
        cache.put(request, response.clone());
      }
      return response;
    })
    .catch(() => cached);
  return cached || networkPromise;
}

async function networkFirst(request, cacheName, fallbackRequest) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      cache.put(request, response.clone());
    }
    return response;
  } catch (err) {
    const cached = await cache.match(request);
    if (cached) return cached;
    if (fallbackRequest) {
      const fallback = await caches.match(fallbackRequest);
      if (fallback) return fallback;
    }
    throw err;
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (
    request.method === "POST" &&
    url.origin === self.location.origin &&
    url.pathname === "/api/backlog/session"
  ) {
    return;
  }
  if (request.method !== "GET") return;
  if (url.origin === self.location.origin && url.pathname.startsWith("/api/")) {
    event.respondWith(networkFirst(request, API_CACHE_NAME));
    return;
  }
  if (request.mode === "navigate") {
    event.respondWith(
      networkFirst(request, CACHE_NAME, "/index.html").catch(() => caches.match("/index.html")),
    );
    return;
  }
  if (CDN_RESOURCES.some((cdn) => url.href.startsWith(cdn))) {
    event.respondWith(staleWhileRevalidate(request, CACHE_NAME));
    return;
  }
  if (url.origin === self.location.origin) {
    event.respondWith(staleWhileRevalidate(request, CACHE_NAME));
    return;
  }
});
`;

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FetchInit {
  cache?: string;
  method?: string;
  credentials?: string;
}
type FetchFn = (input: unknown, init?: FetchInit) => Promise<Response>;

interface FakeRequest {
  url: string;
  method: string;
  mode: string;
}

interface LogEntry {
  op: string;
  cache: string;
  url: string;
}

type Snapshot = Record<string, Record<string, string>>;
type Listener = (event: Record<string, unknown>) => void;

function absoluteUrl(target: string): string {
  return new URL(target.startsWith("http") ? target : ORIGIN + target).href;
}

function urlOf(input: unknown): string {
  if (typeof input === "string") return absoluteUrl(input);
  return (input as { url: string }).url;
}

class FakeCache {
  readonly name: string;
  readonly bodies = new Map<string, string>();
  private readonly log: LogEntry[];

  constructor(name: string, log: LogEntry[]) {
    this.name = name;
    this.log = log;
  }

  seed(target: string, body: string): void {
    this.bodies.set(absoluteUrl(target), body);
  }

  async match(input: unknown): Promise<Response | undefined> {
    const url = urlOf(input);
    this.log.push({ op: "match", cache: this.name, url });
    const body = this.bodies.get(url);
    return body === undefined ? undefined : new Response(body, { status: 200 });
  }

  async put(input: unknown, response: Response): Promise<void> {
    const url = urlOf(input);
    this.log.push({ op: "put", cache: this.name, url });
    this.bodies.set(url, await response.clone().text());
  }

  async addAll(targets: string[]): Promise<void> {
    for (const target of targets) {
      const url = absoluteUrl(target);
      this.log.push({ op: "put", cache: this.name, url });
      this.bodies.set(url, `shell ${target}`);
    }
  }

  async keys(): Promise<Array<{ url: string; method: string }>> {
    this.log.push({ op: "keys", cache: this.name, url: "" });
    return Array.from(this.bodies.keys()).map((url) => ({ url, method: "GET" }));
  }

  async delete(input: unknown): Promise<boolean> {
    const url = urlOf(input);
    this.log.push({ op: "delete", cache: this.name, url });
    return this.bodies.delete(url);
  }
}

class FakeCacheStorage {
  readonly log: LogEntry[] = [];
  readonly stores = new Map<string, FakeCache>();
  failDeleteFor: string | null = null;

  seed(name: string, entries: Record<string, string>): void {
    let cache = this.stores.get(name);
    if (!cache) {
      cache = new FakeCache(name, this.log);
      this.stores.set(name, cache);
    }
    for (const [target, body] of Object.entries(entries)) cache.seed(target, body);
  }

  resetLog(): void {
    this.log.length = 0;
  }

  async open(name: string): Promise<FakeCache> {
    this.log.push({ op: "open", cache: name, url: "" });
    let cache = this.stores.get(name);
    if (!cache) {
      cache = new FakeCache(name, this.log);
      this.stores.set(name, cache);
    }
    return cache;
  }

  async keys(): Promise<string[]> {
    return this.names();
  }

  async delete(name: string): Promise<boolean> {
    if (this.failDeleteFor === name) throw new Error("synthetic delete failure");
    return this.stores.delete(name);
  }

  async match(input: unknown): Promise<Response | undefined> {
    for (const cache of this.stores.values()) {
      const found = await cache.match(input);
      if (found) return found;
    }
    return undefined;
  }

  names(): string[] {
    return Array.from(this.stores.keys()).sort();
  }

  snapshot(): Snapshot {
    const out: Snapshot = {};
    for (const [name, cache] of this.stores) out[name] = Object.fromEntries(cache.bodies);
    return out;
  }
}

// Test-side check: does this URL belong to the API, in any letter case?
function apiUrlsIn(snapshot: Snapshot): string[] {
  const found: string[] = [];
  for (const entries of Object.values(snapshot)) {
    for (const url of Object.keys(entries)) {
      const pathname = decodeURIComponent(new URL(url).pathname).toLowerCase();
      if (pathname.split("/").filter(Boolean)[0] === "api") found.push(url);
    }
  }
  return found;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeNetwork(body: unknown) {
  let online = true;
  const fetchMock = vi.fn<FetchFn>(async () => {
    if (!online) throw new TypeError("Failed to fetch");
    return jsonResponse(body);
  });
  return {
    fetchMock,
    setOnline(value: boolean): void {
      online = value;
    },
  };
}

function makeRequest(target: string, init: Partial<FakeRequest> = {}): FakeRequest {
  return { url: absoluteUrl(target), method: "GET", mode: "cors", ...init };
}

function mustHandle(pending: Promise<Response> | null): Promise<Response> {
  if (!pending) throw new Error("The worker did not answer this request");
  return pending;
}

async function waitUntil(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("The expected condition was not met in time");
}

interface FakeClient {
  postMessage: ReturnType<typeof vi.fn>;
  navigate: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
}

function makeClient(): FakeClient {
  return { postMessage: vi.fn(), navigate: vi.fn(), focus: vi.fn(async () => undefined) };
}

function startWorker(
  source: string,
  store: FakeCacheStorage,
  network: ReturnType<typeof makeNetwork>,
  windowClients: FakeClient[] = [],
) {
  const listeners = new Map<string, Listener[]>();
  const warn = vi.fn();
  const claimedWith: string[][] = [];
  const fakeSelf = {
    location: { origin: ORIGIN },
    console: { warn, error: vi.fn(), log: vi.fn() },
    addEventListener(type: string, listener: Listener): void {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    skipWaiting: vi.fn(),
    clients: {
      claim: vi.fn(async () => {
        claimedWith.push(store.names());
      }),
      matchAll: vi.fn(async () => windowClients),
      openWindow: vi.fn(async () => undefined),
    },
    registration: {
      sync: { register: vi.fn(async () => undefined) },
      showNotification: vi.fn(async () => undefined),
    },
  };

  vm.runInNewContext(
    source,
    {
      self: fakeSelf,
      caches: store,
      fetch: network.fetchMock,
      URL,
      console: fakeSelf.console,
    },
    { filename: "worker-under-test.js" },
  );

  function fire(type: string, event: Record<string, unknown>): void {
    for (const listener of listeners.get(type) ?? []) listener(event);
  }

  async function run(type: string, event: Record<string, unknown> = {}): Promise<void> {
    const waits: Array<Promise<unknown>> = [];
    fire(type, {
      ...event,
      waitUntil: (work: Promise<unknown>) => {
        waits.push(Promise.resolve(work));
      },
    });
    await Promise.all(waits);
  }

  function dispatchFetch(request: FakeRequest): Promise<Response> | null {
    let pending: Promise<Response> | null = null;
    fire("fetch", {
      request,
      respondWith: (work: Promise<Response>) => {
        pending = Promise.resolve(work);
      },
    });
    return pending;
  }

  return { fakeSelf, warn, claimedWith, fire, run, dispatchFetch };
}

const API_PATHS = [
  "/api/state/export/me",
  "/api/state/export",
  "/api/auth/me",
  "/api/user/profile",
  "/api/wishlist",
  "/api/anything/else/at/all",
  "/API/state/export/me",
  "/Api/Auth/Me",
  "/api",
  "/api/",
  "/%61pi/state/export/me",
  "//api/auth/me",
  "/api/state/export/me?cache=bust",
];

function seedLeftovers(store: FakeCacheStorage): void {
  const personal = JSON.stringify(PERSON_A);
  const entries: Record<string, string> = {};
  for (const apiPath of API_PATHS) entries[apiPath] = personal;
  store.seed(LEGACY_API_CACHE, entries);
  store.seed(CURRENT_SHELL_CACHE, { ...entries, "/index.html": "shell /index.html" });
}

// ---------------------------------------------------------------------------
// Service worker
// ---------------------------------------------------------------------------

describe("baseline worker excerpt control (not the full baseline file)", () => {
  it("replays a stale personal response from CacheStorage when the network fails", async () => {
    const store = new FakeCacheStorage();
    const network = makeNetwork(PERSON_A);
    const worker = startWorker(BASELINE_EXCERPT_SOURCE, store, network);
    const request = makeRequest("/api/state/export/me");

    const first = await mustHandle(worker.dispatchFetch(request));
    expect(await first.json()).toEqual(PERSON_A);
    await waitUntil(() => store.stores.get(LEGACY_API_CACHE)?.bodies.size === 1);

    network.setOnline(false);
    const stale = await mustHandle(worker.dispatchFetch(request));
    expect(await stale.json()).toEqual(PERSON_A);
    expect(apiUrlsIn(store.snapshot())).toHaveLength(1);
  });

  it("stores an upper case API path in the shared app shell cache", async () => {
    const store = new FakeCacheStorage();
    const network = makeNetwork(PERSON_A);
    const worker = startWorker(BASELINE_EXCERPT_SOURCE, store, network);

    await mustHandle(worker.dispatchFetch(makeRequest("/API/state/export/me")));
    await waitUntil(() => store.stores.get(OLD_SHELL_CACHE)?.bodies.size === 1);
    expect(apiUrlsIn(store.snapshot())).toHaveLength(1);
  });
});

describe("public/sw.js API requests", () => {
  it.each(API_PATHS)(
    "sends %s to the network only and never touches CacheStorage",
    async (apiPath) => {
      const store = new FakeCacheStorage();
      seedLeftovers(store);
      const network = makeNetwork(PERSON_A);
      const worker = startWorker(workerSource, store, network);
      const before = store.snapshot();
      store.resetLog();
      const request = makeRequest(apiPath);

      const response = await mustHandle(worker.dispatchFetch(request));

      expect(await response.json()).toEqual(PERSON_A);
      expect(network.fetchMock).toHaveBeenCalledTimes(1);
      const [forwarded, init] = network.fetchMock.mock.calls[0];
      expect(forwarded).toBe(request);
      expect(init?.cache).toBe("no-store");
      expect(store.log).toEqual([]);
      expect(store.snapshot()).toEqual(before);
    },
  );

  it.each(API_PATHS)("does not replay old data for %s when the network fails", async (apiPath) => {
    const store = new FakeCacheStorage();
    seedLeftovers(store);
    const network = makeNetwork(PERSON_A);
    network.setOnline(false);
    const worker = startWorker(workerSource, store, network);
    const before = store.snapshot();
    store.resetLog();

    const pending = worker.dispatchFetch(makeRequest(apiPath));
    await expect(mustHandle(pending)).rejects.toThrow("Failed to fetch");

    expect(store.log).toEqual([]);
    expect(store.snapshot()).toEqual(before);
  });

  it("does not repopulate any API cache over repeated successful and failing requests", async () => {
    const store = new FakeCacheStorage();
    const network = makeNetwork(PERSON_A);
    const worker = startWorker(workerSource, store, network);

    for (let round = 0; round < 3; round += 1) {
      for (const apiPath of API_PATHS) {
        network.setOnline(true);
        const response = await mustHandle(worker.dispatchFetch(makeRequest(apiPath)));
        await response.text();
        network.setOnline(false);
        await expect(mustHandle(worker.dispatchFetch(makeRequest(apiPath)))).rejects.toThrow(
          "Failed to fetch",
        );
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    expect(store.log).toEqual([]);
    expect(store.names()).toEqual([]);
    expect(apiUrlsIn(store.snapshot())).toEqual([]);
  });

  it("leaves non-GET requests and the play-session sync POST to the browser", () => {
    const store = new FakeCacheStorage();
    const worker = startWorker(workerSource, store, makeNetwork({}));

    expect(
      worker.dispatchFetch(makeRequest("/api/backlog/session", { method: "POST" })),
    ).toBeNull();
    expect(worker.dispatchFetch(makeRequest("/api/state/import", { method: "POST" }))).toBeNull();
    expect(worker.dispatchFetch(makeRequest("/api/user/profile", { method: "PUT" }))).toBeNull();
    expect(worker.dispatchFetch(makeRequest("/api/alerts/1", { method: "DELETE" }))).toBeNull();
    expect(store.log).toEqual([]);
  });

  it("does not claim a cross-origin address just because it looks like an API path", () => {
    const store = new FakeCacheStorage();
    const worker = startWorker(workerSource, store, makeNetwork({}));

    expect(worker.dispatchFetch(makeRequest("https://example.test/api/auth/me"))).toBeNull();
  });
});

describe("public/sw.js app shell positive controls", () => {
  it("installs the app shell into the current cache only", async () => {
    const store = new FakeCacheStorage();
    const worker = startWorker(workerSource, store, makeNetwork({}));

    await worker.run("install");

    expect(worker.fakeSelf.skipWaiting).toHaveBeenCalled();
    expect(store.names()).toEqual([CURRENT_SHELL_CACHE]);
    const shell = Object.keys(store.snapshot()[CURRENT_SHELL_CACHE]);
    expect(shell).toContain(absoluteUrl("/index.html"));
    expect(shell).toContain(absoluteUrl("/app.js"));
    expect(apiUrlsIn(store.snapshot())).toEqual([]);
  });

  it("serves static files from the cache when the network fails", async () => {
    const store = new FakeCacheStorage();
    const network = makeNetwork({ asset: true });
    const worker = startWorker(workerSource, store, network);
    const request = makeRequest("/some-script.js");

    const first = await mustHandle(worker.dispatchFetch(request));
    expect(await first.json()).toEqual({ asset: true });
    await waitUntil(() => store.stores.get(CURRENT_SHELL_CACHE)?.bodies.has(request.url) === true);

    network.setOnline(false);
    const second = await mustHandle(worker.dispatchFetch(request));
    expect(await second.json()).toEqual({ asset: true });
  });

  it("keeps stale-while-revalidate handling for the CDN styles", async () => {
    const store = new FakeCacheStorage();
    const worker = startWorker(workerSource, store, makeNetwork({ style: true }));
    const request = makeRequest("https://cdn.tailwindcss.com/");

    await mustHandle(worker.dispatchFetch(request));
    await waitUntil(() => store.stores.get(CURRENT_SHELL_CACHE)?.bodies.has(request.url) === true);
  });

  it("falls back to the cached index page for navigation while offline", async () => {
    const store = new FakeCacheStorage();
    const network = makeNetwork({});
    const worker = startWorker(workerSource, store, network);
    await worker.run("install");
    network.setOnline(false);

    const response = await mustHandle(
      worker.dispatchFetch(makeRequest("/some/deep/link", { mode: "navigate" })),
    );

    expect(await response.text()).toBe("shell /index.html");
  });
});

describe("public/sw.js activation", () => {
  function seedGenerations(store: FakeCacheStorage): void {
    const personal = JSON.stringify(PERSON_A);
    store.seed(LEGACY_API_CACHE, { "/api/state/export/me": personal });
    store.seed(OLDER_API_CACHE, { "/api/auth/me": personal });
    store.seed(OLD_SHELL_CACHE, { "/API/state/export/me": personal, "/app.js": "old script" });
    store.seed(CURRENT_SHELL_CACHE, {
      "/index.html": "shell /index.html",
      "/API/user/profile": personal,
    });
    store.seed(UNRELATED_CACHE, { "/unrelated.txt": "keep this" });
  }

  it("removes old owned generations and API entries but keeps unrelated caches", async () => {
    const store = new FakeCacheStorage();
    seedGenerations(store);
    const worker = startWorker(workerSource, store, makeNetwork({}));

    await worker.run("activate");

    expect(store.names()).toEqual([CURRENT_SHELL_CACHE, UNRELATED_CACHE]);
    const snapshot = store.snapshot();
    expect(Object.keys(snapshot[CURRENT_SHELL_CACHE])).toEqual([absoluteUrl("/index.html")]);
    expect(snapshot[UNRELATED_CACHE]).toEqual({ [absoluteUrl("/unrelated.txt")]: "keep this" });
    expect(apiUrlsIn(snapshot)).toEqual([]);
  });

  it("claims clients only after the purge is finished", async () => {
    const store = new FakeCacheStorage();
    seedGenerations(store);
    const worker = startWorker(workerSource, store, makeNetwork({}));

    await worker.run("activate");

    expect(worker.fakeSelf.clients.claim).toHaveBeenCalledTimes(1);
    expect(worker.claimedWith).toEqual([[CURRENT_SHELL_CACHE, UNRELATED_CACHE]]);
  });

  it("still activates when one cache cannot be deleted", async () => {
    const store = new FakeCacheStorage();
    seedGenerations(store);
    store.failDeleteFor = LEGACY_API_CACHE;
    const worker = startWorker(workerSource, store, makeNetwork({}));

    await worker.run("activate");

    expect(worker.fakeSelf.clients.claim).toHaveBeenCalledTimes(1);
    expect(worker.warn).toHaveBeenCalled();
    expect(store.names()).not.toContain(OLDER_API_CACHE);
  });
});

describe("public/sw.js background sync and notifications", () => {
  it("tells open windows to flush queued play sessions", async () => {
    const client = makeClient();
    const worker = startWorker(workerSource, new FakeCacheStorage(), makeNetwork({}), [client]);

    await worker.run("sync", { tag: "sync-play-sessions" });
    await worker.run("sync", { tag: "another-tag" });

    expect(client.postMessage).toHaveBeenCalledTimes(1);
    expect(client.postMessage).toHaveBeenCalledWith({ type: "MGPL_SYNC_PLAY_SESSIONS" });
  });

  it("registers the sync tag when a page asks for it", () => {
    const worker = startWorker(workerSource, new FakeCacheStorage(), makeNetwork({}));

    worker.fire("message", { data: { type: "MGPL_REGISTER_SYNC" } });

    expect(worker.fakeSelf.registration.sync.register).toHaveBeenCalledWith("sync-play-sessions");
  });

  it("shows a push notification and focuses an open window on click", async () => {
    const client = makeClient();
    const worker = startWorker(workerSource, new FakeCacheStorage(), makeNetwork({}), [client]);

    await worker.run("push", {
      data: { json: () => ({ title: "Synthetic title", body: "Synthetic body" }) },
    });
    expect(worker.fakeSelf.registration.showNotification).toHaveBeenCalledWith(
      "Synthetic title",
      expect.objectContaining({ body: "Synthetic body" }),
    );

    const close = vi.fn();
    await worker.run("notificationclick", {
      notification: { close, data: { url: "/#/wishlist" } },
    });
    expect(close).toHaveBeenCalled();
    expect(client.navigate).toHaveBeenCalledWith("/#/wishlist");
    expect(client.focus).toHaveBeenCalled();
  });

  it("opens a new window on click when none is open", async () => {
    const worker = startWorker(workerSource, new FakeCacheStorage(), makeNetwork({}));

    await worker.run("notificationclick", { notification: { close: vi.fn(), data: null } });

    expect(worker.fakeSelf.clients.openWindow).toHaveBeenCalledWith("/#/wishlist");
  });
});

// ---------------------------------------------------------------------------
// Sign-out in public/auth.js
// ---------------------------------------------------------------------------

interface AuthApi {
  logout(): Promise<void>;
  getCurrentUser(): unknown;
}

interface AuthEvent {
  type: string;
  snapshot: Snapshot;
}

function startAuth(store: FakeCacheStorage, logoutFailure?: Error) {
  const events: AuthEvent[] = [];
  const warn = vi.fn();
  const container = { innerHTML: "" };
  const modalRoot = {
    classList: { contains: () => true, add: () => undefined, remove: () => undefined },
    querySelectorAll: () => [],
  };
  const documentStub = {
    readyState: "complete",
    getElementById: (id: string) => (id === "auth-controls" ? container : null),
    createElement: () => ({ innerHTML: "", firstElementChild: modalRoot }),
    body: { appendChild: vi.fn(), style: { overflow: "" } },
    addEventListener: vi.fn(),
    activeElement: null,
  };
  const windowStub: Record<string, unknown> = {
    location: { origin: ORIGIN, href: `${ORIGIN}/` },
    caches: store,
    dispatchEvent: (event: { type: string }) => {
      events.push({ type: event.type, snapshot: store.snapshot() });
      return true;
    },
  };

  class FakeCustomEvent {
    readonly type: string;
    readonly detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
  }

  const fetchMock = vi.fn<FetchFn>(async (input) => {
    const target = String(input);
    if (target === "/api/auth/logout") {
      if (logoutFailure) throw logoutFailure;
      return jsonResponse({ success: true });
    }
    if (target === "/api/auth/me") return jsonResponse({ user: PERSON_A.user });
    if (target === "/api/user/profile")
      return jsonResponse({ profile: { displayName: "Synthetic A" } });
    return jsonResponse({}, 404);
  });
  const indexedDb = { open: vi.fn(), deleteDatabase: vi.fn() };
  const storage = { clear: vi.fn(), removeItem: vi.fn(), setItem: vi.fn(), getItem: vi.fn() };

  vm.runInNewContext(
    authSource,
    {
      window: windowStub,
      document: documentStub,
      fetch: fetchMock,
      caches: store,
      indexedDB: indexedDb,
      localStorage: storage,
      CustomEvent: FakeCustomEvent,
      URL,
      console: { warn, error: vi.fn(), log: vi.fn() },
    },
    { filename: "auth-under-test.js" },
  );

  return {
    api: windowStub.__auth as AuthApi,
    events,
    warn,
    fetchMock,
    indexedDb,
    storage,
  };
}

function seedForLogout(store: FakeCacheStorage): void {
  const personal = JSON.stringify(PERSON_A);
  store.seed(LEGACY_API_CACHE, { "/api/state/export/me": personal, "/api/auth/me": personal });
  store.seed(OLDER_API_CACHE, { "/api/user/profile": personal });
  store.seed(CURRENT_SHELL_CACHE, {
    "/index.html": "shell page",
    "/API/state/export/me": personal,
  });
  store.seed(OLD_SHELL_CACHE, { "/API/auth/me": personal, "/app.js": "old script" });
  store.seed(UNRELATED_CACHE, { "/unrelated.txt": "keep this" });
}

describe("public/auth.js sign-out", () => {
  it("removes cached API data before the signed-out state is announced", async () => {
    const store = new FakeCacheStorage();
    const harness = startAuth(store);
    await waitUntil(() => harness.api.getCurrentUser() !== null);
    seedForLogout(store);

    await harness.api.logout();

    const logoutCall = harness.fetchMock.mock.calls.find(
      ([target]) => target === "/api/auth/logout",
    );
    expect(logoutCall?.[1]?.method).toBe("POST");
    const rehydrate = harness.events.find((event) => event.type === "mgpl:data-rehydrate");
    expect(rehydrate).toBeDefined();
    expect(Object.keys(rehydrate?.snapshot ?? {})).not.toContain(LEGACY_API_CACHE);
    expect(Object.keys(rehydrate?.snapshot ?? {})).not.toContain(OLDER_API_CACHE);
    expect(apiUrlsIn(rehydrate?.snapshot ?? {})).toEqual([]);
    expect(harness.api.getCurrentUser()).toBeNull();
  });

  it("still purges when the sign-out request cannot reach the server", async () => {
    const failure = new TypeError("Failed to fetch");
    const store = new FakeCacheStorage();
    const harness = startAuth(store, failure);
    await waitUntil(() => harness.api.getCurrentUser() !== null);
    seedForLogout(store);

    await harness.api.logout();

    expect(harness.warn.mock.calls.some((call) => call.includes(failure))).toBe(true);
    const rehydrate = harness.events.find((event) => event.type === "mgpl:data-rehydrate");
    expect(rehydrate).toBeDefined();
    expect(apiUrlsIn(rehydrate?.snapshot ?? {})).toEqual([]);
    expect(Object.keys(rehydrate?.snapshot ?? {})).not.toContain(LEGACY_API_CACHE);
    expect(harness.api.getCurrentUser()).toBeNull();
  });

  it("keeps unrelated caches, the app shell and local data", async () => {
    const store = new FakeCacheStorage();
    const harness = startAuth(store);
    await waitUntil(() => harness.api.getCurrentUser() !== null);
    seedForLogout(store);

    await harness.api.logout();

    // Names are sorted, so the older shell cache comes before the current one.
    expect(store.names()).toEqual([OLD_SHELL_CACHE, CURRENT_SHELL_CACHE, UNRELATED_CACHE]);
    const snapshot = store.snapshot();
    expect(Object.keys(snapshot[CURRENT_SHELL_CACHE])).toEqual([absoluteUrl("/index.html")]);
    expect(Object.keys(snapshot[OLD_SHELL_CACHE])).toEqual([absoluteUrl("/app.js")]);
    expect(Object.keys(snapshot[UNRELATED_CACHE])).toEqual([absoluteUrl("/unrelated.txt")]);
    expect(harness.indexedDb.open).not.toHaveBeenCalled();
    expect(harness.indexedDb.deleteDatabase).not.toHaveBeenCalled();
    expect(harness.storage.clear).not.toHaveBeenCalled();
    expect(harness.storage.removeItem).not.toHaveBeenCalled();
  });

  it("finishes signing out when the purge itself fails", async () => {
    const store = new FakeCacheStorage();
    const harness = startAuth(store);
    await waitUntil(() => harness.api.getCurrentUser() !== null);
    seedForLogout(store);
    store.failDeleteFor = LEGACY_API_CACHE;

    await harness.api.logout();

    expect(harness.warn).toHaveBeenCalled();
    expect(harness.events.some((event) => event.type === "mgpl:data-rehydrate")).toBe(true);
    expect(harness.api.getCurrentUser()).toBeNull();
  });
});
