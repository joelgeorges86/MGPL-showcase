import { execFileSync, spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

// The oracle drives the real CLI-only gate session inside isolated fixture
// repositories. It imports only read-only guard exports and never an executor
// or recorder. Pass and fail outcomes come from which whitelisted fixture
// script each npm script maps to; the session's stage table is the real one.
//
// Every fixture that launches child processes lives in a generated
// .tmp_mgpl_gate_session_* directory inside the checkout. The .tmp_* prefix is
// git-ignored, and cleanup removes only the directory a test itself created.
// The real .mgpl store is never touched.

type GuardOptions = { repositoryRoot?: string; requireClean?: boolean };

type GuardModule = {
  CURRENT_SCHEMA_VERSION: number;
  requiredStagesByScope: Record<string, string[]>;
  runnerHash: (runnerId: string) => string;
  sessionHash: () => string;
  dirtyPaths: (options?: GuardOptions) => string[];
  isClean: (options?: GuardOptions) => boolean;
  currentCommit: (options?: GuardOptions) => string;
  validateEvidence: (options?: GuardOptions) => string[];
  validateEvidenceCandidate: (
    candidate: unknown,
    expected: { runnerSha256?: string; sessionSha256?: string; startCommit?: string },
  ) => string[];
};

type Json = any;

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3") as typeof import("better-sqlite3");
const root = path.resolve(__dirname, "../..");
const sessionPath = path.join(root, "scripts", "mgpl-gate-session.js");
const guardCliPath = path.join(root, "scripts", "mgpl-gate-guard.js");
const guard = require("../../scripts/mgpl-gate-guard.js") as GuardModule;

const SCRATCH_PREFIX = ".tmp_mgpl_gate_session_";
const SCRIPT_NAMES = [
  "check:agents",
  "doctor",
  "test:types",
  "test:client",
  "test:spell",
  "test:unit",
];
const RUN_TIMEOUT = 150000;
const TEST_TIMEOUT = 240000;

type Fixture = {
  base: string;
  repo: string;
  tools: string;
  db: string;
  dopplerShim: string;
  fakeBash: string;
};

const fixtures: Fixture[] = [];
const liveChildren: ChildProcess[] = [];

function posix(value: string): string {
  return value.split(path.sep).join("/");
}

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_PREFIX",
    "MGPL_E2E_RUN_ID",
    "MGPL_REQUIRED_SCOPE",
  ]) {
    delete env[key];
  }
  return { ...env, ...extra };
}

function gitIn(cwd: string, args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.email=gate-fixture@example.invalid",
      "-c",
      "user.name=Gate Fixture",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.autocrlf=false",
      ...args,
    ],
    { cwd, encoding: "utf8", env: cleanEnv() },
  ).trim();
}

function readJson(file: string): Json {
  return JSON.parse(readFileSync(file, "utf8"));
}

function tryRead(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function listFiles(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...listFiles(path.join(dir, entry.name), relative));
    else found.push(relative);
  }
  return found.sort();
}

// Removes one generated scratch directory. It refuses anything that is not a
// directly generated child of the checkout with the scratch prefix.
function removeQuietly(target: string): void {
  const resolved = path.resolve(target);
  if (
    path.dirname(resolved) !== root ||
    !path.basename(resolved).startsWith(".tmp_mgpl_gate_session_")
  ) {
    throw new Error(`refusing to remove a directory outside the generated scratch: ${resolved}`);
  }
  try {
    rmSync(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // A leaked, git-ignored scratch directory is harmless; a cleanup failure
    // must not hide the test result.
  }
}

const STAGE_SCRIPT = [
  '"use strict";',
  'const fs = require("fs");',
  'const path = require("path");',
  "const name = process.argv[2];",
  "let modes = {};",
  'try { modes = JSON.parse(fs.readFileSync(path.join(__dirname, "modes.json"), "utf8")); } catch {}',
  'const mode = modes[name] || "ok";',
  'const safe = name.replace(/[^a-z0-9]/gi, "_");',
  'if (mode === "ok") process.exit(0);',
  'if (mode === "fail") {',
  '  fs.writeFileSync(path.join(__dirname, "fail-artifact.txt"), "failure artifact for " + name);',
  '  console.error("deliberate fixture failure in " + name);',
  "  process.exit(7);",
  "}",
  'if (mode === "abort") {',
  '  process.kill(process.pid, "SIGTERM");',
  "  setTimeout(() => process.exit(143), 5000);",
  "}",
  'if (mode === "hang") {',
  '  fs.writeFileSync(path.join(__dirname, "hang-started-" + safe), "1");',
  "  const deadline = Date.now() + 90000;",
  "  const timer = setInterval(() => {",
  '    if (fs.existsSync(path.join(__dirname, "release")) || Date.now() > deadline) {',
  "      clearInterval(timer);",
  "      process.exit(0);",
  "    }",
  "  }, 200);",
  "}",
  "",
].join("\n");

const DOPPLER_SHIM = [
  '"use strict";',
  'const { spawnSync } = require("child_process");',
  "const argv = process.argv.slice(2);",
  'const marker = argv.indexOf("--");',
  'if (argv[0] !== "run" || marker === -1) {',
  '  console.error("doppler shim usage: run -- <command>");',
  "  process.exit(64);",
  "}",
  "let [command, ...rest] = argv.slice(marker + 1);",
  'if (command.endsWith(".js")) {',
  "  rest = [command, ...rest];",
  "  command = process.execPath;",
  "}",
  "const result = spawnSync(command, rest, {",
  '  stdio: "inherit",',
  '  shell: process.platform === "win32" && /\\.(cmd|bat)$/i.test(command),',
  "});",
  "process.exit(result.status === null ? 1 : result.status);",
  "",
].join("\n");

const FAKE_BASH = [
  '"use strict";',
  'const { spawnSync } = require("child_process");',
  'const path = require("path");',
  'if (process.argv[2] !== "gates/run-all.sh") {',
  '  console.error("fake bash expected gates/run-all.sh");',
  "  process.exit(9);",
  "}",
  'const result = spawnSync(process.execPath, [path.join(__dirname, "stage.js"), "gates"], {',
  '  stdio: "inherit",',
  "});",
  "process.exit(result.status === null ? 1 : result.status);",
  "",
].join("\n");

function createFixture(): Fixture {
  const base = mkdtempSync(path.join(root, `${SCRATCH_PREFIX}fx_`));
  const repo = path.join(base, "repo");
  const tools = path.join(base, "tools");
  const db = path.join(base, "fixture.db");
  mkdirSync(path.join(repo, "gates"), { recursive: true });
  mkdirSync(tools, { recursive: true });

  const stageJs = path.join(tools, "stage.js");
  const dopplerShim = path.join(tools, "doppler-shim.js");
  const fakeBash = path.join(tools, "fake-bash.js");
  writeFileSync(stageJs, STAGE_SCRIPT);
  writeFileSync(dopplerShim, DOPPLER_SHIM);
  writeFileSync(fakeBash, FAKE_BASH);

  const scripts: Record<string, string> = {};
  for (const name of SCRIPT_NAMES) scripts[name] = `node "${posix(stageJs)}" ${name}`;
  writeFileSync(
    path.join(repo, "package.json"),
    `${JSON.stringify({ name: "gate-fixture", version: "1.0.0", private: true, scripts }, null, 2)}\n`,
  );
  writeFileSync(path.join(repo, "gates", "run-all.sh"), "#!/usr/bin/env bash\nexit 0\n");
  writeFileSync(path.join(repo, ".gitignore"), ".mgpl/\ntest-results/\n");
  writeFileSync(path.join(repo, "tracked-a.txt"), "tracked\n");

  const database = new Database(db);
  database.exec("CREATE TABLE sample_rows (id INTEGER PRIMARY KEY, value TEXT NOT NULL);");
  database.prepare("INSERT INTO sample_rows (id, value) VALUES (1, 'seeded')").run();
  database.close();

  gitIn(repo, ["init", "-q"]);
  gitIn(repo, ["add", "-A"]);
  gitIn(repo, ["commit", "-q", "-m", "fixture"]);

  const fixture = { base, repo, tools, db, dopplerShim, fakeBash };
  fixtures.push(fixture);
  return fixture;
}

function sessionArgs(f: Fixture): string[] {
  return [
    sessionPath,
    "--runner-id",
    "bash",
    "--scope",
    "local",
    "--doppler",
    f.dopplerShim,
    "--bash",
    f.fakeBash,
    "--node",
    process.execPath,
    "--repository-root",
    f.repo,
  ];
}

function setModes(f: Fixture, modes: Record<string, string>): void {
  writeFileSync(path.join(f.tools, "modes.json"), JSON.stringify(modes));
}

function runSession(f: Fixture, extraEnv: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, sessionArgs(f), {
    cwd: f.repo,
    env: cleanEnv({ DB_PATH: f.db, ...extraEnv }),
    encoding: "utf8",
    timeout: RUN_TIMEOUT,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: result.status,
    output: `${result.stdout || ""}${result.stderr || ""}`,
  };
}

function startSession(f: Fixture) {
  const child = spawn(process.execPath, sessionArgs(f), {
    cwd: f.repo,
    env: cleanEnv({ DB_PATH: f.db }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  liveChildren.push(child);
  return { child, exited, output: () => output };
}

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 90000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function validate(f: Fixture, requireClean = false): string[] {
  return guard.validateEvidence({ repositoryRoot: f.repo, requireClean });
}

const mgplDir = (f: Fixture) => path.join(f.repo, ".mgpl");
const evidenceFile = (f: Fixture) => path.join(mgplDir(f), "gate-evidence.json");
const latestFile = (f: Fixture) => path.join(mgplDir(f), "latest-run.json");
const archiveDir = (f: Fixture) => path.join(mgplDir(f), "archive");
const runDir = (f: Fixture, runId: string) => path.join(mgplDir(f), "runs", runId);
const headOf = (f: Fixture) => gitIn(f.repo, ["rev-parse", "HEAD"]);
const hangMarker = (f: Fixture, safeName: string) => path.join(f.tools, `hang-started-${safeName}`);

afterEach(async () => {
  for (const f of fixtures) {
    try {
      writeFileSync(path.join(f.tools, "release"), "1");
    } catch {
      // the fixture may already be gone
    }
  }
  for (const child of liveChildren.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  if (fixtures.length > 0) await new Promise((resolve) => setTimeout(resolve, 800));
  for (const f of fixtures.splice(0)) removeQuietly(f.base);
});

describe("gate session: observed stage exits", () => {
  it(
    "records a valid receipt only after all seven real stages succeed",
    () => {
      const f = createFixture();
      const result = runSession(f);
      expect(result.status, result.output).toBe(0);

      const receipt = readJson(evidenceFile(f));
      const head = headOf(f);
      expect(receipt.status).toBe("passed");
      expect(receipt.schemaVersion).toBe(guard.CURRENT_SCHEMA_VERSION);
      expect(receipt.runId).toMatch(/^[0-9a-f]{32}$/);
      expect(receipt.startCommit).toBe(head);
      expect(receipt.commit).toBe(head);
      expect(receipt.stages.map((stage: Json) => stage.name)).toEqual(
        guard.requiredStagesByScope.local,
      );
      expect(receipt.stages.every((stage: Json) => stage.exitCode === 0)).toBe(true);
      expect(receipt.runnerSha256).toBe(guard.runnerHash("bash"));
      expect(receipt.sessionSha256).toBe(guard.sessionHash());
      expect(receipt.dataset.integrityCheck).toBe("ok");

      const latest = readJson(latestFile(f));
      const session = readJson(path.join(runDir(f, receipt.runId), "session.json"));
      expect(latest.runId).toBe(receipt.runId);
      expect(latest.status).toBe("passed");
      expect(session.status).toBe("passed");
      expect(session.currentStage).toBeNull();
      expect(session.completedStages).toBe(7);
      expect(session.claimSeq).toBe(latest.claimSeq);

      const files = listFiles(runDir(f, receipt.runId));
      expect(files).toContain("runner.log");
      expect(files).toContain("stages/01-agents-md-integrity.stdout.log");
      expect(files).toContain("stages/07-security-and-quality-gates.stderr.log");

      expect(validate(f, false)).toEqual([]);
      expect(validate(f, true)).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    "writes a diagnostic and no receipt when a stage fails",
    () => {
      const f = createFixture();
      setModes(f, { "test:client": "fail" });
      const result = runSession(f);

      expect(result.status).not.toBe(0);
      expect(existsSync(evidenceFile(f))).toBe(false);
      const latest = readJson(latestFile(f));
      expect(latest.status).toBe("failed");
      const diagnostic = readJson(path.join(runDir(f, latest.runId), "diagnostic.json"));
      expect(diagnostic.failingStage).toBe("Client syntax");
      expect(diagnostic.exitCode).toBe(7);
      expect(readJson(path.join(runDir(f, latest.runId), "session.json")).status).toBe("failed");
      expect(existsSync(path.join(f.tools, "fail-artifact.txt"))).toBe(true);

      const files = listFiles(runDir(f, latest.runId));
      expect(files).toContain("stages/04-client-syntax.stderr.log");
      expect(files.some((file) => file.startsWith("stages/05-"))).toBe(false);
      expect(validate(f)).not.toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    "treats an aborted stage as a nonzero failure with no receipt",
    () => {
      const f = createFixture();
      setModes(f, { "test:spell": "abort" });
      const result = runSession(f);

      expect(result.status).not.toBe(0);
      expect(existsSync(evidenceFile(f))).toBe(false);
      const latest = readJson(latestFile(f));
      expect(latest.status).toBe("failed");
      const diagnostic = readJson(path.join(runDir(f, latest.runId), "diagnostic.json"));
      expect(diagnostic.failingStage).toBe("Spelling");
      expect(diagnostic.exitCode).not.toBe(0);
    },
    TEST_TIMEOUT,
  );
});

describe("gate session: latest-attempt binding", () => {
  it(
    "archives a prior pass on failure, refuses a restored copy, and recovers on a later success",
    () => {
      const f = createFixture();
      expect(runSession(f).status).toBe(0);
      const firstBytes = readFileSync(evidenceFile(f), "utf8");
      const firstRunId = readJson(evidenceFile(f)).runId;
      expect(validate(f)).toEqual([]);

      setModes(f, { "test:unit": "fail" });
      expect(runSession(f).status).not.toBe(0);

      expect(existsSync(evidenceFile(f))).toBe(false);
      const archived = listFiles(archiveDir(f));
      expect(archived).toHaveLength(1);
      expect(archived[0]).toMatch(new RegExp(`^gate-evidence-${headOf(f)}-[0-9a-f]{32}\\.json$`));
      expect(readFileSync(path.join(archiveDir(f), archived[0]), "utf8")).toBe(firstBytes);
      expect(validate(f)).not.toEqual([]);

      // Same-commit revival: put the archived pass back while the latest attempt failed.
      writeFileSync(evidenceFile(f), firstBytes);
      const revived = validate(f);
      expect(revived).toContain("evidence runId is not the latest gate attempt");
      expect(revived).toContain("latest gate attempt status is 'failed', not passed");

      // A later genuine success yields a fresh receipt that validates.
      setModes(f, {});
      expect(runSession(f).status).toBe(0);
      const recovered = readJson(evidenceFile(f));
      expect(recovered.runId).not.toBe(firstRunId);
      expect(validate(f)).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    "leaves an interrupted attempt incomplete and the old pass unusable",
    async () => {
      const f = createFixture();
      expect(runSession(f).status).toBe(0);
      const firstBytes = readFileSync(evidenceFile(f), "utf8");
      const firstRunId = readJson(evidenceFile(f)).runId;

      setModes(f, { "test:client": "hang" });
      const attempt = startSession(f);
      await waitFor(() => existsSync(hangMarker(f, "test_client")), "the hung stage to start");
      attempt.child.kill("SIGKILL");
      await attempt.exited;

      const latest = readJson(latestFile(f));
      expect(latest.runId).not.toBe(firstRunId);
      expect(["started", "failed"]).toContain(latest.status);
      expect(latest.status).not.toBe("passed");
      const session = readJson(path.join(runDir(f, latest.runId), "session.json"));
      expect(["started", "running"]).toContain(session.status);
      expect(existsSync(evidenceFile(f))).toBe(false);

      const archived = listFiles(archiveDir(f));
      expect(archived).toHaveLength(1);
      expect(readFileSync(path.join(archiveDir(f), archived[0]), "utf8")).toBe(firstBytes);

      const failures = validate(f);
      expect(failures).not.toEqual([]);
      expect(failures).toContain("evidence file is missing");
    },
    TEST_TIMEOUT,
  );

  it(
    "invalidates the old pass before any Git work when Git is unavailable",
    () => {
      const f = createFixture();
      expect(runSession(f).status).toBe(0);
      const firstBytes = readFileSync(evidenceFile(f), "utf8");
      const firstRunId = readJson(evidenceFile(f)).runId;

      const result = runSession(f, { GIT_DIR: path.join(f.base, "no-such-git-directory") });
      expect(result.status).not.toBe(0);

      const latest = readJson(latestFile(f));
      expect(latest.runId).not.toBe(firstRunId);
      expect(latest.status).toBe("failed");
      const session = readJson(path.join(runDir(f, latest.runId), "session.json"));
      expect(session.status).toBe("failed");
      expect(session.startCommit).toBeNull();
      expect(readJson(path.join(runDir(f, latest.runId), "diagnostic.json")).phase).toBe(
        "git-head",
      );
      expect(existsSync(evidenceFile(f))).toBe(false);

      const archived = listFiles(archiveDir(f));
      expect(archived).toHaveLength(1);
      expect(readFileSync(path.join(archiveDir(f), archived[0]), "utf8")).toBe(firstBytes);

      // With Git recovered, the old pass still cannot validate again.
      expect(validate(f)).not.toEqual([]);
      writeFileSync(evidenceFile(f), firstBytes);
      expect(validate(f)).toContain("latest gate attempt status is 'failed', not passed");
    },
    TEST_TIMEOUT,
  );

  it(
    "refuses a contending attempt, recovers after the owner is killed, and keeps history",
    async () => {
      const f = createFixture();
      expect(runSession(f).status).toBe(0);
      const firstBytes = readFileSync(evidenceFile(f), "utf8");

      setModes(f, { "test:client": "hang" });
      const owner = startSession(f);
      await waitFor(() => existsSync(hangMarker(f, "test_client")), "the owner to hold the lock");
      const ownerLatestBytes = readFileSync(latestFile(f), "utf8");
      const ownerLatest = JSON.parse(ownerLatestBytes);
      const runsBefore = listFiles(path.join(mgplDir(f), "runs")).length;

      // Contender B is refused within the bounded budget and changes nothing.
      const contender = runSession(f);
      expect(contender.status).not.toBe(0);
      expect(contender.output).toContain("another gate attempt holds the attempt lock");
      expect(readFileSync(latestFile(f), "utf8")).toBe(ownerLatestBytes);
      expect(listFiles(path.join(mgplDir(f), "runs")).length).toBe(runsBefore);
      expect(existsSync(evidenceFile(f))).toBe(false);

      // Kill the owner; a genuine later attempt reclaims with no operator step.
      owner.child.kill("SIGKILL");
      await owner.exited;
      setModes(f, {});
      writeFileSync(path.join(f.tools, "release"), "1");

      const recovery = runSession(f);
      expect(recovery.status, recovery.output).toBe(0);

      const latest = readJson(latestFile(f));
      expect(latest.runId).not.toBe(ownerLatest.runId);
      expect(latest.status).toBe("passed");
      expect(Number.isInteger(latest.claimSeq) && latest.claimSeq > 0).toBe(true);
      expect(validate(f)).toEqual([]);

      // The dead owner never reached a terminal state and never regains authority.
      const ownerSession = readJson(path.join(runDir(f, ownerLatest.runId), "session.json"));
      expect(["started", "running"]).toContain(ownerSession.status);
      expect(readJson(evidenceFile(f)).runId).toBe(latest.runId);

      // History from before the interrupted owner is preserved.
      const archived = listFiles(archiveDir(f));
      expect(
        archived.some(
          (name) => readFileSync(path.join(archiveDir(f), name), "utf8") === firstBytes,
        ),
      ).toBe(true);
    },
    TEST_TIMEOUT,
  );
});

describe("gate session: dirty paths", () => {
  it(
    "refuses a dirty worktree and names the exact path, never its contents",
    () => {
      const f = createFixture();
      const dirtyName = "spaced name ünï file.txt";
      writeFileSync(path.join(f.repo, dirtyName), "SECRET-CONTENT-MARKER-0451\n");

      const result = runSession(f);
      expect(result.status).not.toBe(0);
      expect(existsSync(evidenceFile(f))).toBe(false);

      const latest = readJson(latestFile(f));
      expect(latest.status).toBe("failed");
      const diagnostic = readJson(path.join(runDir(f, latest.runId), "diagnostic.json"));
      expect(diagnostic.dirtyPaths).toContain(dirtyName);
      expect(diagnostic.dirtyPathCount).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(diagnostic)).not.toContain("SECRET-CONTENT-MARKER-0451");
      expect(result.output).not.toContain("SECRET-CONTENT-MARKER-0451");
    },
    TEST_TIMEOUT,
  );

  it("names a rename destination first, then its source, and fails on a Git error", () => {
    const f = createFixture();
    gitIn(f.repo, ["mv", "tracked-a.txt", "renamed b c.txt"]);
    expect(guard.dirtyPaths({ repositoryRoot: f.repo })).toEqual([
      "renamed b c.txt",
      "tracked-a.txt",
    ]);
    expect(() => guard.dirtyPaths({ repositoryRoot: path.join(f.base, "missing") })).toThrow(
      /Unable to inspect worktree/,
    );
  });
});

describe("gate guard command line", () => {
  it("rejects a forged standalone record command and writes no receipt", () => {
    const realEvidence = path.join(root, ".mgpl", "gate-evidence.json");
    const before = tryRead(realEvidence);
    const f = createFixture();

    const result = spawnSync(process.execPath, [guardCliPath, "record"], {
      cwd: root,
      env: cleanEnv({
        MGPL_GATE_RUNNER_ID: "bash",
        MGPL_GATE_SCOPE: "local",
        DB_PATH: f.db,
      }),
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain("does not record");
    expect(tryRead(realEvidence)).toBe(before);
    expect(existsSync(evidenceFile(f))).toBe(false);
  });
});

describe("gate session: retention", () => {
  it(
    "keeps an earlier failed run, its artifact and pre-existing results after a later run",
    () => {
      const f = createFixture();
      mkdirSync(path.join(f.repo, "test-results"), { recursive: true });
      writeFileSync(path.join(f.repo, "test-results", "sentinel.txt"), "browser result sentinel");
      mkdirSync(path.join(mgplDir(f), "runs", "sentinel-run"), { recursive: true });
      writeFileSync(
        path.join(mgplDir(f), "runs", "sentinel-run", "note.txt"),
        "prior run sentinel",
      );

      setModes(f, { "test:client": "fail" });
      expect(runSession(f).status).not.toBe(0);
      const firstRunId = readJson(latestFile(f)).runId;
      const firstDir = runDir(f, firstRunId);
      const firstLog = readFileSync(path.join(firstDir, "runner.log"), "utf8");
      const firstDiagnostic = readFileSync(path.join(firstDir, "diagnostic.json"), "utf8");
      const artifact = readFileSync(path.join(f.tools, "fail-artifact.txt"), "utf8");

      setModes(f, {});
      expect(runSession(f).status).toBe(0);
      const secondRunId = readJson(latestFile(f)).runId;
      expect(secondRunId).not.toBe(firstRunId);

      expect(readFileSync(path.join(firstDir, "runner.log"), "utf8")).toBe(firstLog);
      expect(readFileSync(path.join(firstDir, "diagnostic.json"), "utf8")).toBe(firstDiagnostic);
      expect(readFileSync(path.join(f.tools, "fail-artifact.txt"), "utf8")).toBe(artifact);
      expect(readFileSync(path.join(f.repo, "test-results", "sentinel.txt"), "utf8")).toBe(
        "browser result sentinel",
      );
      expect(readFileSync(path.join(mgplDir(f), "runs", "sentinel-run", "note.txt"), "utf8")).toBe(
        "prior run sentinel",
      );
      expect(existsSync(runDir(f, secondRunId))).toBe(true);
    },
    TEST_TIMEOUT,
  );
});

describe("gate session: validation of a real receipt", () => {
  let shared: Fixture | null = null;
  let receiptBytes = "";
  let sessionFile = "";
  let sessionBytes = "";

  beforeAll(() => {
    // Owned by this block, not by the per-test cleanup above.
    const created = createFixture();
    fixtures.splice(fixtures.indexOf(created), 1);
    shared = created;
    const result = runSession(created);
    if (result.status !== 0) throw new Error(`fixture session failed: ${result.output}`);
    receiptBytes = readFileSync(evidenceFile(created), "utf8");
    sessionFile = path.join(runDir(created, JSON.parse(receiptBytes).runId), "session.json");
    sessionBytes = readFileSync(sessionFile, "utf8");
  }, TEST_TIMEOUT);

  afterAll(() => {
    if (shared) removeQuietly(shared.base);
  });

  afterEach(() => {
    if (!shared) return;
    writeFileSync(evidenceFile(shared), receiptBytes);
    writeFileSync(sessionFile, sessionBytes);
  });

  function fixture(): Fixture {
    if (!shared) throw new Error("shared fixture missing");
    return shared;
  }

  function tamper(overrides: Record<string, unknown>): string[] {
    writeFileSync(
      evidenceFile(fixture()),
      JSON.stringify({ ...JSON.parse(receiptBytes), ...overrides }),
    );
    return validate(fixture());
  }

  it("accepts the untouched receipt", () => {
    expect(validate(fixture(), true)).toEqual([]);
  });

  it("rejects stale commit, identity, hash, schema and dataset changes", () => {
    const receipt = JSON.parse(receiptBytes);
    expect(tamper({ commit: "0".repeat(40) })).toContain("evidence commit does not match HEAD");
    expect(tamper({ startCommit: "0".repeat(40) })).toContain(
      "evidence startCommit does not match commit",
    );
    expect(tamper({ runnerId: "unknown" })).toContain(
      "unrecognised gate runner identity 'unknown'",
    );
    expect(tamper({ runnerSha256: "0".repeat(64) })).toContain(
      "gate runner hash does not match evidence",
    );
    expect(tamper({ sessionSha256: "0".repeat(64) })).toContain(
      "gate session hash does not match evidence",
    );
    expect(tamper({ schemaVersion: 2 })).toContain(
      "evidence schema version 2 is not supported; a fresh gate run is required",
    );
    expect(tamper({ schemaVersion: 1 })).toContain(
      "evidence schema version 1 is not supported; a fresh gate run is required",
    );
    expect(tamper({ dataset: { ...receipt.dataset, exists: false } })).toContain(
      "dataset provenance reports a missing database",
    );
    expect(tamper({ dataset: { ...receipt.dataset, integrityCheck: "error: corrupt" } })).toContain(
      "dataset provenance reports a failed integrity check",
    );
  });

  it("rejects a stage list that is reordered or has a failing exit", () => {
    const receipt = JSON.parse(receiptBytes);
    const reordered = receipt.stages.slice().reverse();
    expect(tamper({ stages: reordered })).toContain(
      "stage list does not match the 'local' scope contract",
    );
    const failing = receipt.stages.map((stage: Json, index: number) =>
      index === 5 ? { ...stage, exitCode: 1 } : stage,
    );
    expect(tamper({ stages: failing })).toContain("stage 'Unit tests' did not exit with code 0");
  });

  it("rejects a session record holding only a passed status", () => {
    writeFileSync(sessionFile, JSON.stringify({ status: "passed" }));
    const failures = validate(fixture());
    expect(failures).toEqual(
      expect.arrayContaining([
        "session record runId is missing or invalid",
        "session record startCommit is missing or invalid",
        "session record claimSeq is missing or invalid",
        "session record is not at a terminal stage",
      ]),
    );
  });

  it("rejects a session record with the wrong runId or startCommit", () => {
    writeFileSync(
      sessionFile,
      JSON.stringify({
        ...JSON.parse(sessionBytes),
        runId: "f".repeat(32),
        startCommit: "e".repeat(40),
      }),
    );
    const failures = validate(fixture());
    expect(failures).toContain("session record runId does not match the latest gate attempt");
    expect(failures).toContain("session record runId does not match evidence");
    expect(failures).toContain("session record startCommit does not match evidence");
  });

  it("rejects a session record with the wrong completion count", () => {
    writeFileSync(sessionFile, JSON.stringify({ ...JSON.parse(sessionBytes), completedStages: 3 }));
    expect(validate(fixture())).toContain(
      "session record completed stage count 3 does not match the required 7",
    );
  });

  it("validates a candidate in memory and rejects a wrong hash or stage order", () => {
    const f = fixture();
    const receipt = JSON.parse(receiptBytes);
    const expected = {
      runnerSha256: receipt.runnerSha256,
      sessionSha256: receipt.sessionSha256,
      startCommit: receipt.startCommit,
    };
    const before = listFiles(mgplDir(f)).map((file) => [
      file,
      tryRead(path.join(mgplDir(f), file)),
    ]);

    expect(guard.validateEvidenceCandidate(receipt, expected)).toEqual([]);
    expect(
      guard.validateEvidenceCandidate({ ...receipt, sessionSha256: "0".repeat(64) }, expected),
    ).toContain("gate session hash does not match evidence");
    expect(
      guard.validateEvidenceCandidate(
        { ...receipt, stages: receipt.stages.slice().reverse() },
        expected,
      ),
    ).toContain("stage list does not match the 'local' scope contract");

    const after = listFiles(mgplDir(f)).map((file) => [file, tryRead(path.join(mgplDir(f), file))]);
    expect(after).toEqual(before);
  });
});

function findFiles(dir: string, fileName: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...findFiles(full, fileName));
    else if (entry.name === fileName) found.push(full);
  }
  return found;
}

function rootResultsSnapshot(): string[] | null {
  const dir = path.join(root, "test-results");
  return existsSync(dir) ? readdirSync(dir).sort() : null;
}

type RetentionOptions = {
  // Value placed in MGPL_E2E_RUN_ID for both CLI invocations, if any.
  inheritedRunId?: string;
  // Substrings that must never appear in a run directory name.
  forbiddenInNames?: string[];
};

// Runs the repository's real playwright.config.ts twice through the ordinary
// Playwright CLI (no --output flag, no outputDir override, one worker, no
// browser) inside a generated scratch directory, and checks that the first
// run's artifact survives the second run.
function checkRetention(options: RetentionOptions = {}): void {
  const rootBefore = rootResultsSnapshot();
  // Inside the checkout so @playwright/test resolves; the prefix is git-ignored.
  const scratch = mkdtempSync(path.join(root, `${SCRATCH_PREFIX}pw_`));
  try {
    const marker = `retention-${randomBytes(8).toString("hex")}`;
    const specDir = path.join(scratch, "specs");
    mkdirSync(specDir, { recursive: true });
    writeFileSync(
      path.join(specDir, "retention.spec.ts"),
      [
        'import { test, expect } from "@playwright/test";',
        'import { writeFileSync } from "node:fs";',
        "",
        'test("writes an artifact then fails", async ({}, testInfo) => {',
        `  writeFileSync(testInfo.outputPath("artifact.txt"), ${JSON.stringify(marker)});`,
        '  writeFileSync(testInfo.outputPath("outdir.txt"), testInfo.project.outputDir);',
        "  expect(1).toBe(2);",
        "});",
        "",
      ].join("\n"),
    );
    // A sentinel inside the scratch, at the place a path-like inherited
    // identifier would resolve to if it were used as a path.
    const sentinelDir = path.join(scratch, "outside-sentinel");
    mkdirSync(sentinelDir, { recursive: true });
    writeFileSync(path.join(sentinelDir, "sentinel.txt"), "must survive");

    // Re-exports the repository config unchanged except for the four
    // fixture overrides; outputDir is deliberately not overridden.
    const configPath = path.join(scratch, "synthetic.config.ts");
    writeFileSync(
      configPath,
      [
        `const base = require(${JSON.stringify(posix(path.join(root, "playwright.config.ts")))}).default;`,
        "export default {",
        "  ...base,",
        "  globalSetup: undefined,",
        "  webServer: undefined,",
        `  testDir: ${JSON.stringify(posix(specDir))},`,
        '  testMatch: "retention.spec.ts",',
        "};",
        "",
      ].join("\n"),
    );

    const cli = path.join(path.dirname(require.resolve("@playwright/test/package.json")), "cli.js");
    const env = cleanEnv({
      PW_TEST_HTML_REPORT_OPEN: "never",
      ...(options.inheritedRunId === undefined ? {} : { MGPL_E2E_RUN_ID: options.inheritedRunId }),
    });
    const runOnce = () =>
      spawnSync(process.execPath, [cli, "test", "--config", configPath, "--reporter=list"], {
        cwd: scratch,
        env,
        encoding: "utf8",
        timeout: RUN_TIMEOUT,
      });
    const resultsDir = path.join(scratch, "test-results");
    const runDirectories = () => readdirSync(resultsDir).filter((name) => name.startsWith("run-"));
    const withinResults = (file: string) => {
      const relative = path.relative(resultsDir, file);
      return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
    };
    const checkNames = (names: string[]) => {
      for (const name of names) {
        for (const forbidden of options.forbiddenInNames ?? []) {
          expect(name).not.toContain(forbidden);
        }
      }
    };

    const first = runOnce();
    expect(first.status, `${first.stdout}${first.stderr}`).toBe(1);
    const firstDirectories = runDirectories();
    expect(firstDirectories).toHaveLength(1);
    checkNames(firstDirectories);
    const firstArtifacts = findFiles(resultsDir, "artifact.txt");
    expect(firstArtifacts).toHaveLength(1);
    expect(withinResults(firstArtifacts[0])).toBe(true);
    expect(readFileSync(firstArtifacts[0], "utf8")).toBe(marker);

    // The worker and the main process agree on one artifact folder: the
    // directory the worker reports is the single run directory on disk.
    const reported = readFileSync(path.join(path.dirname(firstArtifacts[0]), "outdir.txt"), "utf8");
    expect(path.basename(reported)).toBe(firstDirectories[0]);

    const second = runOnce();
    expect(second.status, `${second.stdout}${second.stderr}`).toBe(1);
    const secondDirectories = runDirectories();
    expect(secondDirectories).toHaveLength(2);
    expect(new Set(secondDirectories).size).toBe(2);
    expect(secondDirectories).toContain(firstDirectories[0]);
    checkNames(secondDirectories);
    const allArtifacts = findFiles(resultsDir, "artifact.txt");
    expect(allArtifacts).toHaveLength(2);
    expect(allArtifacts.every(withinResults)).toBe(true);
    expect(readFileSync(firstArtifacts[0], "utf8")).toBe(marker);

    expect(readFileSync(path.join(sentinelDir, "sentinel.txt"), "utf8")).toBe("must survive");
  } finally {
    removeQuietly(scratch);
  }
  // Cleanup by the config or by Playwright never reaches the checkout's results.
  expect(rootResultsSnapshot()).toEqual(rootBefore);
}

describe("Playwright artifact retention through the ordinary config", () => {
  it(
    "keeps the first failed run's artifact after a second run with no --output flag",
    () => {
      checkRetention();
    },
    TEST_TIMEOUT,
  );

  it(
    "keeps the first run's artifact when a stale run id is inherited by both invocations",
    () => {
      checkRetention({
        inheritedRunId: "stale-inherited-run-id",
        forbiddenInNames: ["stale-inherited-run-id"],
      });
    },
    TEST_TIMEOUT,
  );

  it.each([
    ["a slash-prefixed traversal", "/../../outside-sentinel"],
    ["a backslash traversal", "..\\..\\outside-sentinel"],
  ])(
    "never turns %s inherited run id into a path",
    (_label, inheritedRunId) => {
      checkRetention({ inheritedRunId, forbiddenInNames: ["outside-sentinel", ".."] });
    },
    TEST_TIMEOUT,
  );
});
