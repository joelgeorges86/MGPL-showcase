import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import type { NextFunction, Request, Response } from "express";

/*
 * S1-171: actual src/index.ts wiring and per-request parser entry.
 *
 * src/index.ts is imported for real (its startup sequence is unchanged). Every
 * side-effect module is replaced by an explicit, closed mock: dotenv, Sentry,
 * external mocks, the sync scheduler, shutdown handlers, db handles, the
 * integration monitor, the database and token verification, and every router
 * that is not part of this change. The state and observability routers and
 * the auth / error / cache / fallback middleware are the REAL source.
 *
 * The product's app.listen(port, "0.0.0.0", cb) call is intercepted at the
 * http.Server.prototype.listen seam: the call arguments are recorded (so the
 * production call is still asserted) and the server is bound to 127.0.0.1 on
 * an ephemeral port instead. 0.0.0.0 is never bound.
 *
 * requestBodyLimits is mocked with a wrapper that imports the real module and
 * returns the same pre-built express.json instances, each wrapped in a function
 * that records every per-request entry and then delegates to the real
 * middleware. Real inflate / limit / parse / error behavior is preserved, and
 * identity bodies are counted exactly like gzip bodies. zlib.createGunzip is a
 * secondary signal only.
 *
 * Disclosure: closed mocks prove wiring, order and parser non-invocation. They
 * do not prove real SQLite or network semantics, and a successful restore is
 * not exercised here (the admitted /import cases stop at the handler's own
 * version check; the real restore is covered by the E2E suites). 2 MiB is a
 * chosen finite request contract, not a proved largest legitimate body.
 */

const h = vi.hoisted(() => {
  type ParserKind = "normal" | "snapshot";
  const COOKIE_NAME = "mgpl_session";
  const ROLE_SQL = "SELECT role FROM AuthUsers WHERE id = ?";

  const TOKENS: Record<string, { userId: string; email?: string; role: string }> = {
    "admin-token": { userId: "a1", email: "a@x.io", role: "admin" },
    "user-token": { userId: "u1", email: "u@x.io", role: "user" },
  };

  const s = {
    startup: [] as string[],
    shutdownArg: undefined as unknown,
    parserEntries: [] as Array<{ kind: ParserKind; method: string; url: string }>,
    recordCalls: [] as Array<[string, string]>,
    libraryCalls: 0,
    users: new Map<string, string>(),
    lookupFails: false,
    prepareCount: 0,
    roleLookupIds: [] as unknown[],
    unknownStatements: [] as string[],
  };

  const setDefaultAccounts = () => {
    s.users.clear();
    s.users.set("a1", "admin");
    s.users.set("u1", "user");
    s.lookupFails = false;
  };
  const resetRequestState = () => {
    s.parserEntries = [];
    s.recordCalls = [];
    s.libraryCalls = 0;
    s.roleLookupIds = [];
    s.prepareCount = 0;
  };
  const resetAll = () => {
    resetRequestState();
    s.unknownStatements = [];
    setDefaultAccounts();
  };

  // Closed database stub: only the guard role re-read is permitted. Any other
  // operation is recorded (even if a handler swallows the throw) and denied.
  const deny = (what: string): never => {
    s.unknownStatements.push(what);
    throw new Error(`closed db stub: unexpected operation: ${what}`);
  };
  const db = {
    prepare(sql: string) {
      s.prepareCount++;
      const text = sql.replace(/\s+/g, " ").trim();
      if (text !== ROLE_SQL) return deny(text);
      return {
        get: (...params: unknown[]) => {
          s.roleLookupIds.push(params[0]);
          if (s.lookupFails) throw new Error("synthetic lookup failure");
          const role = s.users.get(params[0] as string);
          return role === undefined ? undefined : { role };
        },
        all: () => deny(`all() on: ${text}`),
        run: () => deny(`run() on: ${text}`),
      };
    },
    transaction: () => deny("transaction"),
  };

  const verifyToken = (token: string) => {
    if (Object.prototype.hasOwnProperty.call(TOKENS, token)) return TOKENS[token];
    throw new Error("invalid token");
  };

  return {
    COOKIE_NAME,
    s,
    resetRequestState,
    resetAll,
    db,
    verifyToken,
    pass: () => (_req: unknown, _res: unknown, next: () => void) => next(),
    noop: () => undefined,
    dotenvConfig: () => {
      s.startup.push("dotenv.config");
      return {};
    },
    initSentry: () => {
      s.startup.push("initSentry");
    },
    captureSentryException: () => undefined,
    installExternalMocks: () => {
      s.startup.push("installExternalMocks");
    },
    initSyncScheduler: () => {
      s.startup.push("initSyncScheduler");
    },
    installShutdownHandlers: (arg: unknown) => {
      s.startup.push("installShutdownHandlers");
      s.shutdownArg = arg;
    },
    recordIntegrationEvent: (key: string, event: string) => {
      s.recordCalls.push([key, event]);
      return true;
    },
  };
});

// --- closed side-effect mocks -------------------------------------------------
vi.mock("dotenv", () => ({ default: { config: h.dotenvConfig }, config: h.dotenvConfig }));
vi.mock("../../src/observability/sentry", () => ({
  initSentry: h.initSentry,
  captureSentryException: h.captureSentryException,
}));
vi.mock("../../src/services/externalMocks", () => ({
  installExternalMocks: h.installExternalMocks,
}));
vi.mock("../../src/services/scheduler", () => ({ initSyncScheduler: h.initSyncScheduler }));
vi.mock("../../src/lib/shutdown", () => ({
  installShutdownHandlers: h.installShutdownHandlers,
}));
vi.mock("../../src/lib/dbHandles", () => ({
  closeAllDatabases: h.noop,
  shortenBusyTimeouts: h.noop,
}));
vi.mock("../../src/services/integrationMonitor", () => ({
  getIntegrationHealth: () => ({}),
  renderIntegrationMetricsText: () => "",
  recordIntegrationEvent: h.recordIntegrationEvent,
  INTEGRATION_KEYS: ["steam", "dpm"],
  INTEGRATION_EVENTS: ["success", "failure"],
}));
vi.mock("../../src/db", () => ({ db: h.db }));
vi.mock("../../src/lib/auth", () => ({
  SESSION_COOKIE: "mgpl_session",
  verifyToken: h.verifyToken,
}));

// --- per-request counter around the real exported parser instances ------------
vi.mock("../../src/middleware/requestBodyLimits", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/middleware/requestBodyLimits")>();
  const counted = (kind: "normal" | "snapshot", real: typeof actual.normalBodyParser) =>
    function countedBodyParser(req: Request, res: Response, next: NextFunction) {
      h.s.parserEntries.push({ kind, method: req.method, url: req.originalUrl });
      return real(req, res, next);
    };
  return {
    ...actual,
    normalBodyParser: counted("normal", actual.normalBodyParser),
    snapshotBodyParser: counted("snapshot", actual.snapshotBodyParser),
  };
});

// --- the library router keeps real requireAuth and records handler entry ------
vi.mock("../../src/routes/library", async () => {
  const express = (await import("express")).default;
  const { requireAuth } = await import("../../src/middleware/auth");
  const router = express.Router();
  router.post("/import", requireAuth, (_req: Request, res: Response) => {
    h.s.libraryCalls++;
    res.json({ ok: true });
  });
  return { default: router };
});

// --- unrelated routers: closed pass-through stubs -----------------------------
vi.mock("../../src/routes/auth", () => ({ default: h.pass() }));
vi.mock("../../src/routes/user", () => ({ default: h.pass() }));
vi.mock("../../src/routes/oauth", () => ({ default: h.pass() }));
vi.mock("../../src/routes/health", () => ({ default: h.pass() }));
vi.mock("../../src/routes/dpm", () => ({ default: h.pass() }));
vi.mock("../../src/routes/games", () => ({ default: h.pass() }));
vi.mock("../../src/routes/quickMatch", () => ({ default: h.pass() }));
vi.mock("../../src/routes/dlcAudit", () => ({ default: h.pass() }));
vi.mock("../../src/routes/tracking", () => ({ default: h.pass() }));
vi.mock("../../src/routes/users", () => ({ default: h.pass() }));
vi.mock("../../src/routes/enrich", () => ({ default: h.pass() }));
vi.mock("../../src/routes/giveaways", () => ({ default: h.pass() }));
vi.mock("../../src/routes/fleet", () => ({ default: h.pass() }));
vi.mock("../../src/routes/compatibility", () => ({ default: h.pass() }));
vi.mock("../../src/routes/sync", () => ({ default: h.pass() }));
vi.mock("../../src/routes/profileSync", () => ({ default: h.pass() }));
vi.mock("../../src/routes/recommend", () => ({ default: h.pass() }));
vi.mock("../../src/routes/compare", () => ({ default: h.pass() }));
vi.mock("../../src/routes/deals", () => ({ default: h.pass() }));
vi.mock("../../src/routes/dealArbitrage", () => ({ default: h.pass() }));
vi.mock("../../src/routes/wishlist", () => ({ default: h.pass() }));
vi.mock("../../src/routes/alerts", () => ({ default: h.pass() }));
vi.mock("../../src/routes/platforms", () => ({ default: h.pass() }));
vi.mock("../../src/routes/hardware", () => ({ default: h.pass() }));
vi.mock("../../src/routes/recommender", () => ({ default: h.pass() }));
vi.mock("../../src/routes/mods", () => ({ default: h.pass() }));
vi.mock("../../src/routes/hltb", () => ({ default: h.pass() }));
vi.mock("../../src/routes/deviceCatalog", () => ({ default: h.pass() }));
vi.mock("../../src/routes/devicePricing", () => ({ default: h.pass() }));
vi.mock("../../src/routes/deviceReviews", () => ({ default: h.pass() }));
vi.mock("../../src/routes/devices", () => ({ default: h.pass() }));
vi.mock("../../src/routes/hardwareExplorer", () => ({ default: h.pass() }));
vi.mock("../../src/routes/analytics", () => ({ default: h.pass() }));
vi.mock("../../src/routes/dashboard", () => ({ default: h.pass() }));
vi.mock("../../src/routes/tags", () => ({ default: h.pass() }));
vi.mock("../../src/routes/notes", () => ({ default: h.pass() }));
vi.mock("../../src/routes/retro", () => ({ default: h.pass() }));
vi.mock("../../src/routes/mock", () => ({ default: h.pass() }));
vi.mock("../../src/routes/discovery", () => ({ default: h.pass() }));
vi.mock("../../src/routes/profileDashboard", () => ({ default: h.pass() }));
vi.mock("../../src/routes/protonDb", () => ({ default: h.pass() }));
vi.mock("../../src/routes/backlog", () => ({ default: h.pass() }));
vi.mock("../../src/routes/social", () => ({ default: h.pass() }));
vi.mock("../../src/routes/friends", () => ({ default: h.pass() }));
vi.mock("../../src/routes/builder", () => ({ default: h.pass() }));
vi.mock("../../src/routes/performance", () => ({ default: h.pass() }));
vi.mock("../../src/middleware/hostScan", () => ({ default: h.pass() }));

// ------------------------------------------------------------------------------
// Boot harness
// ------------------------------------------------------------------------------

interface Layer {
  name: string;
  handle: unknown;
  regexp: RegExp;
  route?: {
    path: string;
    methods: Record<string, boolean>;
    stack: Array<{ handle: unknown }>;
  };
}

interface Booted {
  server: http.Server;
  port: number;
  address: AddressInfo;
  agent: http.Agent;
  stack: Layer[];
  listenCalls: unknown[][];
  startup: string[];
  shutdownArg: unknown;
  close: () => Promise<void>;
}

type ListenFn = (this: http.Server, ...args: unknown[]) => http.Server;

let current: Booted;

async function bootApp(rateLimitMax: string): Promise<Booted> {
  h.resetAll();
  h.s.startup.length = 0;
  h.s.shutdownArg = undefined;

  const savedLimit = process.env.RATE_LIMIT_MAX;
  process.env.RATE_LIMIT_MAX = rateLimitMax;
  vi.resetModules();

  const proto = http.Server.prototype as unknown as { listen: ListenFn };
  const hadOwnListen = Object.prototype.hasOwnProperty.call(proto, "listen");
  const inheritedListen = proto.listen;
  const listenCalls: unknown[][] = [];
  const capture: { server?: http.Server } = {};
  let onListening!: () => void;
  const listening = new Promise<void>((resolve) => {
    onListening = resolve;
  });

  // Never bind the product's public listener: record the production call, then
  // bind loopback on an ephemeral port instead.
  proto.listen = function patchedListen(this: http.Server, ...args: unknown[]): http.Server {
    if (capture.server !== undefined) return inheritedListen.apply(this, args);
    capture.server = this;
    listenCalls.push(args);
    h.s.startup.push("listen");
    const callback = args.find((arg) => typeof arg === "function");
    const result = inheritedListen.call(this, 0, "127.0.0.1", callback);
    this.once("listening", onListening);
    return result;
  };

  try {
    await import("../../src/index");
    if (capture.server === undefined) throw new Error("src/index.ts never called listen");
    await listening;
  } finally {
    if (hadOwnListen) proto.listen = inheritedListen;
    else Reflect.deleteProperty(proto, "listen");
    if (savedLimit === undefined) delete process.env.RATE_LIMIT_MAX;
    else process.env.RATE_LIMIT_MAX = savedLimit;
  }

  const server = capture.server;
  const address = server.address() as AddressInfo;
  const app = server.listeners("request")[0] as unknown as { _router: { stack: Layer[] } };
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

  return {
    server,
    port: address.port,
    address,
    agent,
    stack: app._router.stack,
    listenCalls,
    startup: [...h.s.startup],
    shutdownArg: h.s.shutdownArg,
    close: async () => {
      agent.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;

  json: any;
}

function send(
  method: string,
  path: string,
  options: { body?: Buffer; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const ctx = current;
  const headers: Record<string, string> = { ...options.headers };
  if (options.body) {
    if (headers["content-type"] === undefined) headers["content-type"] = "application/json";
    headers["content-length"] = String(options.body.length);
  }
  return new Promise<Reply>((resolve, reject) => {
    let reply: Reply | undefined;
    const req = http.request(
      { host: "127.0.0.1", port: ctx.port, path, method, agent: ctx.agent, headers },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (chunk: Buffer) => parts.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(parts).toString("utf8");
          let json: unknown;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          reply = { status: res.statusCode ?? 0, headers: res.headers, text, json };
          resolve(reply);
        });
      },
    );
    req.on("error", (err) => {
      if (!reply) reject(err);
    });
    if (options.body) req.end(options.body);
    else req.end();
  });
}

// ------------------------------------------------------------------------------
// Fixtures (synthetic only)
// ------------------------------------------------------------------------------

const MIB = 1024 * 1024;
const LARGE = 3 * MIB;
const NO_STORE = "private, no-store";
const UNAUTHORIZED = { error: "Unauthorized" };
const FORBIDDEN = { error: "Only an admin can export or import the whole database." };
const GENERIC_500 = { error: "Internal server error" };

function padded(prefix: string, suffix: string, total: number): Buffer {
  const pad = total - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
  const body = Buffer.concat([Buffer.from(prefix), Buffer.alloc(pad, 0x78), Buffer.from(suffix)]);
  expect(body.length).toBe(total);
  return body;
}

// Handler-entry marker: version 99 is answered by the state handler itself.
const snapshotLarge = () => padded('{"version":99,"pad":"', '"}', LARGE);
const ordinaryLarge = () => padded('{"pad":"', '"}', LARGE);
const ordinarySmall = () => Buffer.from('{"pad":"ok"}');
// Unterminated string: malformed if it were ever parsed.
const malformedLarge = () => padded('{"pad":"', "", LARGE);
const validSnapshotLarge = () =>
  padded(
    '{"version":1,"data":{"fleet":[],"deals":[],"alerts":[],"mods":[],"hltb":[],"tags":[],"notes":[],"tracking":[{"GameID":"synthetic-game","Notes":"',
    '"}]}}',
    LARGE,
  );

const GZIP = { "content-encoding": "gzip" };
const gz = (body: Buffer) => zlib.gzipSync(body);

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}
function cookie(token: string): Record<string, string> {
  return { cookie: `${h.COOKIE_NAME}=${token}` };
}

const kinds = () => h.s.parserEntries.map((entry) => entry.kind);
const expectNoStore = (reply: Reply) => expect(reply.headers["cache-control"]).toBe(NO_STORE);

const isRateLimiter = (fn: unknown): boolean =>
  typeof fn === "function" && typeof (fn as { resetKey?: unknown }).resetKey === "function";

function routeHandles(router: { stack: Layer[] }, path: string, method: string): unknown[] {
  const layer = router.stack.find(
    (l) => l.route?.path === path && l.route.methods[method] === true,
  );
  if (!layer?.route) throw new Error(`no ${method} ${path} route in router`);
  return layer.route.stack.map((entry) => entry.handle);
}

// ------------------------------------------------------------------------------
// File-level hooks
// ------------------------------------------------------------------------------

let gunzipSpy: MockInstance<typeof zlib.createGunzip>;
let inflateSpy: MockInstance<typeof zlib.createInflate>;
let consoleSpies: Array<{ mockRestore: () => void }> = [];

beforeAll(() => {
  gunzipSpy = vi.spyOn(zlib, "createGunzip");
  inflateSpy = vi.spyOn(zlib, "createInflate");
  consoleSpies = (["log", "error", "warn"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => undefined),
  );
});

afterAll(() => {
  gunzipSpy.mockRestore();
  inflateSpy.mockRestore();
  for (const spy of consoleSpies) spy.mockRestore();
});

beforeEach(() => {
  h.resetAll();
  gunzipSpy.mockClear();
  inflateSpy.mockClear();
});

afterEach(() => {
  // Deny-and-record: an unexpected SQL operation fails the test even if a
  // handler swallowed the throw.
  expect(h.s.unknownStatements).toEqual([]);
});

// ------------------------------------------------------------------------------
// Wiring, order and per-request parser entry (RATE_LIMIT_MAX high enough)
// ------------------------------------------------------------------------------

describe("request middleware wiring and order (actual src/index.ts, closed mocks)", () => {
  beforeAll(async () => {
    current = await bootApp("1000");
  }, 60_000);

  afterAll(async () => {
    await current.close();
  });

  describe("startup and registration order", () => {
    it("keeps the production startup sequence and substitutes only the bind address", () => {
      expect(current.startup).toEqual([
        "dotenv.config",
        "initSentry",
        "installExternalMocks",
        "listen",
        "installShutdownHandlers",
        "initSyncScheduler",
      ]);
      expect(current.shutdownArg).toMatchObject({ server: current.server });
      const [listenPort, listenHost, listenCallback] = current.listenCalls[0];
      expect(listenPort).toBe(process.env.PORT ? Number(process.env.PORT) : 4000);
      expect(listenHost).toBe("0.0.0.0");
      expect(typeof listenCallback).toBe("function");
      expect(current.address.address).toBe("127.0.0.1");
    });

    it("registers cache policy, cors, cookies, limiter, state router and the normal parser in the accepted order", async () => {
      const state = await import("../../src/routes/state");
      const observability = await import("../../src/routes/observability");
      const limits = await import("../../src/middleware/requestBodyLimits");
      const cachePolicy = await import("../../src/middleware/apiCachePolicy");
      const fallback = await import("../../src/middleware/fallbackRenderer");
      const stack = current.stack;
      const at = (predicate: (layer: Layer) => boolean) => stack.findIndex(predicate);

      // The global /api limiter also matches /api/sync/x, so the distinct sync
      // limiter is the rate limiter that matches the sync path but NOT an
      // unrelated /api path (its mount is /api/sync, not /api).
      const isApiLimiterLayer = (l: Layer) =>
        isRateLimiter(l.handle) && l.regexp.test("/api/library/import");
      const isSyncLimiterLayer = (l: Layer) =>
        isRateLimiter(l.handle) &&
        l.regexp.test("/api/sync/x") &&
        !l.regexp.test("/api/library/import");

      const order = {
        compression: at((l) => /compression/i.test(l.name)),
        apiCachePolicy: at((l) => l.handle === cachePolicy.apiCachePolicy),
        cors: at((l) => /^cors/i.test(l.name)),
        cookieParser: at((l) => l.name === "cookieParser"),
        dataAsOfHeader: at((l) => l.handle === fallback.dataAsOfHeader),
        observability: at((l) => l.handle === observability.default),
        apiLimiter: at(isApiLimiterLayer),
        stateRouter: at((l) => l.handle === state.default),
        normalBodyParser: at((l) => l.handle === limits.normalBodyParser),
        syncLimiter: at(isSyncLimiterLayer),
      };
      for (const [name, index] of Object.entries(order)) {
        expect(index, `${name} is registered`).toBeGreaterThanOrEqual(0);
      }
      const values = Object.values(order);
      expect([...values].sort((a, b) => a - b)).toEqual(values);

      // The sync limiter is a different layer and a different middleware
      // instance from the global limiter, and comes after the ordinary parser.
      expect(order.syncLimiter).not.toBe(order.apiLimiter);
      expect(stack[order.syncLimiter].handle).not.toBe(stack[order.apiLimiter].handle);
      expect(order.apiLimiter).toBeLessThan(order.stateRouter);
      expect(order.apiLimiter).toBeLessThan(order.normalBodyParser);
      expect(order.syncLimiter).toBeGreaterThan(order.normalBodyParser);

      // Exactly one ordinary parser; the snapshot parser is never mounted
      // globally; no raw global express.json remains.
      expect(stack.filter((l) => l.handle === limits.normalBodyParser)).toHaveLength(1);
      expect(stack.filter((l) => l.handle === limits.snapshotBodyParser)).toHaveLength(0);
      expect(stack.filter((l) => l.handle === state.default)).toHaveLength(1);
      expect(stack.filter((l) => l.name === "jsonParser")).toHaveLength(0);
    });

    it("orders requireAdmin before the snapshot parser on /import and keeps /validate public", async () => {
      const state = await import("../../src/routes/state");
      const limits = await import("../../src/middleware/requestBodyLimits");
      const router = state.default as unknown as { stack: Layer[] };

      const importHandles = routeHandles(router, "/import", "post");
      expect(importHandles).toHaveLength(3);
      expect(importHandles[0]).toBe(state.requireAdmin);
      expect(importHandles[1]).toBe(limits.snapshotBodyParser);

      const validateHandles = routeHandles(router, "/validate", "post");
      expect(validateHandles).toHaveLength(2);
      expect(validateHandles[0]).toBe(limits.snapshotBodyParser);
      expect(validateHandles).not.toContain(state.requireAdmin);

      const exportHandles = routeHandles(router, "/export", "get");
      expect(exportHandles[0]).toBe(state.requireAdmin);
      expect(exportHandles).not.toContain(limits.snapshotBodyParser);
      expect(exportHandles).not.toContain(limits.normalBodyParser);

      const stateLayers = router.stack.flatMap((l) => l.route?.stack.map((e) => e.handle) ?? []);
      expect(stateLayers).not.toContain(limits.normalBodyParser);
    });

    it("orders the dedicated recordLimiter before the normal parser on /record", async () => {
      const observability = await import("../../src/routes/observability");
      const limits = await import("../../src/middleware/requestBodyLimits");
      const handles = routeHandles(
        observability.default as unknown as { stack: Layer[] },
        "/record",
        "post",
      );
      expect(handles).toHaveLength(3);
      expect(isRateLimiter(handles[0])).toBe(true);
      expect(handles[0]).not.toBe(limits.normalBodyParser);
      expect(handles[1]).toBe(limits.normalBodyParser);
    });
  });

  describe("POST /api/state/import: current-role guard runs before any parse", () => {
    const DENIALS: Array<{
      label: string;
      headers: Record<string, string>;
      setup: () => void;
      status: number;
      body: unknown;
      lookups: number;
    }> = [
      {
        label: "no credentials",
        headers: {},
        setup: () => undefined,
        status: 401,
        body: UNAUTHORIZED,
        lookups: 0,
      },
      {
        label: "invalid session cookie",
        headers: cookie("invalid-token"),
        setup: () => undefined,
        status: 401,
        body: UNAUTHORIZED,
        lookups: 0,
      },
      {
        label: "invalid bearer",
        headers: bearer("invalid-token"),
        setup: () => undefined,
        status: 401,
        body: UNAUTHORIZED,
        lookups: 0,
      },
      {
        label: "non-admin role claim",
        headers: bearer("user-token"),
        setup: () => undefined,
        status: 403,
        body: FORBIDDEN,
        lookups: 0,
      },
      {
        label: "demoted admin",
        headers: bearer("admin-token"),
        setup: () => {
          h.s.users.set("a1", "user");
        },
        status: 403,
        body: FORBIDDEN,
        lookups: 1,
      },
      {
        label: "deleted admin",
        headers: bearer("admin-token"),
        setup: () => {
          h.s.users.delete("a1");
        },
        status: 403,
        body: FORBIDDEN,
        lookups: 1,
      },
      {
        label: "role lookup failure",
        headers: bearer("admin-token"),
        setup: () => {
          h.s.lookupFails = true;
        },
        status: 500,
        body: GENERIC_500,
        lookups: 1,
      },
    ];

    it.each(DENIALS)(
      "$label answers $status with zero parser entries (identity, gzip and invalid gzip bodies)",
      async ({ headers, setup, status, body, lookups }) => {
        setup();
        const forms: Array<{ name: string; body: Buffer; extra: Record<string, string> }> = [
          { name: "identity", body: snapshotLarge(), extra: {} },
          { name: "gzip", body: gz(snapshotLarge()), extra: GZIP },
          { name: "invalid gzip", body: Buffer.from("not a gzip stream"), extra: GZIP },
        ];
        for (const form of forms) {
          h.resetRequestState();
          gunzipSpy.mockClear();
          const reply = await send("POST", "/api/state/import", {
            body: form.body,
            headers: { ...headers, ...form.extra },
          });
          expect(reply.status, form.name).toBe(status);
          expect(reply.json, form.name).toEqual(body);
          expect(kinds(), `${form.name} parser entries`).toEqual([]);
          expect(gunzipSpy, `${form.name} inflate`).toHaveBeenCalledTimes(0);
          expect(h.s.roleLookupIds, `${form.name} lookups`).toEqual(Array(lookups).fill("a1"));
          expect(h.s.prepareCount, `${form.name} db access`).toBe(lookups);
          expectNoStore(reply);
        }
      },
    );

    it.each([
      ["bearer", bearer("admin-token")],
      ["cookie", cookie("admin-token")],
    ])(
      "a fresh admin via %s enters exactly the snapshot parser once and reaches the state handler",
      async (_name, headers) => {
        const reply = await send("POST", "/api/state/import", { body: snapshotLarge(), headers });
        // 400 in the handler's own shape (not 413): the 25 MiB parser admitted 3 MiB.
        expect(reply.status).toBe(400);
        expect(reply.json.success).toBe(false);
        expect(reply.json.error).toMatch(/Unsupported snapshot version "99"/);
        expect(kinds()).toEqual(["snapshot"]);
        expect(h.s.roleLookupIds).toEqual(["a1"]);
        expect(h.s.prepareCount).toBe(1);
        expect(gunzipSpy).toHaveBeenCalledTimes(0);
        expectNoStore(reply);
      },
    );

    it("a fresh admin gzip body enters the snapshot parser once and inflates once", async () => {
      const reply = await send("POST", "/api/state/import", {
        body: gz(snapshotLarge()),
        headers: { ...bearer("admin-token"), ...GZIP },
      });
      expect(reply.status).toBe(400);
      expect(reply.json.error).toMatch(/Unsupported snapshot version "99"/);
      expect(kinds()).toEqual(["snapshot"]);
      expect(gunzipSpy).toHaveBeenCalledTimes(1);
      expect(h.s.roleLookupIds).toEqual(["a1"]);
      expectNoStore(reply);
    });
  });

  describe("POST /api/state/validate: public, snapshot parser, no database", () => {
    it("accepts a >2 MiB valid snapshot with one snapshot-parser entry and zero database access", async () => {
      const reply = await send("POST", "/api/state/validate", { body: validSnapshotLarge() });
      expect(reply.status).toBe(200);
      expect(reply.json.valid).toBe(true);
      expect(reply.json.version).toBe(1);
      expect(reply.json.summary.tracking).toBe(1);
      expect(kinds()).toEqual(["snapshot"]);
      expect(h.s.prepareCount).toBe(0);
      expect(h.s.roleLookupIds).toEqual([]);
      expectNoStore(reply);
    });

    it("answers a large well-formed bad snapshot in the handler shape { valid:false, errors }", async () => {
      const reply = await send("POST", "/api/state/validate", { body: snapshotLarge() });
      expect(reply.status).toBe(400);
      expect(reply.json.valid).toBe(false);
      expect(reply.json.errors[0]).toMatch(/Unsupported snapshot version "99"/);
      expect(kinds()).toEqual(["snapshot"]);
      expect(h.s.prepareCount).toBe(0);
      expectNoStore(reply);
    });
  });

  describe("path, case and query variants keep the large-parser policy", () => {
    it.each([
      "/api/state/import",
      "/API/STATE/IMPORT",
      "/api/state/Import/",
      "/api/state/import?x=1",
    ])("POST %s keeps requireAdmin before the snapshot parser", async (path) => {
      const denied = await send("POST", path, { body: snapshotLarge() });
      expect(denied.status).toBe(401);
      expect(kinds()).toEqual([]);
      expectNoStore(denied);

      h.resetRequestState();
      const admitted = await send("POST", path, {
        body: snapshotLarge(),
        headers: bearer("admin-token"),
      });
      expect(admitted.status).toBe(400);
      expect(admitted.json.error).toMatch(/Unsupported snapshot version "99"/);
      expect(kinds()).toEqual(["snapshot"]);
      expect(h.s.roleLookupIds).toEqual(["a1"]);
      expectNoStore(admitted);
    });

    it.each([
      "/api/state/validate",
      "/API/STATE/VALIDATE",
      "/api/state/Validate/",
      "/api/state/validate?x=1",
    ])("POST %s stays public and uses the snapshot parser", async (path) => {
      const reply = await send("POST", path, { body: snapshotLarge() });
      expect(reply.status).toBe(400);
      expect(reply.json.valid).toBe(false);
      expect(kinds()).toEqual(["snapshot"]);
      expect(h.s.prepareCount).toBe(0);
      expectNoStore(reply);
    });
  });

  describe("ordinary routes use the 2 MiB parser after the global limiter", () => {
    it("lets a tiny authenticated /api/library/import body reach the handler through one normal-parser entry", async () => {
      const reply = await send("POST", "/api/library/import", {
        body: ordinarySmall(),
        headers: bearer("admin-token"),
      });
      expect(reply.status).toBe(200);
      expect(kinds()).toEqual(["normal"]);
      expect(h.s.libraryCalls).toBe(1);
      expectNoStore(reply);
    });

    it("answers 413 for a >2 MiB authenticated /api/library/import body before the handler", async () => {
      const reply = await send("POST", "/api/library/import", {
        body: ordinaryLarge(),
        headers: bearer("admin-token"),
      });
      expect(reply.status).toBe(413);
      expect(reply.json.success).toBe(false);
      expect(kinds()).toEqual(["normal"]);
      expect(h.s.libraryCalls).toBe(0);
      expect(h.s.prepareCount).toBe(0);
      expectNoStore(reply);
    });

    it("answers 413 for a >2 MiB body that inflates from gzip, with one inflate", async () => {
      const reply = await send("POST", "/api/library/import", {
        body: gz(ordinaryLarge()),
        headers: { ...bearer("admin-token"), ...GZIP },
      });
      expect(reply.status).toBe(413);
      expect(kinds()).toEqual(["normal"]);
      expect(gunzipSpy).toHaveBeenCalledTimes(1);
      expect(h.s.libraryCalls).toBe(0);
      expectNoStore(reply);
    });
  });

  describe("unmatched methods and unknown paths (no invented 405)", () => {
    it.each([
      ["POST", "/api/does-not-exist"],
      ["POST", "/api/state/unknown"],
      ["PUT", "/api/state/import"],
    ])(
      "%s %s with a within-limit JSON body reaches the Express 404 through the normal parser",
      async (method, path) => {
        const reply = await send(method, path, { body: ordinarySmall() });
        expect(reply.status).toBe(404);
        expect(reply.text).toContain(`Cannot ${method} `);
        expect(kinds()).toEqual(["normal"]);
        expectNoStore(reply);
      },
    );

    it.each([
      ["POST", "/api/does-not-exist"],
      ["POST", "/api/state/unknown"],
      ["PUT", "/api/state/import"],
    ])(
      "%s %s with an oversized JSON body fails at the normal parser with 413 before the 404",
      async (method, path) => {
        const reply = await send(method, path, { body: ordinaryLarge() });
        expect(reply.status).toBe(413);
        expect(kinds()).toEqual(["normal"]);
        expectNoStore(reply);
      },
    );

    it("GET /api/state/import is a plain Express 404 and never enters the snapshot parser", async () => {
      const reply = await send("GET", "/api/state/import");
      expect(reply.status).toBe(404);
      expect(reply.text).toContain("Cannot GET ");
      expect(kinds().includes("snapshot")).toBe(false);
      expectNoStore(reply);
    });
  });

  describe("POST /api/observability/record uses its dedicated limiter and the normal parser", () => {
    it("records a tiny valid event through one normal-parser entry", async () => {
      const reply = await send("POST", "/api/observability/record", {
        body: Buffer.from('{"integration":"steam","event":"success"}'),
      });
      expect(reply.status).toBe(200);
      expect(reply.json).toEqual({ success: true });
      expect(kinds()).toEqual(["normal"]);
      expect(h.s.recordCalls).toEqual([["steam", "success"]]);
      expectNoStore(reply);
    });

    it("keeps a POST without a body as 400 Unknown integration", async () => {
      const reply = await send("POST", "/api/observability/record");
      expect(reply.status).toBe(400);
      expect(reply.json.success).toBe(false);
      expect(reply.json.error).toMatch(/Unknown integration/);
      expect(h.s.recordCalls).toEqual([]);
      expectNoStore(reply);
    });

    it("answers malformed JSON with the sanitized terminal 400 shape", async () => {
      const reply = await send("POST", "/api/observability/record", {
        body: Buffer.from('{"integration":'),
      });
      expect(reply.status).toBe(400);
      expect(reply.json.success).toBe(false);
      expect(typeof reply.json.error).toBe("string");
      expect(kinds()).toEqual(["normal"]);
      expect(h.s.recordCalls).toEqual([]);
      expectNoStore(reply);
    });

    it("answers a >2 MiB record body with 413 before the handler", async () => {
      const reply = await send("POST", "/api/observability/record", { body: ordinaryLarge() });
      expect(reply.status).toBe(413);
      expect(kinds()).toEqual(["normal"]);
      expect(h.s.recordCalls).toEqual([]);
      expectNoStore(reply);
    });
  });
});

// ------------------------------------------------------------------------------
// Global API limiter precedes every parser (RATE_LIMIT_MAX=3 read at import)
// ------------------------------------------------------------------------------

describe("global API limiter precedes any JSON parse", () => {
  beforeAll(async () => {
    current = await bootApp("3");
  }, 60_000);

  afterAll(async () => {
    await current.close();
  });

  it("serves three tiny requests, then answers 429 with zero parser entries for large malformed bodies", async () => {
    for (let i = 0; i < 3; i++) {
      h.resetRequestState();
      const ok = await send("POST", "/api/library/import", {
        body: ordinarySmall(),
        headers: bearer("admin-token"),
      });
      expect(ok.status, `request ${i + 1}`).toBe(200);
      expect(kinds(), `request ${i + 1}`).toEqual(["normal"]);
      expect(h.s.libraryCalls).toBe(1);
    }

    // Fourth request: large AND malformed, ordinary route.
    h.resetRequestState();
    const blocked = await send("POST", "/api/library/import", {
      body: malformedLarge(),
      headers: bearer("admin-token"),
    });
    expect(blocked.status).toBe(429);
    expect(blocked.json.error).toMatch(/Too many requests/);
    expect(kinds()).toEqual([]);
    expect(h.s.libraryCalls).toBe(0);
    expect(h.s.prepareCount).toBe(0);
    expectNoStore(blocked);

    // The limiter also precedes the snapshot parser on the public validator.
    h.resetRequestState();
    const validate = await send("POST", "/api/state/validate", { body: malformedLarge() });
    expect(validate.status).toBe(429);
    expect(kinds()).toEqual([]);
    expect(h.s.prepareCount).toBe(0);
    expectNoStore(validate);

    // ... and the admin import route (before requireAdmin and any DB read).
    h.resetRequestState();
    const adminImport = await send("POST", "/api/state/import", {
      body: snapshotLarge(),
      headers: bearer("admin-token"),
    });
    expect(adminImport.status).toBe(429);
    expect(kinds()).toEqual([]);
    expect(h.s.roleLookupIds).toEqual([]);
    expect(h.s.prepareCount).toBe(0);
    expectNoStore(adminImport);

    // Compressed denial: neither inflate nor a parser entry, even for invalid gzip.
    h.resetRequestState();
    gunzipSpy.mockClear();
    const gzipDenied = await send("POST", "/api/library/import", {
      body: Buffer.from("not a gzip stream"),
      headers: { ...bearer("admin-token"), ...GZIP },
    });
    expect(gzipDenied.status).toBe(429);
    expect(kinds()).toEqual([]);
    expect(gunzipSpy).toHaveBeenCalledTimes(0);
    expectNoStore(gzipDenied);
  });
});

// ------------------------------------------------------------------------------
// /record dedicated 60/min limiter precedes the normal parser
// ------------------------------------------------------------------------------

describe("observability recordLimiter precedes its normal parser", () => {
  beforeAll(async () => {
    current = await bootApp("100000");
  }, 60_000);

  afterAll(async () => {
    await current.close();
  });

  it("registers recordLimiter before normalBodyParser on POST /record", async () => {
    const observability = await import("../../src/routes/observability");
    const limits = await import("../../src/middleware/requestBodyLimits");
    const handles = routeHandles(
      observability.default as unknown as { stack: Layer[] },
      "/record",
      "post",
    );
    expect(isRateLimiter(handles[0])).toBe(true);
    expect(handles[1]).toBe(limits.normalBodyParser);
  });

  it("exhausts the real 60/min limiter with 60 tiny requests, then answers a malformed 61st with 429 and zero parser entries", async () => {
    for (let i = 0; i < 60; i++) {
      const ok = await send("POST", "/api/observability/record", {
        body: Buffer.from('{"integration":"steam","event":"success"}'),
      });
      expect(ok.status, `record request ${i + 1}`).toBe(200);
    }
    expect(h.s.parserEntries).toHaveLength(60);
    expect(kinds().every((kind) => kind === "normal")).toBe(true);
    expect(h.s.recordCalls).toHaveLength(60);

    h.resetRequestState();
    const blocked = await send("POST", "/api/observability/record", {
      body: Buffer.from('{"integration":'),
    });
    expect(blocked.status).toBe(429);
    expect(blocked.json.status).toBe("error");
    expect(kinds()).toEqual([]);
    expect(h.s.recordCalls).toEqual([]);
    expectNoStore(blocked);
  });
});
