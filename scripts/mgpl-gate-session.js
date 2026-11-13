"use strict";

// CLI-only MGPL gate session (issue #54). It owns a private, fixed seven-stage
// table and a private fixed executor, observes every stage exit itself, and is
// the sole writer of the gate receipt. It exports nothing: there is no
// recorder, executor or stage-table seam for callers. It cannot defend against
// an administrator or code already running inside this process; hosted
// required checks remain the stronger boundary.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const Database = require("better-sqlite3");
const guard = require("./mgpl-gate-guard.js");

const LOCK_ATTEMPTS = 50;
const LOCK_INTERVAL_MS = 50;
const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
const MAX_REPORTED_PATHS = 50;
const OPTION_NAMES = ["runner-id", "scope", "doppler", "bash", "node", "repository-root"];

class Refusal extends Error {}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function nowIso() {
  return new Date().toISOString();
}

function isBusy(error) {
  return (
    Boolean(error) && typeof error.code === "string" && /^SQLITE_(BUSY|LOCKED)/.test(error.code)
  );
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value, tag) {
  const temporary = `${file}.${tag}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  let lastError;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.renameSync(temporary, file);
      return;
    } catch (error) {
      lastError = error;
      sleep(50);
    }
  }
  try {
    fs.rmSync(temporary, { force: true });
  } catch {
    // best effort; the original error is reported
  }
  throw lastError;
}

function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!name.startsWith("--") || !OPTION_NAMES.includes(name.slice(2))) {
      throw new Error(`unknown option '${name}'`);
    }
    if (typeof value !== "string" || value === "" || value.startsWith("--")) {
      throw new Error(`${name} requires a value`);
    }
    parsed[name.slice(2)] = value;
  }
  for (const required of ["runner-id", "scope", "doppler", "bash"]) {
    if (!parsed[required]) throw new Error(`--${required} is required`);
  }
  return parsed;
}

// Interprocess mutex: SQLite's OS file lock, held by keeping BEGIN IMMEDIATE
// open for the whole admitted attempt. The OS releases it if the process dies,
// so a contender never steals a live transaction. pid and claimSeq are
// diagnostic metadata only.
function acquireLock(file, runId) {
  const db = new Database(file, { timeout: 0 });
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try {
      db.exec(
        "CREATE TABLE IF NOT EXISTS attempt_lock (id INTEGER PRIMARY KEY CHECK (id = 1), runId TEXT NOT NULL, pid INTEGER NOT NULL, claimSeq INTEGER NOT NULL)",
      );
      db.exec("BEGIN IMMEDIATE");
      const previous = db.prepare("SELECT claimSeq FROM attempt_lock WHERE id = 1").get();
      const claimSeq = (previous ? previous.claimSeq : 0) + 1;
      db.prepare(
        "INSERT INTO attempt_lock (id, runId, pid, claimSeq) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET runId = excluded.runId, pid = excluded.pid, claimSeq = excluded.claimSeq",
      ).run(runId, process.pid, claimSeq);
      return { db, claimSeq };
    } catch (error) {
      if (db.inTransaction) db.exec("ROLLBACK");
      if (!isBusy(error)) {
        db.close();
        throw error;
      }
      sleep(LOCK_INTERVAL_MS);
    }
  }
  db.close();
  throw new Refusal(
    `another gate attempt holds the attempt lock (waited ${LOCK_ATTEMPTS} x ${LOCK_INTERVAL_MS}ms); no gate state was changed`,
  );
}

function releaseLock(db) {
  try {
    if (db.inTransaction) {
      try {
        db.exec("COMMIT");
      } catch {
        db.exec("ROLLBACK");
      }
    }
  } finally {
    db.close();
  }
}

function buildStages(tools) {
  const { npm, doppler, bash } = tools;
  const viaDoppler = (...rest) => [doppler, "run", "--", ...rest];
  return [
    { name: "AGENTS.md integrity", argv: [npm, "run", "check:agents"] },
    { name: "Environment doctor", argv: [npm, "run", "doctor"] },
    { name: "TypeScript", argv: viaDoppler(npm, "run", "test:types") },
    { name: "Client syntax", argv: viaDoppler(npm, "run", "test:client") },
    { name: "Spelling", argv: viaDoppler(npm, "run", "test:spell") },
    { name: "Unit tests", argv: viaDoppler(npm, "run", "test:unit") },
    { name: "Security and quality gates", argv: viaDoppler(bash, "gates/run-all.sh") },
  ];
}

function slugOf(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function gateNodeOptions() {
  const flag = "--use-system-ca";
  const current = process.env.NODE_OPTIONS;
  if (!current || current.trim() === "") return flag;
  return current.split(/\s+/).includes(flag) ? current : `${current.trim()} ${flag}`;
}

function launch(argv, root, nodePath) {
  let [command, ...rest] = argv;
  if (command.endsWith(".js")) {
    rest = [command, ...rest];
    command = nodePath;
  }
  return spawnSync(command, rest, {
    cwd: root,
    env: { ...process.env, NODE_OPTIONS: gateNodeOptions() },
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: MAX_CAPTURE_BYTES,
    shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(command),
  });
}

function runAttempt({ args, root, runId, claimSeq, lockDb }) {
  const mgplDir = path.join(root, ".mgpl");
  const latestPath = path.join(mgplDir, "latest-run.json");
  const evidencePath = path.join(mgplDir, "gate-evidence.json");
  const archiveDir = path.join(mgplDir, "archive");
  const runDir = path.join(mgplDir, "runs", runId);
  const stagesDir = path.join(runDir, "stages");
  const sessionFile = path.join(runDir, "session.json");
  const runnerLog = path.join(runDir, "runner.log");
  const nodePath = args.node || process.execPath;
  const session = {
    status: "started",
    runId,
    claimSeq,
    pid: process.pid,
    startCommit: null,
    runnerId: args["runner-id"],
    scope: args.scope,
    startedAt: nowIso(),
  };
  let marked = false;

  const log = (message) => {
    console.log(message);
    try {
      fs.appendFileSync(runnerLog, `${message}\n`, "utf8");
    } catch {
      // the console line remains the record if the run log is unavailable
    }
  };
  const stillOwner = () => {
    const row = lockDb.prepare("SELECT runId, claimSeq FROM attempt_lock WHERE id = 1").get();
    if (!row || row.runId !== runId || row.claimSeq !== claimSeq) return false;
    if (!marked) return true;
    const latest = readJson(latestPath);
    return Boolean(latest) && latest.runId === runId;
  };
  const requireOwnership = () => {
    if (!stillOwner()) {
      throw new Refusal(`run ${runId} no longer owns the gate attempt; terminal write refused`);
    }
  };
  const saveSession = (patch) => {
    requireOwnership();
    Object.assign(session, patch, { updatedAt: nowIso() });
    writeJsonAtomic(sessionFile, session, runId);
  };
  const saveLatest = (status) => {
    requireOwnership();
    writeJsonAtomic(latestPath, { runId, status, claimSeq, updatedAt: nowIso() }, runId);
    marked = true;
  };
  const fail = (summary, diagnostic) => {
    log(`MGPL gate session failed: ${summary}`);
    try {
      requireOwnership();
      writeJsonAtomic(
        path.join(runDir, "diagnostic.json"),
        { runId, failedAt: nowIso(), summary, ...diagnostic },
        runId,
      );
      saveSession({ status: "failed", failure: summary });
      saveLatest("failed");
    } catch (error) {
      console.error(`MGPL gate session could not record the failure: ${error.message}`);
    }
    return 1;
  };
  const safeDirtyPaths = () => {
    try {
      const paths = guard.dirtyPaths({ repositoryRoot: root });
      return { dirtyPaths: paths.slice(0, MAX_REPORTED_PATHS), dirtyPathCount: paths.length };
    } catch (error) {
      return { dirtyPathsError: error.message };
    }
  };

  // Invalidate the previous pass before any Git or preflight work.
  try {
    if (fs.existsSync(evidencePath)) {
      let commitPart = "unknown";
      const prior = readJson(evidencePath);
      if (prior && typeof prior.commit === "string" && /^[0-9a-f]{7,64}$/.test(prior.commit)) {
        commitPart = prior.commit;
      }
      fs.mkdirSync(archiveDir, { recursive: true });
      const target = path.join(archiveDir, `gate-evidence-${commitPart}-${runId}.json`);
      if (fs.existsSync(target)) throw new Error("archive target already exists");
      fs.renameSync(evidencePath, target);
    }
    fs.mkdirSync(stagesDir, { recursive: true });
    saveSession({});
    saveLatest("started");
  } catch (error) {
    console.error(`MGPL gate session could not start the attempt: ${error.message}`);
    return 1;
  }

  try {
    log(`MGPL gate session ${runId} started.`);
    let startCommit;
    try {
      startCommit = guard.currentCommit(root);
    } catch (error) {
      return fail(error.message, { phase: "git-head" });
    }
    saveSession({ startCommit });

    const runnerId = args["runner-id"];
    const scope = args.scope;
    if (!Object.prototype.hasOwnProperty.call(guard.RUNNERS, runnerId)) {
      return fail(`unrecognised gate runner identity '${runnerId}'`, { phase: "preflight" });
    }
    if (!Object.prototype.hasOwnProperty.call(guard.requiredStagesByScope, scope)) {
      return fail(`unrecognised gate scope '${scope}'`, { phase: "preflight" });
    }
    for (const [label, executable] of [
      ["doppler", args.doppler],
      ["bash", args.bash],
      ["node", nodePath],
    ]) {
      if (!fs.existsSync(executable)) {
        return fail(`resolved ${label} executable does not exist`, { phase: "preflight" });
      }
    }
    const stages = buildStages({
      npm: process.platform === "win32" ? "npm.cmd" : "npm",
      doppler: args.doppler,
      bash: args.bash,
    });
    if (
      JSON.stringify(stages.map((stage) => stage.name)) !==
      JSON.stringify(guard.requiredStagesByScope[scope])
    ) {
      return fail("the session stage table does not match the scope contract", {
        phase: "preflight",
      });
    }

    const completed = [];
    for (let index = 0; index < stages.length; index += 1) {
      const stage = stages[index];
      log("");
      log(`=== ${stage.name} ===`);
      saveSession({
        status: "running",
        currentStage: stage.name,
        completedStages: completed.length,
      });
      const startedAt = nowIso();
      const result = launch(stage.argv, root, nodePath);
      const finishedAt = nowIso();
      const prefix = path.join(
        stagesDir,
        `${String(index + 1).padStart(2, "0")}-${slugOf(stage.name)}`,
      );
      fs.writeFileSync(`${prefix}.stdout.log`, result.stdout || "", "utf8");
      fs.writeFileSync(`${prefix}.stderr.log`, result.stderr || "", "utf8");
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      if (result.error || result.status !== 0) {
        return fail(`${stage.name} failed`, {
          phase: "stage",
          failingStage: stage.name,
          stageIndex: index + 1,
          exitCode: result.status,
          signal: result.signal || null,
          spawnError: result.error ? result.error.message : null,
          command: stage.argv,
          ...safeDirtyPaths(),
        });
      }
      completed.push({
        name: stage.name,
        command: stage.argv,
        exitCode: 0,
        startedAt,
        finishedAt,
      });
    }

    let finalCommit;
    try {
      finalCommit = guard.currentCommit(root);
    } catch (error) {
      return fail(error.message, { phase: "git-head-final" });
    }
    if (finalCommit !== startCommit) {
      return fail("HEAD changed during the gate run", {
        phase: "final-checks",
        startCommit,
        finalCommit,
      });
    }
    let dirty;
    try {
      dirty = guard.dirtyPaths({ repositoryRoot: root });
    } catch (error) {
      return fail(error.message, { phase: "worktree" });
    }
    if (dirty.length > 0) {
      return fail("worktree is not clean after the gate chain", {
        phase: "final-checks",
        dirtyPaths: dirty.slice(0, MAX_REPORTED_PATHS),
        dirtyPathCount: dirty.length,
      });
    }
    const dataset = guard.datasetProvenance(process.env, root);
    if (!dataset.exists) {
      return fail("database is missing", { phase: "final-checks" });
    }
    if (dataset.integrityCheck !== "ok") {
      return fail("database integrity check failed", { phase: "final-checks" });
    }

    const runnerSha256 = guard.runnerHash(runnerId);
    const sessionSha256 = guard.sessionHash();
    const candidate = {
      schemaVersion: guard.CURRENT_SCHEMA_VERSION,
      status: "passed",
      commit: finalCommit,
      startCommit,
      runId,
      runnerId,
      runnerSha256,
      sessionSha256,
      scope,
      gates: guard.requiredStagesByScope[scope],
      stages: completed,
      dataset,
      recordedAt: nowIso(),
      harness: "mgpl-gate-session",
      model: "repository-canonical-runner",
    };
    const candidateFailures = guard.validateEvidenceCandidate(candidate, {
      runnerSha256,
      sessionSha256,
      startCommit,
    });
    if (candidateFailures.length > 0) {
      return fail(`candidate evidence failed validation: ${candidateFailures.join("; ")}`, {
        phase: "candidate-validation",
      });
    }

    saveLatest("passed");
    saveSession({ status: "passed", currentStage: null, completedStages: completed.length });
    requireOwnership();
    writeJsonAtomic(evidencePath, candidate, runId);
    log("");
    log("All MGPL gates passed.");
    log(`Recorded green MGPL gate evidence for ${startCommit} (run ${runId}).`);
    return 0;
  } catch (error) {
    if (error instanceof Refusal) {
      console.error(`MGPL gate session refused: ${error.message}`);
      return 1;
    }
    return fail(`unexpected error: ${error.message}`, { phase: "unexpected" });
  }
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`MGPL gate session usage error: ${error.message}`);
    return 2;
  }
  const root = path.resolve(args["repository-root"] || process.cwd());
  const runId = crypto.randomBytes(16).toString("hex");
  let lock;
  try {
    fs.mkdirSync(path.join(root, ".mgpl"), { recursive: true });
    lock = acquireLock(path.join(root, ".mgpl", "attempt-lock.db"), runId);
  } catch (error) {
    if (error instanceof Refusal) {
      console.error(`MGPL gate session refused: ${error.message}`);
      return 3;
    }
    console.error(`MGPL gate session could not start: ${error.message}`);
    return 1;
  }
  try {
    return runAttempt({ args, root, runId, claimSeq: lock.claimSeq, lockDb: lock.db });
  } finally {
    releaseLock(lock.db);
  }
}

if (require.main === module) {
  process.exitCode = main();
}
