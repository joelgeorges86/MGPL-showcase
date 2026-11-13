import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

type GuardOptions = { repositoryRoot?: string; requireClean?: boolean; requiredScope?: string };

type Dataset = {
  path: string;
  exists: boolean;
  integrityCheck: string | null;
  seedMarker: { present: boolean; identifier: string | null; seededAt: string | null };
  totalRows: number;
  rowCounts: Record<string, number>;
};

type GuardModule = {
  CURRENT_SCHEMA_VERSION: number;
  RUNNERS: Record<string, string>;
  requiredGatesByScope: Record<string, string[]>;
  requiredStagesByScope: Record<string, string[]>;
  resolveDatabasePath: (env?: NodeJS.ProcessEnv, cwd?: string) => string;
  validateRecordInputs: (runnerId: unknown, scope: unknown) => void;
  datasetProvenance: (env?: NodeJS.ProcessEnv, cwd?: string) => Dataset;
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

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3") as typeof import("better-sqlite3");
const root = path.resolve(__dirname, "../..");
const guard = require("../../scripts/mgpl-gate-guard.js") as GuardModule;

const RUN_ID = "0123456789abcdef0123456789abcdef";

// Every evidence file, run journal and database used here lives in one owned
// scratch directory outside the checkout. The real .mgpl store is never read,
// written or removed by these tests.
let scratch = "";
let scratchRepo = "";
let tempDbPath = "";
let evidencePath = "";
let headCommit = "";

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete env[key];
  return env;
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

function writeDatabase(withMarker: boolean): void {
  const db = new Database(tempDbPath);
  db.exec("CREATE TABLE sample_rows (id INTEGER PRIMARY KEY, value TEXT NOT NULL);");
  if (withMarker) {
    db.exec(
      "CREATE TABLE mgpl_seed_marker (seedIdentifier TEXT PRIMARY KEY, seededAt TEXT NOT NULL);",
    );
    db.prepare("INSERT INTO sample_rows (id, value) VALUES (1, 'seeded')").run();
    db.prepare("INSERT INTO mgpl_seed_marker (seedIdentifier, seededAt) VALUES (?, ?)").run(
      "mgpl-e2e-v1",
      "2026-09-21T00:00:00.000Z",
    );
  }
  db.close();
}

function removeDatabase(): void {
  rmSync(tempDbPath, { force: true });
  rmSync(`${tempDbPath}-wal`, { force: true });
  rmSync(`${tempDbPath}-shm`, { force: true });
}

function scratchDataset(): Dataset {
  return guard.datasetProvenance({ DB_PATH: tempDbPath }, scratchRepo);
}

type Extras = {
  // Merged over the header the real session writer produces.
  session?: Record<string, unknown> | null;
  latest?: Record<string, unknown> | null;
  // Replaces the whole session record, for malformed-record regressions.
  sessionRaw?: unknown;
};

function stamp(offsetMs: number): string {
  return new Date(Date.now() - 600000 + offsetMs).toISOString();
}

// Writes a receipt plus the latest-run pointer and session record with exactly
// the headers the private session writer produces.
function writeEvidence(overrides: Record<string, unknown> = {}, extras: Extras = {}): void {
  const names = guard.requiredStagesByScope.local;
  const stages = names.map((name, index) => ({
    name,
    command: ["npm", "run", `fixture-${index + 1}`],
    exitCode: 0,
    startedAt: stamp(index * 1000),
    finishedAt: stamp(index * 1000 + 500),
  }));
  const evidence = {
    schemaVersion: guard.CURRENT_SCHEMA_VERSION,
    status: "passed",
    commit: headCommit,
    startCommit: headCommit,
    runId: RUN_ID,
    runnerId: "bash",
    runnerSha256: guard.runnerHash("bash"),
    sessionSha256: guard.sessionHash(),
    scope: "local",
    gates: guard.requiredGatesByScope.local,
    stages,
    dataset: scratchDataset(),
    recordedAt: stamp(9000),
    harness: "mgpl-gate-session",
    model: "repository-canonical-runner",
    ...overrides,
  };
  mkdirSync(path.dirname(evidencePath), { recursive: true });
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));

  const latest =
    extras.latest === null
      ? null
      : { runId: RUN_ID, status: "passed", claimSeq: 1, updatedAt: stamp(9500), ...extras.latest };
  if (latest) {
    writeFileSync(
      path.join(scratchRepo, ".mgpl", "latest-run.json"),
      JSON.stringify(latest, null, 2),
    );
  }
  const sessionRunId = typeof latest?.runId === "string" ? latest.runId : RUN_ID;
  const session =
    extras.sessionRaw !== undefined
      ? extras.sessionRaw
      : extras.session === null
        ? null
        : {
            status: "passed",
            runId: RUN_ID,
            claimSeq: 1,
            pid: 4242,
            startCommit: headCommit,
            runnerId: "bash",
            scope: "local",
            startedAt: stamp(0),
            updatedAt: stamp(9500),
            currentStage: null,
            completedStages: names.length,
            ...extras.session,
          };
  if (session !== null && latest) {
    const runDir = path.join(scratchRepo, ".mgpl", "runs", sessionRunId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(path.join(runDir, "session.json"), JSON.stringify(session, null, 2));
  }
}

function validate(options: GuardOptions = {}): string[] {
  return guard.validateEvidence({ repositoryRoot: scratchRepo, requireClean: false, ...options });
}

beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "mgpl-gate-guard-"));
  scratchRepo = path.join(scratch, "repo");
  tempDbPath = path.join(scratch, "guard-test.db");
  evidencePath = path.join(scratchRepo, ".mgpl", "gate-evidence.json");
  mkdirSync(scratchRepo, { recursive: true });
  gitIn(scratchRepo, ["init", "-q"]);
  writeFileSync(path.join(scratchRepo, ".gitignore"), ".mgpl/\n");
  writeFileSync(path.join(scratchRepo, "tracked.txt"), "tracked\n");
  gitIn(scratchRepo, ["add", "-A"]);
  gitIn(scratchRepo, ["commit", "-q", "-m", "fixture"]);
  headCommit = gitIn(scratchRepo, ["rev-parse", "HEAD"]);
});

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(path.join(scratchRepo, ".mgpl"), { recursive: true, force: true });
  removeDatabase();
  writeDatabase(true);
});

afterEach(() => {
  removeDatabase();
  if (!existsSync(guard.RUNNERS.bash) || !existsSync(guard.RUNNERS.powershell)) {
    throw new Error("Canonical runner disappeared during test.");
  }
});

describe("MGPL gate evidence guard", () => {
  it("keeps its evidence store in an owned scratch root, never the real checkout", () => {
    expect(path.relative(root, evidencePath).startsWith("..")).toBe(true);
    expect(path.relative(root, scratchRepo).startsWith("..")).toBe(true);
  });

  it("exports no recording or execution seam and uses schema 3", () => {
    expect(guard.CURRENT_SCHEMA_VERSION).toBe(3);
    for (const name of ["recordEvidence", "runSession", "runStages", "buildCommand"]) {
      expect(guard).not.toHaveProperty(name);
    }
  });

  it("accepts current-schema Bash evidence for the local scope", () => {
    writeEvidence();
    expect(validate({ requiredScope: "local" })).toEqual([]);
  });

  it("accepts current-schema PowerShell evidence", () => {
    writeEvidence(
      { runnerId: "powershell", runnerSha256: guard.runnerHash("powershell") },
      { session: { runnerId: "powershell" } },
    );
    expect(validate()).toEqual([]);
  });

  it("accepts clean-worktree verification of a valid receipt", () => {
    writeEvidence();
    expect(validate({ requireClean: true })).toEqual([]);
  });

  it("requires the exact ordered gate list for the recorded scope", () => {
    writeEvidence({ gates: ["Unit tests"] });
    expect(validate()).toContain("gate list does not match the 'local' scope contract");
  });

  it("distinguishes seeded marker provenance from an empty unmarked database", () => {
    const seeded = scratchDataset();
    expect(seeded.seedMarker).toEqual({
      present: true,
      identifier: "mgpl-e2e-v1",
      seededAt: "2026-09-21T00:00:00.000Z",
    });
    expect(seeded.totalRows).toBeGreaterThan(0);

    removeDatabase();
    writeDatabase(false);

    const empty = scratchDataset();
    expect(empty.seedMarker.present).toBe(false);
    expect(empty.totalRows).toBe(0);
  });

  it("rejects prior-schema evidence and names the schema version", () => {
    writeEvidence({ schemaVersion: 1 });
    expect(validate()).toContain(
      "evidence schema version 1 is not supported; a fresh gate run is required",
    );
  });

  it("rejects schema version 2 evidence so an old pass cannot be revived", () => {
    writeEvidence({ schemaVersion: 2 });
    expect(validate()).toContain(
      "evidence schema version 2 is not supported; a fresh gate run is required",
    );
  });

  it("rejects an unrecognised runner identity", () => {
    writeEvidence({ runnerId: "unknown" });
    expect(validate()).toContain("unrecognised gate runner identity 'unknown'");
  });

  it("rejects an inherited-property scope name", () => {
    writeEvidence({ scope: "toString", gates: [] });
    expect(validate()).toContain("unrecognised gate scope 'toString'");
  });

  it("rejects ci-scoped evidence because only local evidence is recordable", () => {
    writeEvidence({ scope: "ci", gates: [] });
    expect(validate()).toContain("unrecognised gate scope 'ci'");
  });

  it("rejects evidence with a missing database provenance", () => {
    writeEvidence({ dataset: { exists: false, integrityCheck: null } });
    expect(validate()).toContain("dataset provenance reports a missing database");
  });

  it("rejects evidence with a failed database integrity check", () => {
    writeEvidence({ dataset: { exists: true, integrityCheck: "error: corrupt" } });
    expect(validate()).toContain("dataset provenance reports a failed integrity check");
  });

  it("rejects evidence without an explicit runner identity", () => {
    writeEvidence({ runnerId: null });
    expect(validate()).toContain("runnerId must be a string");
  });

  it.each([["local"], 7, { scope: "local" }])(
    "rejects non-string scope values during verification: %j",
    (scope) => {
      writeEvidence({ scope });
      expect(validate()).toContain("scope must be a string");
    },
  );

  it.each([["bash"], 7, { runnerId: "bash" }])(
    "rejects non-string runnerId values during verification: %j",
    (runnerId) => {
      writeEvidence({ runnerId });
      expect(validate()).toContain("runnerId must be a string");
    },
  );

  it("rejects non-string record inputs before scope or runner lookup", () => {
    for (const value of [["bash"], 7, { runnerId: "bash" }]) {
      expect(() => guard.validateRecordInputs(value, "local")).toThrow(
        "MGPL_GATE_RUNNER_ID must be a string",
      );
    }
    for (const value of [["local"], 7, { scope: "local" }]) {
      expect(() => guard.validateRecordInputs("bash", value)).toThrow(
        "MGPL_GATE_SCOPE must be a string",
      );
    }
  });

  it("resolves database paths exactly like src/db.ts", () => {
    const dbSource = readFileSync(path.join(root, "src", "db.ts"), "utf8");
    expect(dbSource).toContain('process.env.DB_PATH || path.resolve(process.cwd(), "mpgl_app.db")');
    const cwd = path.join(root, "resolver-test-cwd");
    expect(guard.resolveDatabasePath({}, cwd)).toBe(path.resolve(cwd, "mpgl_app.db"));
    expect(guard.resolveDatabasePath({ DB_PATH: "relative.db" }, cwd)).toBe(
      path.resolve(cwd, "relative.db"),
    );
    expect(guard.resolveDatabasePath({ DB_PATH: path.join(cwd, "absolute.db") }, cwd)).toBe(
      path.join(cwd, "absolute.db"),
    );
    expect(guard.resolveDatabasePath({ DB_PATH: ":memory:" }, cwd)).toBe(":memory:");
  });

  it("rejects incomplete dataset provenance shape", () => {
    writeEvidence({ dataset: { exists: true, integrityCheck: "ok" } });
    expect(validate()).toEqual(
      expect.arrayContaining([
        "dataset provenance path is invalid",
        "dataset provenance seed marker state is invalid",
        "dataset provenance total row count is invalid",
        "dataset provenance row counts are invalid",
      ]),
    );
  });

  it("rejects dataset provenance with inconsistent total row count", () => {
    writeEvidence({
      dataset: { ...scratchDataset(), totalRows: 0, rowCounts: { games: 20 } },
    });
    expect(validate()).toContain("dataset provenance total row count does not match row counts");
  });

  it("rejects a present seed marker without identifier or timestamp", () => {
    writeEvidence({
      dataset: {
        ...scratchDataset(),
        seedMarker: { present: true, identifier: null, seededAt: null },
      },
    });
    expect(validate()).toContain("dataset provenance present seed marker is incomplete");
  });

  it("rejects an absent seed marker carrying metadata", () => {
    writeEvidence({
      dataset: {
        ...scratchDataset(),
        seedMarker: {
          present: false,
          identifier: "stale-marker",
          seededAt: "2026-09-21T00:00:00.000Z",
        },
      },
    });
    expect(validate()).toContain("dataset provenance absent seed marker carries metadata");
  });

  it("rejects mismatched runner identity and hash", () => {
    writeEvidence({ runnerId: "powershell", runnerSha256: guard.runnerHash("bash") });
    expect(validate()).toContain("gate runner hash does not match evidence");
  });

  // The runner bytes are changed in an owned copy that the guard is pointed at
  // for the duration of the check, so the real runner files are never touched.
  it.each(["bash", "powershell"])("rejects a modified %s runner", (runnerId) => {
    const original = guard.RUNNERS[runnerId];
    const copy = path.join(scratch, `${runnerId}-runner-copy`);
    copyFileSync(original, copy);
    guard.RUNNERS[runnerId] = copy;
    try {
      writeEvidence(
        { runnerId, runnerSha256: guard.runnerHash(runnerId) },
        { session: { runnerId } },
      );
      expect(validate()).toEqual([]);
      writeFileSync(copy, Buffer.concat([readFileSync(copy), Buffer.from("\n")]));
      expect(validate()).toContain("gate runner hash does not match evidence");
    } finally {
      guard.RUNNERS[runnerId] = original;
    }
  });

  it("preserves stale commit rejection", () => {
    writeEvidence({ commit: "0".repeat(40) });
    const failures = validate();
    expect(failures).toContain("evidence commit does not match HEAD");
    expect(failures).toContain("evidence startCommit does not match commit");
  });

  it("rejects a startCommit that differs from the recorded commit", () => {
    writeEvidence({ startCommit: "f".repeat(40) });
    expect(validate()).toContain("evidence startCommit does not match commit");
  });

  it("preserves dirty worktree rejection and names the offending path, never contents", () => {
    writeEvidence();
    const dirtyName = "dirty marker ünï file.tmp";
    const dirtyFile = path.join(scratchRepo, dirtyName);
    writeFileSync(dirtyFile, "DIRTY-CONTENT-MUST-NOT-APPEAR\n");
    try {
      const failures = validate({ requireClean: true });
      expect(failures).toContain("worktree is not clean");
      expect(failures.some((entry) => entry.includes(JSON.stringify(dirtyName)))).toBe(true);
      expect(failures.join("\n")).not.toContain("DIRTY-CONTENT-MUST-NOT-APPEAR");
    } finally {
      rmSync(dirtyFile, { force: true });
    }
  });

  it("reports rename records destination first, then source, without splitting on spaces", () => {
    gitIn(scratchRepo, ["mv", "tracked.txt", "renamed with spaces.txt"]);
    try {
      expect(guard.dirtyPaths({ repositoryRoot: scratchRepo })).toEqual([
        "renamed with spaces.txt",
        "tracked.txt",
      ]);
      expect(guard.isClean({ repositoryRoot: scratchRepo })).toBe(false);
    } finally {
      gitIn(scratchRepo, ["mv", "renamed with spaces.txt", "tracked.txt"]);
    }
    expect(guard.isClean({ repositoryRoot: scratchRepo })).toBe(true);
  });

  it("treats a Git failure as an error, never as a clean worktree", () => {
    const missing = path.join(scratch, "no-such-directory");
    expect(() => guard.dirtyPaths({ repositoryRoot: missing })).toThrow(
      /Unable to inspect worktree/,
    );
    expect(() => guard.isClean({ repositoryRoot: missing })).toThrow(/Unable to inspect worktree/);
    expect(() => guard.validateEvidence({ repositoryRoot: missing, requireClean: false })).toThrow(
      /Unable to resolve HEAD/,
    );
  });

  it("uses real SHA-256 hashes for both canonical runners and the session", () => {
    for (const runnerId of ["bash", "powershell"]) {
      const expected = createHash("sha256")
        .update(readFileSync(guard.RUNNERS[runnerId]))
        .digest("hex");
      expect(guard.runnerHash(runnerId)).toBe(expected);
    }
    const sessionBytes = readFileSync(path.join(root, "scripts", "mgpl-gate-session.js"));
    expect(guard.sessionHash()).toBe(createHash("sha256").update(sessionBytes).digest("hex"));
  });
});

describe("MGPL gate evidence guard: new schema 3 fields", () => {
  it("rejects a session hash that does not match the session on disk", () => {
    writeEvidence({ sessionSha256: "0".repeat(64) });
    expect(validate()).toContain("gate session hash does not match evidence");
  });

  it("rejects a runId that is not 128-bit hexadecimal", () => {
    writeEvidence({ runId: "not-a-run-id" });
    expect(validate()).toContain("runId must be a 128-bit hexadecimal string");
  });

  it("rejects missing or non-array stages", () => {
    writeEvidence({ stages: undefined });
    expect(validate()).toContain("stages must be an array");
  });

  it("rejects a stage list that is out of order or incomplete", () => {
    const names = guard.requiredStagesByScope.local;
    const reordered = [names[1], names[0], ...names.slice(2)].map((name) => ({
      name,
      command: ["npm", "run", "x"],
      exitCode: 0,
      startedAt: stamp(0),
      finishedAt: stamp(1),
    }));
    writeEvidence({ stages: reordered });
    expect(validate()).toContain("stage list does not match the 'local' scope contract");
    writeEvidence({ stages: reordered.slice(0, 3) });
    expect(validate()).toContain("stage list does not match the 'local' scope contract");
  });

  it("rejects a stage that did not exit with code 0", () => {
    const stages = guard.requiredStagesByScope.local.map((name) => ({
      name,
      command: ["npm", "run", "x"],
      exitCode: name === "Unit tests" ? 1 : 0,
      startedAt: stamp(0),
      finishedAt: stamp(1),
    }));
    writeEvidence({ stages });
    expect(validate()).toContain("stage 'Unit tests' did not exit with code 0");
  });

  it("rejects a stage that finished before it started or has bad timestamps", () => {
    const stages = guard.requiredStagesByScope.local.map((name) => ({
      name,
      command: ["npm", "run", "x"],
      exitCode: 0,
      startedAt: name === "TypeScript" ? stamp(5000) : stamp(0),
      finishedAt: name === "Spelling" ? "yesterday" : stamp(name === "TypeScript" ? 0 : 1),
    }));
    writeEvidence({ stages });
    const failures = validate();
    expect(failures).toContain("stage 'TypeScript' finished before it started");
    expect(failures).toContain("stage 'Spelling' timestamps are invalid");
  });
});

describe("MGPL gate evidence guard: latest-attempt binding", () => {
  it("rejects a receipt when the latest attempt marker is missing", () => {
    writeEvidence({}, { latest: null });
    expect(validate()).toContain("latest gate attempt marker is missing");
  });

  it("rejects a restored receipt when a newer attempt failed", () => {
    writeEvidence({}, { latest: { status: "failed" } });
    expect(validate()).toContain("latest gate attempt status is 'failed', not passed");
  });

  it("rejects a receipt while a newer attempt is started or incomplete", () => {
    writeEvidence({}, { latest: { status: "started" } });
    expect(validate()).toContain("latest gate attempt status is 'started', not passed");
  });

  it("rejects a receipt whose runId is not the latest attempt", () => {
    writeEvidence({}, { latest: { runId: "f".repeat(32) } });
    expect(validate()).toContain("evidence runId is not the latest gate attempt");
  });

  it("rejects a receipt when the latest session record is missing or not passed", () => {
    writeEvidence({}, { session: null });
    expect(validate()).toContain("latest gate attempt session record is missing");
    writeEvidence({}, { session: { status: "running" } });
    expect(validate()).toContain("latest gate attempt session status is 'running', not passed");
  });

  it("rejects a malformed session record containing only a passed status", () => {
    writeEvidence({}, { sessionRaw: { status: "passed" } });
    const failures = validate();
    expect(failures).toEqual(
      expect.arrayContaining([
        "session record runId is missing or invalid",
        "session record startCommit is missing or invalid",
        "session record runnerId is missing or invalid",
        "session record scope is missing or invalid",
        "session record claimSeq is missing or invalid",
        "session record pid is missing or invalid",
        "session record is not at a terminal stage",
        "session record completed stage count missing does not match the required 7",
      ]),
    );
  });

  it("rejects a session record with the wrong runId or startCommit", () => {
    writeEvidence({}, { session: { runId: "f".repeat(32), startCommit: "e".repeat(40) } });
    const failures = validate();
    expect(failures).toContain("session record runId does not match the latest gate attempt");
    expect(failures).toContain("session record runId does not match evidence");
    expect(failures).toContain("session record startCommit does not match evidence");
  });

  it("rejects a session record that disagrees on identity, count or claim", () => {
    writeEvidence(
      {},
      {
        session: {
          runnerId: "powershell",
          scope: "other",
          completedStages: 3,
          currentStage: "Unit tests",
          claimSeq: 9,
        },
      },
    );
    const failures = validate();
    expect(failures).toContain("session record runnerId does not match evidence");
    expect(failures).toContain("session record scope does not match evidence");
    expect(failures).toContain(
      "session record completed stage count 3 does not match the required 7",
    );
    expect(failures).toContain("session record is not at a terminal stage");
    expect(failures).toContain("session record claimSeq does not match the latest gate attempt");
  });
});

describe("MGPL gate evidence guard: candidate validation", () => {
  function candidate(): Record<string, unknown> {
    writeEvidence();
    return JSON.parse(readFileSync(evidencePath, "utf8")) as Record<string, unknown>;
  }

  function expectedFor(value: Record<string, unknown>) {
    return {
      runnerSha256: value.runnerSha256 as string,
      sessionSha256: value.sessionSha256 as string,
      startCommit: value.startCommit as string,
    };
  }

  it("accepts a valid candidate without reading or writing the evidence store", () => {
    const value = candidate();
    const before = readFileSync(evidencePath, "utf8");
    expect(guard.validateEvidenceCandidate(value, expectedFor(value))).toEqual([]);
    expect(readFileSync(evidencePath, "utf8")).toBe(before);
  });

  it("rejects a wrong session hash, wrong stage order and a stale start commit", () => {
    const value = candidate();
    expect(
      guard.validateEvidenceCandidate(
        { ...value, sessionSha256: "0".repeat(64) },
        expectedFor(value),
      ),
    ).toContain("gate session hash does not match evidence");

    const stages = (value.stages as Array<Record<string, unknown>>).slice().reverse();
    expect(guard.validateEvidenceCandidate({ ...value, stages }, expectedFor(value))).toContain(
      "stage list does not match the 'local' scope contract",
    );

    expect(
      guard.validateEvidenceCandidate(value, {
        ...expectedFor(value),
        startCommit: "d".repeat(40),
      }),
    ).toContain("candidate commit does not match the session start commit");
  });
});
