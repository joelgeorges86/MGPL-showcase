import { defineConfig } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";

// Each top-level Playwright invocation writes its artifacts to its own
// directory under test-results/, so a later run never erases the traces and
// failure output of an earlier one. An explicit --output still wins.
//
// The top-level process always generates a fresh identity and overwrites
// MGPL_E2E_RUN_ID with it, so a value inherited from the shell or a previous
// run is never reused. Playwright's worker processes set TEST_WORKER_INDEX
// before they load this config; a process with that marker only adopts the
// identity its parent exported, and only when it has the exact generated
// shape, so no path-like value can reach the output path. A worker without a
// valid identity fails the run rather than choosing a directory.
// Residual case: a Playwright command started from inside a Playwright worker
// would inherit that worker's marker and join its parent's invocation.
const RUN_ID_PATTERN = /^\d{13}-[0-9a-f]{8}$/;
const RUN_ID_CACHE = Symbol.for("mgpl.e2e.invocation-id");

function resolveInvocationId(): string {
  const cache = globalThis as unknown as Record<symbol, unknown>;
  const cached = cache[RUN_ID_CACHE];
  if (typeof cached === "string" && RUN_ID_PATTERN.test(cached)) return cached;

  let id: string;
  if (process.env.TEST_WORKER_INDEX !== undefined) {
    const inherited = process.env.MGPL_E2E_RUN_ID;
    if (typeof inherited !== "string" || !RUN_ID_PATTERN.test(inherited)) {
      throw new Error(
        "Playwright worker started without a valid MGPL_E2E_RUN_ID from its parent process.",
      );
    }
    id = inherited;
  } else {
    do {
      id = `${Date.now()}-${randomBytes(4).toString("hex")}`;
    } while (existsSync(path.join(__dirname, "test-results", `run-${id}`)));
    process.env.MGPL_E2E_RUN_ID = id;
  }
  cache[RUN_ID_CACHE] = id;
  return id;
}

const invocationId = resolveInvocationId();

export default defineConfig({
  testDir: "./test/e2e",
  outputDir: `./test-results/run-${invocationId}`,
  // Sprint (EPIC-TEST-STD-0001): deterministic single-worker lockdown.
  // Full-suite runs MUST execute serially — a single worker guarantees
  // exclusive access to the shared test_mgpl.db so SQLITE_BUSY transaction
  // collisions and cross-spec state contamination are impossible. CI may
  // override with --workers=N only when each worker targets an isolated DB.
  timeout: 30 * 1000,
  expect: {
    timeout: 5 * 1000,
  },
  // Deterministic green runs: a single worker guarantees serial execution and
  // shared-SQLite isolation. The wishlist/state suites seed and clean the same
  // test DB, so running spec files in parallel across workers would race on
  // SQLITE_BUSY and cross-contaminate seeded state.
  // Sprint 1 (EPIC-TEST-STD-0001): workers:1 is the mandatory local/test-mode
  // concurrency cap. CI builds may override via --workers=N, but never against
  // the shared test_mgpl.db in local dev.
  fullyParallel: false,
  workers: 1,

  // Concise structured output for local dev and gate runs. The benchmark runner
  // (scripts/test-runner.ts) overrides this with --reporter=json per-invocation
  // so it can parse per-suite metrics without replaying the suite.
  reporter: "list",

  // Deterministic test seeding: global-setup initializes a fresh
  // ./data/test_mgpl.db, applies WAL/busy_timeout PRAGMAs, and seeds the 13
  // authoritative tables with deterministic records before any spec runs.
  globalSetup: "./test/global-setup.ts",

  use: {
    baseURL: "http://localhost:4000",
    trace: "retain-on-failure",
  },

  webServer: {
    // Run only the API server (no Vite) — the E2E suite drives the SPA shell
    // and API directly against :4000, so the Vite dev server is unnecessary
    // and would only add startup latency and port churn.
    command: "npm run dev:server",
    url: "http://localhost:4000",
    reuseExistingServer: false,
    timeout: 120 * 1000,
    // The E2E suite issues hundreds of API requests from a single IP, which
    // would otherwise trip the production rate limit (300 req / 15 min).
    // NODE_ENV=test relaxes CSP script sources and enables the server-side
    // external-API mocks; DISABLE_CRON=true keeps the scheduler from hitting
    // live storefront APIs; DB_PATH isolates the suite to the seeded test DB.
    env: {
      ...process.env,
      NODE_ENV: "test",
      DISABLE_CRON: "true",
      DB_PATH: "./data/test_mgpl.db",
      RATE_LIMIT_MAX: "100000",
      // Sprint 1 (EPIC-DEAL-001): deterministic circuit-breaker thresholds so
      // the deals-security spec can trip the breaker with two failed requests
      // and zero backoff, with a long reset window to keep it OPEN mid-test.
      CIRCUIT_BREAKER_FAILURE_THRESHOLD: "2",
      CIRCUIT_BREAKER_BACKOFF_MS: "0",
      CIRCUIT_BREAKER_MAX_BACKOFF_MS: "0",
      CIRCUIT_BREAKER_RESET_MS: "60000",
      // Sprint 2 (WUD-2.1 / EPIC-01): deterministic AES-256-GCM token
      // encryption key so the profile-sync spec can prove encrypted at-rest
      // token storage (64 hex chars = 32 bytes).
      MGPL_TOKEN_ENC_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
    },
  },
});
