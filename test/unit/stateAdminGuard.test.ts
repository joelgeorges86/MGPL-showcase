import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";

/*
 * AI-084 (#163) / #173: whole-database export and import under /api/state are
 * admin-only. The token role claim is checked first (zero database access for
 * anything that is not an admin-claim token); an admin-claim token then costs
 * exactly one AuthUsers role lookup bound to the token's own userId, so a
 * demoted or deleted admin is rejected on its next request with the same JWT.
 *
 * The database module is replaced by a synthetic emulator with a CLOSED
 * allowlist for this suite: the guard role lookup and the 33 explicit export
 * SELECT * statements of DATA_KEY_TO_TABLE. There is no users mutation surface
 * and no broad select-star fallback. Anything else is recorded in
 * unknownStatementAttempts and throws, and every request asserts that list is
 * empty even when a handler swallows the throw. No SQLite and no network. Real
 * SQL/driver behavior of the guard query is validated separately against a
 * real SQLite database.
 *
 * Limits: authorization is evaluated when the guard runs; a request that is
 * already executing is not revoked. There is no individual-token revocation, so
 * re-promoting an account revives an unexpired admin-claim JWT, and promotion
 * needs a fresh admin-claim JWT. Successful restore is not exercised (the
 * version 99 import 400 proves admission to the handler, nothing more). Routed
 * handler-entry and guard-next outcomes are inferred from the handler response
 * and handler database counters only; the exported guard is probed directly
 * (separate fixtures) for next(). The personal export reads are outside this
 * closed allowlist, so that route is checked only for not being behind the
 * admin guard.
 *
 * Oracle map (executed tests, not the prospective row counts): rows 43-48, 56,
 * 64-65 -> token-only denials; 49 -> export success test; 50, 59-61 -> import
 * admission and freshness sequence; 51-55 -> denial and fail-closed tests;
 * 57-58 -> public validate; direct probes -> exported-guard matrix.
 */

type AccountRow = { id: string; email: string; role: string };

const h = vi.hoisted(() => {
  const SENTINEL = "SYNTHETIC_DB_ERROR_SENTINEL_173";

  // The 33 entries of DATA_KEY_TO_TABLE in src/routes/state.ts, in handler order.
  const EXPORT_KEY_TABLE: Array<[string, string]> = [
    ["appDevices", "AppDevices"],
    ["fleet", "Devices"],
    ["deals", "AppDealsWishlist"],
    ["dealPriceHistory", "AppDealPriceHistory"],
    ["alerts", "AppPriceAlerts"],
    ["mods", "InstalledMods"],
    ["modCatalog", "Mods"],
    ["modVersions", "ModVersions"],
    ["modDependencies", "ModDependencies"],
    ["modLoadOrder", "ModLoadOrder"],
    ["hltb", "AppCompletionRoadmapCache"],
    ["tracking", "AppTracking"],
    ["tags", "AppGameTags"],
    ["notes", "AppGameNotes"],
    ["platformHandles", "AppPlatformHandles"],
    ["platformLinks", "AuthPlatformLinks"],
    ["wishlist", "AppWishlist"],
    ["retro", "AppRetroTracking"],
    ["games", "AppGames"],
    ["backlog", "AppBacklog"],
    ["playSessions", "AppPlaySessions"],
    ["devices", "catalog_devices"],
    ["deviceSpecs", "catalog_device_specs"],
    ["friendships", "AppFriendships"],
    ["builderComponents", "device_components"],
    ["builderBuilds", "device_builds"],
    ["builderRules", "compatibility_rules"],
    ["performanceProfiles", "game_performance_profiles"],
    ["deviceReviews", "device_reviews"],
    ["reviewVotes", "review_votes"],
    ["hardwarePriceAlerts", "hardware_price_history"],
    ["radar", "release_radar"],
    ["communityBenchmarks", "community_benchmarks"],
  ];
  const EXPORT_TABLES = EXPORT_KEY_TABLE.map(([, table]) => table);

  const store = {
    users: new Map<string, AccountRow>(),
    tables: {} as Record<string, unknown[]>,
    exportReads: [] as string[],
    guardLookups: 0,
    guardLookupIds: [] as unknown[],
    handlerDb: 0,
    totalDbAccess: 0,
    unknownStatementAttempts: [] as string[],
    dbDown: null as null | "get" | "prepare",
  };

  const makeRow = (id: string, role: string): AccountRow => ({
    id,
    email: id === "u1" ? "u@x.io" : "a@x.io",
    role,
  });
  const setStore = (roles: Record<string, string>) => {
    store.users.clear();
    for (const [id, role] of Object.entries(roles)) store.users.set(id, makeRow(id, role));
  };
  const setRole = (id: string, role: string) => {
    const row = store.users.get(id);
    if (!row) throw new Error(`no synthetic row ${id}`);
    store.users.set(id, { ...row, role });
  };
  const removeUser = (id: string) => {
    store.users.delete(id);
  };
  const resetCounters = () => {
    store.exportReads = [];
    store.guardLookups = 0;
    store.guardLookupIds = [];
    store.handlerDb = 0;
    store.totalDbAccess = 0;
    store.unknownStatementAttempts = [];
  };
  const reset = () => {
    resetCounters();
    store.dbDown = null;
    store.tables = Object.fromEntries(EXPORT_TABLES.map((table) => [table, []]));
    setStore({ a1: "admin", u1: "user" });
  };

  // Closed statement list. Normalization only folds case, whitespace and
  // identifier double quotes. The role read is the pinned minimal query with an
  // optional explicit admin predicate, recognized by structure, not bound id.
  const ROLE_READ = /^SELECT role FROM AuthUsers WHERE id\s*=\s*\?(?: AND role\s*=\s*'(admin)')?$/i;
  const EXPORT_READ = /^SELECT \* FROM (\w+)$/i;

  const normalize = (sql: string) => sql.replace(/"/g, "").replace(/\s+/g, " ").trim();
  const classify = (text: string) => {
    const role = ROLE_READ.exec(text);
    if (role) return { purpose: "roleRead", method: "get", m: role, table: "" };
    const exp = EXPORT_READ.exec(text);
    const table = exp
      ? EXPORT_TABLES.find((t) => t.toLowerCase() === exp[1].toLowerCase())
      : undefined;
    if (exp && table) return { purpose: "exportRead", method: "all", m: exp, table };
    return undefined;
  };
  const reject = (what: string): never => {
    store.unknownStatementAttempts.push(what);
    throw new Error(`mock db: unknown statement: ${what}`);
  };

  type Hit = NonNullable<ReturnType<typeof classify>>;
  const execute = (name: string, hit: Hit, text: string, params: unknown[]): unknown => {
    store.totalDbAccess++;
    if (hit.method !== name) return reject(`${name}() on: ${text}`);
    if (params.length !== (text.match(/\?/g) ?? []).length) {
      return reject(`${params.length} bound parameter(s) for: ${text}`);
    }
    if (hit.purpose === "roleRead") {
      store.guardLookups++;
      store.guardLookupIds.push(params[0]);
      if (store.dbDown === "get") throw new Error(`lookup failed: ${SENTINEL}`);
      const row = store.users.get(params[0] as string);
      if (!row) return undefined;
      const predicate = hit.m[1];
      if (predicate !== undefined && row.role !== predicate) return undefined;
      return { role: row.role };
    }
    store.handlerDb++;
    store.exportReads.push(hit.table);
    return structuredClone(store.tables[hit.table] ?? []);
  };

  const db = {
    prepare(sql: string) {
      store.totalDbAccess++;
      const text = normalize(sql);
      const hit = classify(text);
      if (!hit) return reject(text);
      if (hit.purpose === "roleRead" && store.dbDown === "prepare") {
        throw new Error(`prepare failed: ${SENTINEL}`);
      }
      return {
        get: (...params: unknown[]) => execute("get", hit, text, params),
        all: (...params: unknown[]) => execute("all", hit, text, params),
        run: (...params: unknown[]) => execute("run", hit, text, params),
      };
    },
  };

  const TOKENS: Record<string, unknown> = {
    "user-token": { userId: "u1", email: "u@x.io", role: "user" },
    "user-bad-missing": { email: "u@x.io", role: "user" },
    "admin-token": { userId: "a1", email: "a@x.io", role: "admin" },
    "admin-bad-missing": { email: "a@x.io", role: "admin" },
    "admin-bad-non-string": { userId: 123, role: "admin" },
    "admin-bad-empty": { userId: "", role: "admin" },
    "admin-spaced-id": { userId: " a1 ", role: "admin" },
    "role-Admin": { userId: "a1", role: "Admin" },
    "role-ADMIN": { userId: "a1", role: "ADMIN" },
    "role-trailing-space": { userId: "a1", role: "admin " },
    "role-leading-space": { userId: "a1", role: " admin" },
    "role-administrator": { userId: "a1", role: "administrator" },
    "role-staff": { userId: "a1", role: "staff" },
    "role-empty": { userId: "a1", role: "" },
    "role-missing": { userId: "a1" },
    "role-array": { userId: "a1", role: ["admin"] },
  };
  const verifyToken = (token: string) => {
    if (Object.prototype.hasOwnProperty.call(TOKENS, token)) return TOKENS[token];
    throw new Error("invalid token");
  };

  return {
    SENTINEL,
    EXPORT_KEY_TABLE,
    EXPORT_TABLES,
    store,
    db,
    verifyToken,
    setStore,
    setRole,
    removeUser,
    resetCounters,
    reset,
  };
});

vi.mock("../../src/db", () => ({ db: h.db }));
vi.mock("../../src/lib/auth", () => ({
  SESSION_COOKIE: "mgpl_session",
  verifyToken: h.verifyToken,
}));

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type FakeRes = {
  status(code: number): FakeRes;
  json(payload?: unknown): FakeRes;
  send(payload?: unknown): FakeRes;
  end(): FakeRes;
  setHeader(name: string, value: unknown): FakeRes;
};

type Captured = {
  status: number;
  body: unknown;
  headers: Record<string, string>;
  terminal: number;
  fallthrough: number;
  fallthroughError: unknown;
};

const newCaptured = (): Captured => ({
  status: 200,
  body: undefined,
  headers: {},
  terminal: 0,
  fallthrough: 0,
  fallthroughError: undefined,
});

// Terminal json/send/end calls are counted, never discarded, so a duplicate
// response shows up as terminal === 2 instead of being masked by the first.
function makeRes(captured: Captured): FakeRes {
  const res: FakeRes = {
    status(code) {
      captured.status = code;
      return res;
    },
    json(payload) {
      captured.body = payload;
      captured.terminal++;
      return res;
    },
    send(payload) {
      captured.body = payload;
      captured.terminal++;
      return res;
    },
    end() {
      captured.terminal++;
      return res;
    },
    setHeader(name, value) {
      captured.headers[name] = String(value);
      return res;
    },
  };
  return res;
}

const makeReq = (
  method: string,
  url: string,
  token?: string,
  body: Record<string, unknown> = {},
) => ({
  method,
  url,
  originalUrl: url,
  path: url,
  headers: token ? { authorization: `Bearer ${token}` } : {},
  body,
  cookies: {},
});

// One microtask turn and one event-loop turn, twice. This is a flush, not a
// delay: a missing response is still reported by the terminal-count assertion.
async function settle() {
  for (let i = 0; i < 2; i++) {
    await Promise.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

async function call(
  method: string,
  url: string,
  token?: string,
  body: Record<string, unknown> = {},
): Promise<Captured> {
  const { default: router } = await import("../../src/routes/state");
  const captured = newCaptured();
  (router as unknown as (rq: unknown, rs: unknown, nx: (err?: unknown) => void) => void)(
    makeReq(method, url, token, body),
    makeRes(captured),
    (err?: unknown) => {
      captured.fallthrough++;
      captured.fallthroughError = err;
    },
  );
  await settle();
  expect(captured.fallthrough, `${method} ${url} fell through or errored`).toBe(0);
  expect(captured.terminal, `${method} ${url} terminal responses`).toBe(1);
  expect(h.store.unknownStatementAttempts, `${method} ${url} unknown statements`).toEqual([]);
  return captured;
}

const snapshot = () =>
  structuredClone({ accounts: [...h.store.users.entries()], tables: h.store.tables });

type Observed = Captured & {
  lookups: number;
  lookupIds: unknown[];
  handlerDb: number;
  totalDbAccess: number;
  before: ReturnType<typeof snapshot>;
  after: ReturnType<typeof snapshot>;
};

// One routed request with per-request counter deltas and a before/after copy of
// the synthetic accounts and tables.
async function request(
  method: string,
  url: string,
  token?: string,
  body: Record<string, unknown> = {},
): Promise<Observed> {
  const start = {
    lookups: h.store.guardLookups,
    ids: h.store.guardLookupIds.length,
    handlerDb: h.store.handlerDb,
    total: h.store.totalDbAccess,
    rows: snapshot(),
  };
  const captured = await call(method, url, token, body);
  return {
    ...captured,
    lookups: h.store.guardLookups - start.lookups,
    lookupIds: h.store.guardLookupIds.slice(start.ids),
    handlerDb: h.store.handlerDb - start.handlerDb,
    totalDbAccess: h.store.totalDbAccess - start.total,
    before: start.rows,
    after: snapshot(),
  };
}

// Console capture: the guard must never log tokens, emails, rows or errors.
type LogSpy = { mock: { calls: unknown[][] }; mockRestore: () => void };
const LOG_METHODS = ["error", "warn", "log", "info", "debug"] as const;
let logSpies: LogSpy[] = [];
const describeArg = (arg: unknown) =>
  arg instanceof Error
    ? `${arg.name}: ${arg.message}\n${arg.stack ?? ""}`
    : typeof arg === "string"
      ? arg
      : String(JSON.stringify(arg));
const logged = () =>
  logSpies.flatMap((spy) => spy.mock.calls.map((a) => a.map(describeArg).join(" ")));

const STORES = {
  admin: { a1: "admin", u1: "user" },
  demoted: { a1: "user", u1: "user" },
  deleted: { u1: "user" },
  promoted: { a1: "admin", u1: "admin" },
} as const;
const useStore = (name: keyof typeof STORES) => h.setStore(STORES[name]);

const UNAUTHORIZED = { error: "Unauthorized" };
const FORBIDDEN = { error: "Only an admin can export or import the whole database." };
const GENERIC_500 = { error: "Internal server error" };

const SNAPSHOT = { version: 1, data: { fleet: [] } };
const ALL_DATA_KEYS = h.EXPORT_KEY_TABLE.map(([key]) => key);

type Route = [method: string, url: string, body: Record<string, unknown>];
const PROTECTED: Route[] = [
  ["GET", "/export", {}],
  ["POST", "/import", SNAPSHOT],
  ["POST", "/import", { version: 99 }],
];

function expectNoDb(r: Observed, label: string) {
  expect(r.totalDbAccess, `${label} totalDbAccess`).toBe(0);
  expect(r.lookups, `${label} lookups`).toBe(0);
  expect(r.handlerDb, `${label} handlerDb`).toBe(0);
  expect(r.after, `${label} state unchanged`).toEqual(r.before);
}

// Denied after exactly one actor-bound lookup: no handler statement, no mutation.
function expectDenied(r: Observed, label: string) {
  expect(r.status, label).toBe(403);
  expect(r.body, label).toEqual(FORBIDDEN);
  expect(r.lookups, `${label} lookups`).toBe(1);
  expect(r.lookupIds, `${label} bound id`).toEqual(["a1"]);
  expect(r.handlerDb, `${label} handlerDb`).toBe(0);
  expect(r.after, `${label} state unchanged`).toEqual(r.before);
}

describe("/api/state admin guard (AI-084, #173)", () => {
  // Load the router once, with a generous limit, before the timed tests: a cold
  // import of the route and its dependencies can take several seconds on a
  // loaded machine. The tests re-import it after vi.resetModules(), which is
  // then fast because the transform is cached.
  beforeAll(async () => {
    await import("../../src/routes/state");
  }, 60_000);

  beforeEach(() => {
    h.reset();
    vi.resetModules();
    logSpies = LOG_METHODS.map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
  });

  afterEach(() => {
    for (const spy of logSpies) spy.mockRestore();
  });

  describe("token-only denials never touch the database and run before the handlers", () => {
    it.each([
      { label: "no session", token: undefined },
      { label: "a forged token", token: "forged-token" },
    ])("answers 401 for $label on export and import", async ({ token }) => {
      for (const [method, url, body] of PROTECTED) {
        const r = await request(method, url, token, body);
        expect(r.status, `${method} ${url}`).toBe(401);
        expect(r.body).toEqual(UNAUTHORIZED);
        expectNoDb(r, `${method} ${url}`);
      }
    });

    it("answers 403 with the clear message for a user token even while that account row is admin", async () => {
      useStore("promoted");
      for (const [method, url, body] of PROTECTED) {
        const r = await request(method, url, "user-token", body);
        expect(r.status, `${method} ${url}`).toBe(403);
        expect(r.body).toEqual(FORBIDDEN);
        expectNoDb(r, `${method} ${url}`);
      }
    });

    it("keeps a user token at 403 after the account is promoted in the map", async () => {
      const before = await request("GET", "/export", "user-token");
      expect(before.status).toBe(403);
      h.setRole("u1", "admin");
      const after = await request("GET", "/export", "user-token");
      expect(after.status).toBe(403);
      expectNoDb(after, "promoted after the token was issued");
      expect(h.store.totalDbAccess).toBe(0);
    });

    it.each([
      "role-Admin",
      "role-ADMIN",
      "role-trailing-space",
      "role-leading-space",
      "role-administrator",
      "role-staff",
      "role-empty",
      "role-missing",
      "role-array",
    ])(
      "answers 403 for exact-role variant token %s even though the row is admin",
      async (token) => {
        useStore("admin");
        for (const [method, url, body] of PROTECTED) {
          const r = await request(method, url, token, body);
          expect(r.status, `${token} ${method} ${url}`).toBe(403);
          expect(r.body).toEqual(FORBIDDEN);
          expectNoDb(r, `${token} ${method} ${url}`);
        }
      },
    );

    it.each(["admin-bad-missing", "admin-bad-non-string", "admin-bad-empty"])(
      "answers 401 for admin-claim token %s with a malformed userId",
      async (token) => {
        for (const [method, url, body] of PROTECTED) {
          const r = await request(method, url, token, body);
          expect(r.status, `${token} ${method} ${url}`).toBe(401);
          expect(r.body).toEqual(UNAUTHORIZED);
          expectNoDb(r, `${token} ${method} ${url}`);
        }
      },
    );

    it.each([
      ["HEAD", "/export"],
      ["GET", "/export/"],
    ])(
      "applies the same guard to %s %s (automatic HEAD and trailing slash)",
      async (method, url) => {
        const anonymous = await request(method, url);
        expect(anonymous.status).toBe(401);
        expectNoDb(anonymous, `anonymous ${method} ${url}`);

        useStore("demoted");
        const demoted = await request(method, url, "admin-token");
        expectDenied(demoted, `demoted ${method} ${url}`);
      },
    );
  });

  describe("current-account lookup", () => {
    it("binds the original opaque id unchanged (no trimming or normalization)", async () => {
      h.setStore({ " a1 ": "admin" });
      const admitted = await request("POST", "/import", "admin-spaced-id", { version: 99 });
      expect(admitted.status).toBe(400);
      expect(admitted.lookupIds).toEqual([" a1 "]);

      useStore("admin");
      const trimmedRowOnly = await request("POST", "/import", "admin-spaced-id", { version: 99 });
      expect(trimmedRowOnly.status).toBe(403);
      expect(trimmedRowOnly.lookupIds).toEqual([" a1 "]);
      expect(trimmedRowOnly.handlerDb).toBe(0);
    });

    it.each(["Admin", "ADMIN", "admin ", " admin", "administrator", "user", ""])(
      "answers 403 when the current role is %j (only the exact string admin passes)",
      async (role) => {
        h.setStore({ a1: role, u1: "user" });
        for (const [method, url, body] of PROTECTED) {
          const r = await request(method, url, "admin-token", body);
          expectDenied(r, `${method} ${url}`);
        }
      },
    );

    it.each(["demoted", "deleted"] as const)(
      "rejects a still-signed admin JWT on export and import when the account is %s",
      async (store) => {
        useStore(store);
        for (const [method, url, body] of PROTECTED) {
          const r = await request(method, url, "admin-token", body);
          expectDenied(r, `${store} ${method} ${url}`);
        }
      },
    );
  });

  describe("fail-closed lookup errors", () => {
    it.each(["get", "prepare"] as const)(
      "answers one sanitized 500 when the lookup %s throws, with no handler, no mutation and no logging",
      async (mode) => {
        h.store.dbDown = mode;
        for (const [method, url, body] of PROTECTED) {
          const r = await request(method, url, "admin-token", body);
          expect(r.status, `${method} ${url}`).toBe(500);
          expect(r.body).toEqual(GENERIC_500);
          expect(JSON.stringify(r.body)).not.toContain(h.SENTINEL);
          expect(r.lookups).toBe(mode === "get" ? 1 : 0);
          expect(r.lookupIds).toEqual(mode === "get" ? ["a1"] : []);
          expect(r.handlerDb).toBe(0);
          expect(r.totalDbAccess).toBe(mode === "get" ? 2 : 1);
          expect(r.after).toEqual(r.before);
        }
        expect(h.store.exportReads).toEqual([]);
        expect(logged()).toEqual([]);
        expect(logged().join("\n")).not.toContain(h.SENTINEL);
      },
    );
  });

  describe("current admins are admitted", () => {
    it("GET /export returns the real snapshot shape and download headers after one actor lookup", async () => {
      h.store.tables.Devices = [{ deviceId: "d1", deviceName: "Synthetic Rig" }];
      h.store.tables.AppGameTags = [{ userId: "u1", gameId: "g1", tagName: "co-op" }];

      const r = await request("GET", "/export", "admin-token");
      expect(r.status).toBe(200);
      expect(r.lookups).toBe(1);
      expect(r.lookupIds).toEqual(["a1"]);
      // Exactly the 33 explicit table reads, in handler order, nothing else.
      expect(h.store.exportReads).toEqual(h.EXPORT_TABLES);
      expect(h.EXPORT_TABLES).toHaveLength(33);
      expect(r.handlerDb).toBe(33);

      expect(r.headers["Content-Type"]).toBe("application/json");
      expect(r.headers["Content-Disposition"]).toMatch(
        /^attachment; filename="mgpl-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json"$/,
      );

      const body = r.body as {
        version: number;
        exportedAt: string;
        data: Record<string, unknown[]>;
      };
      expect(Object.keys(body)).toEqual(["version", "exportedAt", "data"]);
      expect(body.version).toBe(1);
      expect(new Date(body.exportedAt).toISOString()).toBe(body.exportedAt);
      expect(Object.keys(body.data)).toEqual(ALL_DATA_KEYS);
      expect(body.data.fleet).toEqual([{ deviceId: "d1", deviceName: "Synthetic Rig" }]);
      expect(body.data.tags).toEqual([{ userId: "u1", gameId: "g1", tagName: "co-op" }]);
      for (const key of ALL_DATA_KEYS.filter((k) => k !== "fleet" && k !== "tags")) {
        expect(body.data[key], key).toEqual([]);
      }
      expect(r.after).toEqual(r.before);
    });

    it("POST /import with version 99 reaches the handler body: 400 from the handler with no statement", async () => {
      const r = await request("POST", "/import", "admin-token", { version: 99 });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({
        success: false,
        error: 'Unsupported snapshot version "99". Expected version 1.',
      });
      expect(r.lookups).toBe(1);
      expect(r.lookupIds).toEqual(["a1"]);
      expect(r.handlerDb).toBe(0);
      expect(r.after).toEqual(r.before);
    });
  });

  describe("same module and same JWT across account changes", () => {
    it("import admin 400 -> demoted 403 -> deleted 403 with cumulative lookups 1, 2, 3", async () => {
      const first = await request("POST", "/import", "admin-token", { version: 99 });
      expect(first.status).toBe(400);
      expect(h.store.guardLookups).toBe(1);

      h.setRole("a1", "user");
      expectDenied(await request("POST", "/import", "admin-token", { version: 99 }), "demoted");
      expect(h.store.guardLookups).toBe(2);

      h.removeUser("a1");
      expectDenied(await request("POST", "/import", "admin-token", { version: 99 }), "deleted");
      expect(h.store.guardLookups).toBe(3);

      expect(h.store.guardLookupIds).toEqual(["a1", "a1", "a1"]);
      expect(h.store.handlerDb).toBe(0);
    });

    it("export 200 -> demoted 403 -> deleted 403, then re-promotion revives the unexpired JWT", async () => {
      const first = await request("GET", "/export", "admin-token");
      expect(first.status).toBe(200);
      expect(first.handlerDb).toBe(33);

      h.setRole("a1", "user");
      expectDenied(await request("GET", "/export", "admin-token"), "demoted");
      h.removeUser("a1");
      expectDenied(await request("GET", "/export", "admin-token"), "deleted");
      expect(h.store.guardLookups).toBe(3);
      expect(h.store.handlerDb).toBe(33);

      // Existence and role only: this is not per-token revocation.
      h.setStore({ a1: "admin", u1: "user" });
      const revived = await request("GET", "/export", "admin-token");
      expect(revived.status).toBe(200);
      expect(h.store.guardLookups).toBe(4);
    });
  });

  describe("unchanged public and signed-in routes", () => {
    it("keeps POST /validate open: it validates the payload and reads no table", async () => {
      // A complete snapshot: every key of DATA_KEY_TO_TABLE, each an empty array.
      const valid = { version: 1, data: Object.fromEntries(ALL_DATA_KEYS.map((k) => [k, []])) };
      expect(ALL_DATA_KEYS).toHaveLength(33);
      const ok = await request("POST", "/validate", undefined, valid);
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({
        valid: true,
        version: 1,
        exportedAt: null,
        summary: Object.fromEntries(ALL_DATA_KEYS.map((k) => [k, 0])),
      });
      expectNoDb(ok, "valid snapshot");

      const bad = await request("POST", "/validate", undefined, { version: 99, data: {} });
      expect(bad.status).toBe(400);
      expect(bad.body).toMatchObject({ valid: false });
      expect((bad.body as { errors: string[] }).errors[0]).toMatch(
        /Unsupported snapshot version "99"/,
      );
      expectNoDb(bad, "bad version");
    });

    it.each(["user-bad-missing", "admin-bad-missing"])(
      "keeps GET /export/me behind requireAuth only: token %s reaches the handler, not the admin guard",
      async (token) => {
        // The closed allowlist has no personal-export reads, so a token without a
        // userId is used: the handler itself answers 401 before any statement,
        // which a 403 or a role lookup from requireAdmin would contradict.
        const r = await request("GET", "/export/me", token);
        expect(r.status).toBe(401);
        expect(r.body).toEqual(UNAUTHORIZED);
        expectNoDb(r, `/export/me ${token}`);
      },
    );

    it("answers 401 for GET /export/me without a session", async () => {
      const r = await request("GET", "/export/me");
      expect(r.status).toBe(401);
      expectNoDb(r, "/export/me anonymous");
    });
  });

  // The exported guard is called directly with a spy next(). These fixtures and
  // counters are separate from the routed tests above.
  describe("exported requireAdmin direct probes", () => {
    const PROBES: Array<{
      name: string;
      token?: string;
      store: keyof typeof STORES;
      dbDown?: "get";
      status?: number;
      body?: unknown;
      next: number;
      lookups: number;
      noDb?: boolean;
    }> = [
      {
        name: "no token",
        store: "admin",
        status: 401,
        body: UNAUTHORIZED,
        next: 0,
        lookups: 0,
        noDb: true,
      },
      {
        name: "forged token",
        token: "forged-token",
        store: "admin",
        status: 401,
        body: UNAUTHORIZED,
        next: 0,
        lookups: 0,
        noDb: true,
      },
      {
        name: "user token with admin row",
        token: "user-token",
        store: "promoted",
        status: 403,
        body: FORBIDDEN,
        next: 0,
        lookups: 0,
        noDb: true,
      },
      {
        name: "missing userId",
        token: "admin-bad-missing",
        store: "admin",
        status: 401,
        body: UNAUTHORIZED,
        next: 0,
        lookups: 0,
        noDb: true,
      },
      {
        name: "non-string userId",
        token: "admin-bad-non-string",
        store: "admin",
        status: 401,
        body: UNAUTHORIZED,
        next: 0,
        lookups: 0,
        noDb: true,
      },
      {
        name: "empty userId",
        token: "admin-bad-empty",
        store: "admin",
        status: 401,
        body: UNAUTHORIZED,
        next: 0,
        lookups: 0,
        noDb: true,
      },
      { name: "valid admin", token: "admin-token", store: "admin", next: 1, lookups: 1 },
      {
        name: "demoted admin",
        token: "admin-token",
        store: "demoted",
        status: 403,
        body: FORBIDDEN,
        next: 0,
        lookups: 1,
      },
      {
        name: "deleted admin",
        token: "admin-token",
        store: "deleted",
        status: 403,
        body: FORBIDDEN,
        next: 0,
        lookups: 1,
      },
      {
        name: "lookup throws",
        token: "admin-token",
        store: "admin",
        dbDown: "get",
        status: 500,
        body: GENERIC_500,
        next: 0,
        lookups: 1,
      },
    ];

    async function probe(token: string | undefined, probeDelta: { next?: () => void } = {}) {
      const { requireAdmin } = await import("../../src/routes/state");
      const spyNext = vi.fn(probeDelta.next);
      const captured = newCaptured();
      requireAdmin(makeReq("GET", "/export", token) as never, makeRes(captured) as never, spyNext);
      await settle();
      return { spyNext, captured };
    }

    it.each(PROBES)("$name", async (p) => {
      useStore(p.store);
      h.store.dbDown = p.dbDown ?? null;
      const { spyNext, captured } = await probe(p.token);

      expect(spyNext).toHaveBeenCalledTimes(p.next);
      expect(captured.terminal).toBe(p.next === 1 ? 0 : 1);
      if (p.status !== undefined) {
        expect(captured.status).toBe(p.status);
        expect(captured.body).toEqual(p.body);
      }
      expect(h.store.guardLookups).toBe(p.lookups);
      expect(h.store.guardLookupIds).toEqual(p.lookups ? ["a1"] : []);
      expect(h.store.handlerDb).toBe(0);
      if (p.noDb) expect(h.store.totalDbAccess).toBe(0);
      expect(h.store.unknownStatementAttempts).toEqual([]);
      expect(logged()).toEqual([]);
    });

    it("calls next() outside the lookup catch (a failing downstream is never turned into the guard 500)", async () => {
      useStore("admin");
      const { spyNext, captured } = await probe("admin-token", {
        next: () => {
          throw new Error("downstream failure");
        },
      });
      expect(spyNext).toHaveBeenCalledTimes(1);
      expect(h.store.guardLookups).toBe(1);
      expect(captured.status).not.toBe(500);
      expect(captured.body).not.toEqual(GENERIC_500);
    });
  });

  // Concrete classifier, projection and allowlist mistakes the emulator must catch.
  describe("mock database emulator self-checks", () => {
    const ROLE_SQL = "SELECT role FROM AuthUsers WHERE id = ?";
    const get = (sql: string, ...params: unknown[]) => h.db.prepare(sql).get(...params);
    const all = (sql: string, ...params: unknown[]) => h.db.prepare(sql).all(...params);

    it("recognizes the role read by structure in any spelling and records bound ids independently", () => {
      expect(get(ROLE_SQL, "a1")).toEqual({ role: "admin" });
      expect(
        get(
          `select ROLE
            from "AuthUsers"
           where id=?`,
          "u1",
        ),
      ).toEqual({ role: "user" });
      expect(get(ROLE_SQL, "nobody")).toBeUndefined();
      expect(h.store.guardLookups).toBe(3);
      // A lookup bound to the wrong id is visible, never silently reclassified.
      expect(h.store.guardLookupIds).toEqual(["a1", "u1", "nobody"]);
      expect(h.store.guardLookupIds).not.toEqual(["a1"]);
      expect(h.store.handlerDb).toBe(0);
    });

    it("evaluates the optional admin predicate against the row and projects only role", () => {
      const sql = `${ROLE_SQL} AND role = 'admin'`;
      expect(Object.keys(get(sql, "a1") as object)).toEqual(["role"]);
      h.setRole("a1", "user");
      expect(get(sql, "a1")).toBeUndefined();
      expect(get(ROLE_SQL, "a1")).toEqual({ role: "user" });
    });

    it("permits only the 33 explicit export tables and returns copies", () => {
      h.store.tables.Devices = [{ deviceId: "d1" }];
      for (const table of h.EXPORT_TABLES) {
        expect(Array.isArray(all(`SELECT * FROM "${table}"`)), table).toBe(true);
      }
      expect(h.store.exportReads).toEqual(h.EXPORT_TABLES);
      expect(h.store.handlerDb).toBe(33);
      expect(h.store.guardLookups).toBe(0);

      const rows = all('SELECT * FROM "Devices"') as Array<Record<string, unknown>>;
      rows[0].deviceId = "tampered";
      expect(h.store.tables.Devices).toEqual([{ deviceId: "d1" }]);
    });

    it.each([
      "SELECT * FROM AuthUsers",
      'SELECT * FROM "Devices" WHERE deviceId = 1',
      'SELECT * FROM "NotATable"',
      "SELECT 1",
      "SELECT role FROM AuthUsers WHERE id = ? LIMIT 1",
      "SELECT role, id FROM AuthUsers WHERE id = ?",
      "SELECT id FROM AuthUsers WHERE email = ?",
      "UPDATE AuthUsers SET role = ? WHERE id = ?",
      "DELETE FROM AuthUsers WHERE id = ?",
      'INSERT INTO "Devices" (deviceId) VALUES (?)',
    ])("rejects %s loudly and records it as unknown", (sql) => {
      expect(() => h.db.prepare(sql)).toThrow(/unknown statement/);
      expect(h.store.unknownStatementAttempts).toHaveLength(1);
      expect(h.store.guardLookups).toBe(0);
      expect(h.store.handlerDb).toBe(0);
    });

    it("rejects the wrong execution method and the wrong parameter count", () => {
      expect(() => h.db.prepare(ROLE_SQL).all("a1")).toThrow(/unknown statement/);
      expect(() => h.db.prepare(ROLE_SQL).get()).toThrow(/unknown statement/);
      expect(() => h.db.prepare('SELECT * FROM "Devices"').get()).toThrow(/unknown statement/);
      expect(h.store.unknownStatementAttempts).toHaveLength(3);
      expect(h.store.guardLookups).toBe(0);
    });

    it("counts prepare as database access before any execution", () => {
      h.db.prepare(ROLE_SQL);
      expect(h.store.totalDbAccess).toBe(1);
      expect(h.store.guardLookups).toBe(0);
    });
  });
});
