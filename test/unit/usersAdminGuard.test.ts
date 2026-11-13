import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";

/*
 * AI-084 (#163) / #173: /api/users account administration is admin-only. The
 * token role claim is checked first (zero database access for anything that is
 * not an admin-claim token); an admin-claim token then costs exactly one
 * AuthUsers role lookup bound to the token's own userId, so a demoted or
 * deleted admin is rejected on its next request with the same JWT.
 *
 * The database module is replaced by a synthetic, stateful emulator (one
 * id-keyed AuthUsers map shared by the guard and the handlers). It recognizes a
 * CLOSED set of statements by structure (case, whitespace and identifier quotes
 * normalized only); anything else is recorded in unknownStatementAttempts and
 * throws, and every request asserts that list is empty even when a handler
 * swallows the throw. No SQLite and no network. Real SQL/driver behavior of the
 * guard query is validated separately against a real SQLite database.
 *
 * Limits: authorization is evaluated when the guard runs; a request that is
 * already executing is not revoked. There is no individual-token revocation, so
 * re-promoting an account revives an unexpired admin-claim JWT, and promotion
 * needs a fresh admin-claim JWT. Routed handler-entry and guard-next outcomes
 * are inferred from the handler response and handler database counters only;
 * the exported guard is probed directly (separate fixtures) for next().
 *
 * Oracle map (executed tests, not the prospective row counts): rows 1-8, 62-63
 * -> 401 test; 9-13 -> user-token test; 32-34 -> malformed userId; 14-17, 66-67
 * -> admin success tests; 18, 23 -> actor-vs-target; 19-31 -> denial matrix;
 * 35, 71 -> fail-closed; 36-42 -> DELETE /me and self-delete sequences; 68-70 ->
 * freshness sequence; direct probes -> exported-guard matrix.
 */

type UserRow = {
  id: string;
  email: string;
  passwordHash: string;
  displayName: string | null;
  role: string;
  createdAt: string;
  updatedAt: string;
};

const h = vi.hoisted(() => {
  const SEED_TIME = "2026-01-01 00:00:00";
  const NOW = "2026-02-02 12:00:00"; // what CURRENT_TIMESTAMP evaluates to in the emulator
  const SENTINEL = "SYNTHETIC_DB_ERROR_SENTINEL_173";

  const store = {
    users: new Map<string, UserRow>(),
    guardLookups: 0,
    guardLookupIds: [] as unknown[],
    handlerDb: 0,
    totalDbAccess: 0,
    unknownStatementAttempts: [] as string[],
    dbDown: null as null | "get" | "prepare",
  };

  const USER_COLS: Array<keyof UserRow> = ["id", "email", "displayName", "createdAt", "updatedAt"];
  const FULL_COLS: Array<keyof UserRow> = [
    "id",
    "email",
    "passwordHash",
    "displayName",
    "createdAt",
    "updatedAt",
  ];
  const SETTABLE: Record<string, keyof UserRow> = {
    email: "email",
    passwordhash: "passwordHash",
    displayname: "displayName",
  };

  const pick = (row: UserRow, cols: Array<keyof UserRow>) =>
    Object.fromEntries(cols.map((c) => [c, row[c]]));

  const makeRow = (id: string, role: string): UserRow => ({
    id,
    email: id === "u1" ? "u@x.io" : "a@x.io",
    passwordHash: `synthetic-hash-${id}`,
    displayName: id === "u1" ? "User One" : "Admin One",
    role,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME,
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
    store.guardLookups = 0;
    store.guardLookupIds = [];
    store.handlerDb = 0;
    store.totalDbAccess = 0;
    store.unknownStatementAttempts = [];
  };
  const reset = () => {
    resetCounters();
    store.dbDown = null;
    setStore({ a1: "admin", u1: "user" });
  };

  // Closed statement list. Normalization (below) only folds case, whitespace and
  // identifier double quotes; the role read is the pinned minimal query with an
  // optional explicit admin predicate, recognized by structure, not by bound id.
  const SHAPES: Array<{ purpose: string; method: "get" | "all" | "run"; re: RegExp }> = [
    {
      purpose: "roleRead",
      method: "get",
      re: /^SELECT role FROM AuthUsers WHERE id\s*=\s*\?(?: AND role\s*=\s*'(admin)')?$/i,
    },
    { purpose: "idRead", method: "get", re: /^SELECT id FROM AuthUsers WHERE id\s*=\s*\?$/i },
    { purpose: "emailRead", method: "get", re: /^SELECT id FROM AuthUsers WHERE email\s*=\s*\?$/i },
    {
      purpose: "listRead",
      method: "all",
      re: /^SELECT id, email, displayName, createdAt, updatedAt FROM AuthUsers$/i,
    },
    {
      purpose: "singleRead",
      method: "get",
      re: /^SELECT id, email, displayName, createdAt, updatedAt FROM AuthUsers WHERE id\s*=\s*\?$/i,
    },
    {
      purpose: "fullRead",
      method: "get",
      re: /^SELECT id, email, passwordHash, displayName, createdAt, updatedAt FROM AuthUsers WHERE id\s*=\s*\?$/i,
    },
    {
      purpose: "insert",
      method: "run",
      re: /^INSERT INTO AuthUsers \(id, email, passwordHash, displayName, role, createdAt, updatedAt\) VALUES \(\?, \?, \?, \?, 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP\)$/i,
    },
    {
      purpose: "update",
      method: "run",
      re: /^UPDATE AuthUsers SET ((?:email|passwordHash|displayName)\s*=\s*\?(?:, (?:email|passwordHash|displayName)\s*=\s*\?)*), updatedAt = CURRENT_TIMESTAMP WHERE id\s*=\s*\?$/i,
    },
    { purpose: "delete", method: "run", re: /^DELETE FROM AuthUsers WHERE id\s*=\s*\?$/i },
  ];

  const normalize = (sql: string) => sql.replace(/"/g, "").replace(/\s+/g, " ").trim();
  const classify = (text: string) => {
    for (const shape of SHAPES) {
      const m = shape.re.exec(text);
      if (m) return { shape, m };
    }
    return undefined;
  };
  const reject = (what: string): never => {
    store.unknownStatementAttempts.push(what);
    throw new Error(`mock db: unknown statement: ${what}`);
  };

  type Hit = NonNullable<ReturnType<typeof classify>>;
  const execute = (name: string, hit: Hit, text: string, params: unknown[]): unknown => {
    store.totalDbAccess++;
    if (hit.shape.method !== name) return reject(`${name}() on: ${text}`);
    if (params.length !== (text.match(/\?/g) ?? []).length) {
      return reject(`${params.length} bound parameter(s) for: ${text}`);
    }
    const purpose = hit.shape.purpose;
    if (purpose === "roleRead") {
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
    switch (purpose) {
      case "idRead": {
        const row = store.users.get(params[0] as string);
        return row ? { id: row.id } : undefined;
      }
      case "emailRead": {
        const row = [...store.users.values()].find((r) => r.email === params[0]);
        return row ? { id: row.id } : undefined;
      }
      case "listRead":
        return [...store.users.values()].map((r) => pick(r, USER_COLS));
      case "singleRead": {
        const row = store.users.get(params[0] as string);
        return row ? pick(row, USER_COLS) : undefined;
      }
      case "fullRead": {
        const row = store.users.get(params[0] as string);
        return row ? pick(row, FULL_COLS) : undefined;
      }
      case "insert": {
        const [id, email, passwordHash, displayName] = params as [
          string,
          string,
          string,
          string | null,
        ];
        store.users.set(id, {
          id,
          email,
          passwordHash,
          displayName,
          role: "user",
          createdAt: NOW,
          updatedAt: NOW,
        });
        return { changes: 1 };
      }
      case "update": {
        const columns = hit.m[1]
          .split(", ")
          .map((assignment) => SETTABLE[assignment.replace(/\s*=\s*\?$/, "").toLowerCase()]);
        const id = params[params.length - 1] as string;
        const row = store.users.get(id);
        if (!row) return { changes: 0 };
        const next: Record<string, unknown> = { ...row, updatedAt: NOW };
        columns.forEach((column, i) => {
          next[column] = params[i];
        });
        store.users.set(id, next as UserRow);
        return { changes: 1 };
      }
      case "delete":
        return { changes: store.users.delete(params[0] as string) ? 1 : 0 };
      default:
        return reject(`unhandled purpose ${purpose}`);
    }
  };

  const db = {
    prepare(sql: string) {
      store.totalDbAccess++;
      const text = normalize(sql);
      const hit = classify(text);
      if (!hit) return reject(text);
      if (hit.shape.purpose === "roleRead" && store.dbDown === "prepare") {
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
    SEED_TIME,
    NOW,
    SENTINEL,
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
  hashPassword: async () => "synthetic-hash-new",
  clearSessionCookie: () => undefined,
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
  cookie(): FakeRes;
  clearCookie(): FakeRes;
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
    cookie() {
      return res;
    },
    clearCookie() {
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
  const { default: router } = await import("../../src/routes/users");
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

const snapshot = () => structuredClone([...h.store.users.entries()]);

type Observed = Captured & {
  lookups: number;
  lookupIds: unknown[];
  handlerDb: number;
  totalDbAccess: number;
  before: ReturnType<typeof snapshot>;
  after: ReturnType<typeof snapshot>;
};

// One routed request with per-request counter deltas and a before/after map copy.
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
  targetAbsent: { a1: "admin" },
  actorDemotedTargetAdmin: { a1: "user", u1: "admin" },
  selfAbsent: { u1: "user" },
} as const;
const useStore = (name: keyof typeof STORES) => h.setStore(STORES[name]);

const UNAUTHORIZED = { error: "Unauthorized" };
const FORBIDDEN = { error: "Forbidden" };
const GENERIC_500 = { error: "Internal server error" };
const VALID_POST = { email: "new@x.io", password: "password123" };
const VALID_PUT = { name: "Updated Name" };
const INVALID_PUT = { password: "short" };

type Route = [method: string, url: string, body: Record<string, unknown>];
// Every protected route with a body that passes its validator...
const VALID_ROUTES: Route[] = [
  ["GET", "/", {}],
  ["GET", "/u1", {}],
  ["POST", "/", VALID_POST],
  ["PUT", "/u1", VALID_PUT],
  ["DELETE", "/u1", {}],
];
// ...and the genuinely invalid bodies that guard ordering must keep hidden.
const INVALID_ROUTES: Route[] = [
  ["POST", "/", {}],
  ["PUT", "/u1", INVALID_PUT],
];
const ALL_ROUTES: Route[] = [...VALID_ROUTES, ...INVALID_ROUTES];

const A1_DTO = {
  id: "a1",
  email: "a@x.io",
  displayName: "Admin One",
  createdAt: h.SEED_TIME,
  updatedAt: h.SEED_TIME,
};
const U1_DTO = {
  id: "u1",
  email: "u@x.io",
  displayName: "User One",
  createdAt: h.SEED_TIME,
  updatedAt: h.SEED_TIME,
};

function expectNoDb(r: Observed, label: string) {
  expect(r.totalDbAccess, `${label} totalDbAccess`).toBe(0);
  expect(r.lookups, `${label} lookups`).toBe(0);
  expect(r.handlerDb, `${label} handlerDb`).toBe(0);
  expect(r.after, `${label} map unchanged`).toEqual(r.before);
}

// Denied after exactly one actor-bound lookup: no handler statement, no mutation.
function expectDenied(r: Observed, label: string) {
  expect(r.status, label).toBe(403);
  expect(r.body, label).toEqual(FORBIDDEN);
  expect(r.lookups, `${label} lookups`).toBe(1);
  expect(r.lookupIds, `${label} bound id`).toEqual(["a1"]);
  expect(r.handlerDb, `${label} handlerDb`).toBe(0);
  expect(r.after, `${label} map unchanged`).toEqual(r.before);
}

describe("/api/users admin guard (AI-084, #173)", () => {
  // Load the router once, with a generous limit, before the timed tests: a cold
  // import of the route and its dependencies can take several seconds on a
  // loaded machine. The tests re-import it after vi.resetModules(), which is
  // then fast because the transform is cached.
  beforeAll(async () => {
    await import("../../src/routes/users");
  }, 60_000);

  beforeEach(() => {
    h.reset();
    vi.resetModules();
    logSpies = LOG_METHODS.map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
  });

  afterEach(() => {
    for (const spy of logSpies) spy.mockRestore();
  });

  describe("token-only denials never touch the database and run before validators", () => {
    it.each([
      { label: "no session", token: undefined },
      { label: "a forged token", token: "forged-token" },
    ])("answers 401 for $label on every protected route", async ({ token }) => {
      for (const [method, url, body] of ALL_ROUTES) {
        const r = await request(method, url, token, body);
        expect(r.status, `${method} ${url}`).toBe(401);
        expect(r.body).toEqual(UNAUTHORIZED);
        expectNoDb(r, `${method} ${url}`);
      }
    });

    it("answers 403 for a user token even while that account row is admin (promotion needs a fresh JWT)", async () => {
      useStore("promoted");
      for (const [method, url, body] of ALL_ROUTES) {
        const r = await request(method, url, "user-token", body);
        expect(r.status, `${method} ${url}`).toBe(403);
        expect(r.body).toEqual(FORBIDDEN);
        expectNoDb(r, `${method} ${url}`);
      }
    });

    it("keeps a user token at 403 after the account is promoted in the map", async () => {
      const before = await request("GET", "/", "user-token");
      expect(before.status).toBe(403);
      h.setRole("u1", "admin");
      const after = await request("GET", "/", "user-token");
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
        for (const [method, url, body] of ALL_ROUTES) {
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
        for (const [method, url, body] of ALL_ROUTES) {
          const r = await request(method, url, token, body);
          expect(r.status, `${token} ${method} ${url}`).toBe(401);
          expect(r.body).toEqual(UNAUTHORIZED);
          expectNoDb(r, `${token} ${method} ${url}`);
        }
      },
    );

    it.each([
      ["HEAD", "/"],
      ["GET", "/u1/"],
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
      const admitted = await request("GET", "/", "admin-spaced-id");
      expect(admitted.status).toBe(200);
      expect(admitted.lookupIds).toEqual([" a1 "]);

      useStore("admin");
      const trimmedRowOnly = await request("GET", "/", "admin-spaced-id");
      expect(trimmedRowOnly.status).toBe(403);
      expect(trimmedRowOnly.lookupIds).toEqual([" a1 "]);
      expect(trimmedRowOnly.handlerDb).toBe(0);
    });

    it("binds the authenticated actor, never the URL target (target absent, actor admin)", async () => {
      useStore("targetAbsent");
      const r = await request("GET", "/u1", "admin-token");
      expect(r.status).toBe(404);
      expect(r.body).toEqual({ error: "User not found" });
      expect(r.lookups).toBe(1);
      expect(r.lookupIds).toEqual(["a1"]);
      expect(r.handlerDb).toBeGreaterThan(0);
    });

    it("binds the authenticated actor, never the URL target (actor demoted, target admin)", async () => {
      useStore("actorDemotedTargetAdmin");
      const r = await request("GET", "/u1", "admin-token");
      expectDenied(r, "GET /u1");
    });

    it("an admin deleting another account leaves the actor row and binds the actor id", async () => {
      const r = await request("DELETE", "/u1", "admin-token");
      expect(r.status).toBe(204);
      expect(r.lookupIds).toEqual(["a1"]);
      expect(r.after.map(([id]) => id)).toEqual(["a1"]);
    });

    it.each(["Admin", "ADMIN", "admin ", " admin", "administrator", "user", ""])(
      "answers 403 when the current role is %j (only the exact string admin passes)",
      async (role) => {
        h.setStore({ a1: role, u1: "user" });
        for (const [method, url, body] of ALL_ROUTES) {
          const r = await request(method, url, "admin-token", body);
          expectDenied(r, `${method} ${url}`);
        }
      },
    );

    it.each(["demoted", "deleted", "actorDemotedTargetAdmin"] as const)(
      "rejects a still-signed admin JWT on every protected route when the account is %s",
      async (store) => {
        useStore(store);
        for (const [method, url, body] of ALL_ROUTES) {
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
        for (const [method, url, body] of ALL_ROUTES) {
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
        expect(logged()).toEqual([]);
        expect(logged().join("\n")).not.toContain(h.SENTINEL);
      },
    );
  });

  describe("current admins are admitted", () => {
    it("GET / lists the exact USER_SELECT DTOs after one actor lookup", async () => {
      const r = await request("GET", "/", "admin-token");
      expect(r.status).toBe(200);
      expect(r.body).toEqual([A1_DTO, U1_DTO]);
      expect(r.lookups).toBe(1);
      expect(r.lookupIds).toEqual(["a1"]);
      expect(r.handlerDb).toBeGreaterThan(0);
    });

    it("GET /:id returns the exact USER_SELECT DTO", async () => {
      const r = await request("GET", "/u1", "admin-token");
      expect(r.status).toBe(200);
      expect(r.body).toEqual(U1_DTO);
      expect(r.lookupIds).toEqual(["a1"]);
    });

    it("POST / creates a user (201) without role or passwordHash on the wire", async () => {
      const r = await request("POST", "/", "admin-token", VALID_POST);
      expect(r.status).toBe(201);
      const created = r.after.map(([id]) => id).filter((id) => id !== "a1" && id !== "u1");
      expect(created).toHaveLength(1);
      expect(r.body).toEqual({
        id: created[0],
        email: "new@x.io",
        displayName: null,
        createdAt: h.NOW,
        updatedAt: h.NOW,
      });
      expect(r.body).not.toHaveProperty("passwordHash");
      expect(r.body).not.toHaveProperty("role");
      expect(h.store.users.get(created[0])).toMatchObject({
        role: "user",
        passwordHash: "synthetic-hash-new",
      });
      expect(r.lookupIds).toEqual(["a1"]);
      expect(r.handlerDb).toBeGreaterThan(0);
    });

    it("PUT /:id updates the user (200) and rewrites only the supplied column", async () => {
      const r = await request("PUT", "/u1", "admin-token", VALID_PUT);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ...U1_DTO, displayName: "Updated Name", updatedAt: h.NOW });
      expect(r.body).not.toHaveProperty("passwordHash");
      expect(h.store.users.get("u1")).toMatchObject({
        displayName: "Updated Name",
        role: "user",
        passwordHash: "synthetic-hash-u1",
        email: "u@x.io",
      });
      expect(r.lookupIds).toEqual(["a1"]);
    });

    it("DELETE /:id removes the target (204) and leaves the admin", async () => {
      const r = await request("DELETE", "/u1", "admin-token");
      expect(r.status).toBe(204);
      expect(r.body).toBeUndefined();
      expect(h.store.users.has("u1")).toBe(false);
      expect(h.store.users.has("a1")).toBe(true);
    });

    it("admits validators after the guard: invalid bodies answer 400 with no handler statement", async () => {
      const put = await request("PUT", "/u1", "admin-token", INVALID_PUT);
      expect(put.status).toBe(400);
      expect(put.body).toEqual({ error: "Password must be at least 8 characters when provided" });
      expect(put.lookups).toBe(1);
      expect(put.handlerDb).toBe(0);

      const post = await request("POST", "/", "admin-token", {});
      expect(post.status).toBe(400);
      expect(post.body).toEqual({ error: "Invalid or missing email" });
      expect(post.lookups).toBe(1);
      expect(post.handlerDb).toBe(0);
    });
  });

  describe("same module and same JWT across account changes", () => {
    it("admin 200 -> demoted 403 -> deleted 403 with cumulative lookups 1, 2, 3", async () => {
      const first = await request("GET", "/", "admin-token");
      expect(first.status).toBe(200);
      expect(first.body).toEqual([A1_DTO, U1_DTO]);
      expect(h.store.guardLookups).toBe(1);
      const handlerAfterFirst = h.store.handlerDb;
      expect(handlerAfterFirst).toBeGreaterThan(0);

      h.setRole("a1", "user");
      expectDenied(await request("GET", "/", "admin-token"), "demoted");
      expect(h.store.guardLookups).toBe(2);

      h.removeUser("a1");
      expectDenied(await request("GET", "/", "admin-token"), "deleted");
      expect(h.store.guardLookups).toBe(3);

      expect(h.store.guardLookupIds).toEqual(["a1", "a1", "a1"]);
      expect(h.store.handlerDb).toBe(handlerAfterFirst);
    });

    it("re-promotion revives an unexpired admin JWT (existence and role only, not per-token revocation)", async () => {
      expect((await request("GET", "/", "admin-token")).status).toBe(200);
      h.setRole("a1", "user");
      expectDenied(await request("GET", "/", "admin-token"), "demoted");
      h.setRole("a1", "admin");
      const revived = await request("GET", "/", "admin-token");
      expect(revived.status).toBe(200);
      expect(h.store.guardLookups).toBe(3);
    });

    it("admin DELETE /:id on its own id: 204, then the same JWT is 403", async () => {
      const erased = await request("DELETE", "/a1", "admin-token");
      expect(erased.status).toBe(204);
      expect(h.store.users.has("a1")).toBe(false);
      expectDenied(await request("GET", "/", "admin-token"), "after self-delete");
      expect(h.store.guardLookupIds).toEqual(["a1", "a1"]);
    });
  });

  describe("self-service DELETE /me is unchanged (requireAuth only)", () => {
    it("lets a user token erase itself with the quoted AuthUsers statements and no role lookup", async () => {
      const r = await request("DELETE", "/me", "user-token");
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ success: true });
      expect(r.lookups).toBe(0);
      expect(r.handlerDb).toBeGreaterThan(0);
      expect(h.store.users.has("u1")).toBe(false);

      // The erased user token is still a non-admin token: 403 with zero database access.
      const later = await request("GET", "/", "user-token");
      expect(later.status).toBe(403);
      expectNoDb(later, "erased user token");
    });

    it("lets an admin token erase itself, then the same JWT is 403", async () => {
      const r = await request("DELETE", "/me", "admin-token");
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ success: true });
      expect(r.lookups).toBe(0);
      expect(h.store.users.has("a1")).toBe(false);

      expectDenied(await request("GET", "/", "admin-token"), "after /me erase");
    });

    it("still answers 404 for a token whose row is already gone", async () => {
      useStore("selfAbsent");
      const r = await request("DELETE", "/me", "admin-token");
      expect(r.status).toBe(404);
      expect(r.body).toEqual({ error: "User not found" });
      expect(r.lookups).toBe(0);
      expect(r.handlerDb).toBe(1);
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
      const { requireAdmin } = await import("../../src/routes/users");
      const spyNext = vi.fn(probeDelta.next);
      const captured = newCaptured();
      requireAdmin(makeReq("GET", "/", token) as never, makeRes(captured) as never, spyNext);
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

  // Concrete classifier, projection and mutation mistakes the emulator must catch.
  describe("mock database emulator self-checks", () => {
    const ROLE_SQL = "SELECT role FROM AuthUsers WHERE id = ?";
    const LIST_SQL = "SELECT id, email, displayName, createdAt, updatedAt FROM AuthUsers";
    const SINGLE_SQL = `${LIST_SQL} WHERE id = ?`;
    const FULL_SQL =
      "SELECT id, email, passwordHash, displayName, createdAt, updatedAt FROM AuthUsers WHERE id = ?";
    const get = (sql: string, ...params: unknown[]) => h.db.prepare(sql).get(...params);
    const all = (sql: string, ...params: unknown[]) =>
      h.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    const run = (sql: string, ...params: unknown[]) => h.db.prepare(sql).run(...params);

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

    it("evaluates the optional admin predicate against the row", () => {
      const sql = `${ROLE_SQL} AND role = 'admin'`;
      expect(get(sql, "a1")).toEqual({ role: "admin" });
      h.setRole("a1", "user");
      expect(get(sql, "a1")).toBeUndefined();
      expect(get(ROLE_SQL, "a1")).toEqual({ role: "user" });
    });

    it("projects exactly the selected columns", () => {
      expect(Object.keys(get(ROLE_SQL, "a1") as object)).toEqual(["role"]);
      expect(Object.keys(get('SELECT id FROM "AuthUsers" WHERE id = ?', "a1") as object)).toEqual([
        "id",
      ]);
      expect(
        Object.keys(get("SELECT id FROM AuthUsers WHERE email = ?", "u@x.io") as object),
      ).toEqual(["id"]);
      expect(get("SELECT id FROM AuthUsers WHERE email = ?", "nobody@x.io")).toBeUndefined();
      expect(Object.keys(all(LIST_SQL)[0])).toEqual([
        "id",
        "email",
        "displayName",
        "createdAt",
        "updatedAt",
      ]);
      expect(Object.keys(get(SINGLE_SQL, "u1") as object)).toEqual([
        "id",
        "email",
        "displayName",
        "createdAt",
        "updatedAt",
      ]);
      expect(Object.keys(get(FULL_SQL, "u1") as object)).toEqual([
        "id",
        "email",
        "passwordHash",
        "displayName",
        "createdAt",
        "updatedAt",
      ]);
    });

    it("mutates the shared map for INSERT, dynamic UPDATE and DELETE only as written", () => {
      run(
        `INSERT INTO AuthUsers (id, email, passwordHash, displayName, role, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        "c1",
        "n@x.io",
        "hash-n",
        null,
      );
      expect(h.store.users.get("c1")).toMatchObject({
        role: "user",
        createdAt: h.NOW,
        updatedAt: h.NOW,
        displayName: null,
      });

      expect(
        run(
          "UPDATE AuthUsers SET email = ?, displayName = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?",
          "e@x.io",
          "E",
          "u1",
        ),
      ).toEqual({ changes: 1 });
      expect(h.store.users.get("u1")).toMatchObject({
        email: "e@x.io",
        displayName: "E",
        passwordHash: "synthetic-hash-u1",
        role: "user",
        updatedAt: h.NOW,
      });

      expect(run('DELETE FROM "AuthUsers" WHERE id = ?', "c1")).toEqual({ changes: 1 });
      expect(run('DELETE FROM "AuthUsers" WHERE id = ?', "c1")).toEqual({ changes: 0 });
      expect(h.store.users.has("c1")).toBe(false);
      // One INSERT, one UPDATE and two DELETEs.
      expect(h.store.handlerDb).toBe(4);
      expect(h.store.guardLookups).toBe(0);
    });

    it.each([
      "SELECT * FROM AuthUsers WHERE id = ?",
      "SELECT 1",
      "SELECT role FROM AuthUsers WHERE id = ? LIMIT 1",
      "SELECT role, id FROM AuthUsers WHERE id = ?",
      "SELECT role FROM AuthUsers",
      "UPDATE AuthUsers SET role = ? WHERE id = ?",
      "UPDATE AuthUsers SET role = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?",
      "DELETE FROM AuthUsers",
    ])("rejects %s loudly and records it as unknown", (sql) => {
      expect(() => h.db.prepare(sql)).toThrow(/unknown statement/);
      expect(h.store.unknownStatementAttempts).toHaveLength(1);
      expect(h.store.guardLookups).toBe(0);
      expect(h.store.handlerDb).toBe(0);
    });

    it("rejects the wrong execution method and the wrong parameter count", () => {
      expect(() => h.db.prepare(ROLE_SQL).all("a1")).toThrow(/unknown statement/);
      expect(() => h.db.prepare(ROLE_SQL).get()).toThrow(/unknown statement/);
      expect(() => h.db.prepare(LIST_SQL).get()).toThrow(/unknown statement/);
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
