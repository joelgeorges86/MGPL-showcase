"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const Database = require("better-sqlite3");

const repositoryRoot = path.resolve(__dirname, "..");
const sessionPath = path.join(__dirname, "mgpl-gate-session.js");
const CURRENT_SCHEMA_VERSION = 3;
const RUN_ID_PATTERN = /^[0-9a-f]{32}$/;
const MAX_REPORTED_PATHS = 10;

// Threat model: this guard protects against accidental, stale, replayed and
// malformed evidence, and against the supported route of manufacturing a pass
// from caller-asserted data. Only the CLI-only session
// (scripts/mgpl-gate-session.js) records evidence; this module exports no
// recorder. It cannot authenticate execution against a party controlling the
// machine or code already running inside the trusted session; server-side
// required checks remain the trust boundary.
const RUNNERS = {
  powershell: path.join(
    repositoryRoot,
    ".agents",
    "skills",
    "mgpl-gate-runner",
    "scripts",
    "run-gates.ps1",
  ),
  bash: path.join(
    repositoryRoot,
    ".agents",
    "skills",
    "mgpl-gate-runner",
    "scripts",
    "run-gates.sh",
  ),
};
const requiredStagesByScope = Object.freeze({
  local: Object.freeze([
    "AGENTS.md integrity",
    "Environment doctor",
    "TypeScript",
    "Client syntax",
    "Spelling",
    "Unit tests",
    "Security and quality gates",
  ]),
});
const requiredGatesByScope = requiredStagesByScope;
const requiredGates = requiredGatesByScope.local;

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function requireString(value, fieldName) {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string.`);
  }
  return value;
}

function runnerPath(runnerId) {
  requireString(runnerId, "runnerId");
  if (!hasOwn(RUNNERS, runnerId)) {
    throw new Error(`unrecognised gate runner identity '${runnerId}'`);
  }
  return RUNNERS[runnerId];
}

function runnerHash(runnerId) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(runnerPath(runnerId)))
    .digest("hex");
}

function sessionHash() {
  return crypto.createHash("sha256").update(fs.readFileSync(sessionPath)).digest("hex");
}

function resolveDatabasePath(env = process.env, cwd = process.cwd()) {
  const configuredPath = env.DB_PATH;
  if (!configuredPath) return path.resolve(cwd, "mpgl_app.db");
  if (configuredPath === ":memory:") return configuredPath;
  return path.resolve(cwd, configuredPath);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function datasetShapeFailures(dataset) {
  const failures = [];
  if (!isPlainObject(dataset)) return ["dataset provenance is missing"];
  if (typeof dataset.path !== "string" || dataset.path.length === 0) {
    failures.push("dataset provenance path is invalid");
  }
  if (typeof dataset.exists !== "boolean") failures.push("dataset provenance existence is invalid");
  if (typeof dataset.integrityCheck !== "string" || dataset.integrityCheck.length === 0) {
    failures.push("dataset provenance integrity result is invalid");
  }
  if (!isPlainObject(dataset.seedMarker)) {
    failures.push("dataset provenance seed marker state is invalid");
  } else {
    if (typeof dataset.seedMarker.present !== "boolean") {
      failures.push("dataset provenance seed marker presence is invalid");
    }
    if (
      dataset.seedMarker.identifier !== null &&
      typeof dataset.seedMarker.identifier !== "string"
    ) {
      failures.push("dataset provenance seed marker identifier is invalid");
    }
    if (dataset.seedMarker.seededAt !== null && typeof dataset.seedMarker.seededAt !== "string") {
      failures.push("dataset provenance seed marker timestamp is invalid");
    }
  }
  if (!Number.isInteger(dataset.totalRows) || dataset.totalRows < 0) {
    failures.push("dataset provenance total row count is invalid");
  }
  if (!isPlainObject(dataset.rowCounts)) {
    failures.push("dataset provenance row counts are invalid");
  } else {
    let rowCountTotal = 0;
    for (const [tableName, count] of Object.entries(dataset.rowCounts)) {
      if (typeof tableName !== "string" || !Number.isInteger(count) || count < 0) {
        failures.push("dataset provenance row counts are invalid");
        break;
      }
      rowCountTotal += count;
    }
    if (
      Number.isInteger(dataset.totalRows) &&
      dataset.totalRows >= 0 &&
      rowCountTotal !== dataset.totalRows
    ) {
      failures.push("dataset provenance total row count does not match row counts");
    }
  }
  if (isPlainObject(dataset.seedMarker)) {
    const { present, identifier, seededAt } = dataset.seedMarker;
    if (
      present === true &&
      (typeof identifier !== "string" ||
        identifier.length === 0 ||
        typeof seededAt !== "string" ||
        seededAt.length === 0)
    ) {
      failures.push("dataset provenance present seed marker is incomplete");
    }
    if (present === false && (identifier !== null || seededAt !== null)) {
      failures.push("dataset provenance absent seed marker carries metadata");
    }
  }
  return failures;
}

function quoteIdentifier(identifier) {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function datasetProvenance(env = process.env, cwd = process.cwd()) {
  const databasePath = resolveDatabasePath(env, cwd);
  const provenance = {
    path: databasePath,
    exists: fs.existsSync(databasePath),
    integrityCheck: null,
    seedMarker: { present: false, identifier: null, seededAt: null },
    totalRows: 0,
    rowCounts: {},
  };

  if (!provenance.exists) return provenance;

  let db;
  try {
    db = new Database(databasePath, { readonly: true, fileMustExist: true });
    provenance.integrityCheck = db.pragma("integrity_check", { simple: true });
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all();
    for (const { name } of tables) {
      const count = db
        .prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(name)}`)
        .get().count;
      provenance.rowCounts[name] = count;
      provenance.totalRows += count;
    }
    if (provenance.rowCounts.mgpl_seed_marker > 0) {
      const marker = db
        .prepare(
          "SELECT seedIdentifier, seededAt FROM mgpl_seed_marker ORDER BY seededAt DESC LIMIT 1",
        )
        .get();
      if (marker) {
        provenance.seedMarker = {
          present: true,
          identifier: marker.seedIdentifier,
          seededAt: marker.seededAt,
        };
      }
    }
  } catch (error) {
    provenance.integrityCheck = `error: ${error.message}`;
  } finally {
    if (db) db.close();
  }
  return provenance;
}

function rootOf(options) {
  if (typeof options === "string") return path.resolve(options);
  if (options && typeof options.repositoryRoot === "string") {
    return path.resolve(options.repositoryRoot);
  }
  return repositoryRoot;
}

function evidencePathOf(options) {
  if (options && typeof options === "object" && typeof options.evidencePath === "string") {
    return path.resolve(options.evidencePath);
  }
  return path.join(rootOf(options), ".mgpl", "gate-evidence.json");
}

function git(args, root) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: result.status === null ? 1 : result.status,
    stdout: result.stdout || "",
    stderr: (result.stderr || "").trim() || (result.error ? result.error.message : ""),
  };
}

function currentCommit(options) {
  const result = git(["rev-parse", "HEAD"], rootOf(options));
  const commit = result.stdout.trim();
  if (result.status !== 0 || !commit) {
    throw new Error(`Unable to resolve HEAD: ${result.stderr || "unknown git error"}`);
  }
  return commit;
}

// Paths only, never contents. Git -z output is NUL-separated; a rename or copy
// record is the destination followed by the source as the next record.
function dirtyPaths(options) {
  const result = git(
    ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
    rootOf(options),
  );
  if (result.status !== 0) {
    throw new Error(`Unable to inspect worktree: ${result.stderr || "unknown git error"}`);
  }
  const records = result.stdout.split("\0");
  const paths = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.length < 4) continue;
    paths.push(record.slice(3));
    const renamed = "RC".includes(record[0]) || "RC".includes(record[1]);
    if (renamed) {
      index += 1;
      if (index < records.length && records[index] !== "") paths.push(records[index]);
    }
  }
  return paths;
}

function isClean(options) {
  return dirtyPaths(options).length === 0;
}

function formatPaths(paths) {
  const shown = paths.slice(0, MAX_REPORTED_PATHS).map((entry) => JSON.stringify(entry));
  const more = paths.length - shown.length;
  return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
}

function readJsonFile(file) {
  try {
    return { value: JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch (error) {
    if (error && error.code === "ENOENT") return { missing: true };
    return { invalid: true };
  }
}

function readEvidence(file) {
  const read = readJsonFile(file);
  if (read.missing) return { error: "evidence file is missing" };
  if (read.invalid || !isPlainObject(read.value)) return { error: "evidence file is invalid" };
  return read.value;
}

// Reads the latest-attempt pointer and that run's session record.
function readLatestAttempt(options) {
  const root = rootOf(options);
  const latestRead = readJsonFile(path.join(root, ".mgpl", "latest-run.json"));
  if (latestRead.missing) return { error: "latest gate attempt marker is missing" };
  const latest = latestRead.value;
  if (
    latestRead.invalid ||
    !isPlainObject(latest) ||
    typeof latest.runId !== "string" ||
    !RUN_ID_PATTERN.test(latest.runId) ||
    typeof latest.status !== "string"
  ) {
    return { error: "latest gate attempt marker is invalid" };
  }
  const sessionRead = readJsonFile(path.join(root, ".mgpl", "runs", latest.runId, "session.json"));
  if (sessionRead.missing) {
    return { error: "latest gate attempt session record is missing", latest };
  }
  if (sessionRead.invalid || !isPlainObject(sessionRead.value)) {
    return { error: "latest gate attempt session record is invalid", latest };
  }
  return { latest, session: sessionRead.value };
}

function isIsoTimestamp(value) {
  if (typeof value !== "string") return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

// The session record must itself carry the identity and terminal facts of the
// receipt. claimSeq and pid are diagnostic consistency metadata only: they are
// not cryptographic authority and claimSeq is not globally monotonic across
// rolled-back claims. Anything missing, malformed or mismatched fails closed.
function sessionRecordFailures(evidence, attempt) {
  const failures = [];
  const { latest, session } = attempt;
  if (typeof session.runId !== "string" || !RUN_ID_PATTERN.test(session.runId)) {
    failures.push("session record runId is missing or invalid");
  } else {
    if (session.runId !== latest.runId) {
      failures.push("session record runId does not match the latest gate attempt");
    }
    if (session.runId !== evidence.runId) {
      failures.push("session record runId does not match evidence");
    }
  }
  if (typeof session.startCommit !== "string" || session.startCommit.length === 0) {
    failures.push("session record startCommit is missing or invalid");
  } else if (session.startCommit !== evidence.startCommit) {
    failures.push("session record startCommit does not match evidence");
  }
  if (typeof session.runnerId !== "string" || session.runnerId.length === 0) {
    failures.push("session record runnerId is missing or invalid");
  } else if (session.runnerId !== evidence.runnerId) {
    failures.push("session record runnerId does not match evidence");
  }
  if (typeof session.scope !== "string" || session.scope.length === 0) {
    failures.push("session record scope is missing or invalid");
  } else if (session.scope !== evidence.scope) {
    failures.push("session record scope does not match evidence");
  }
  if (!isPositiveInteger(session.claimSeq)) {
    failures.push("session record claimSeq is missing or invalid");
  }
  if (!isPositiveInteger(latest.claimSeq)) {
    failures.push("latest gate attempt claimSeq is missing or invalid");
  } else if (isPositiveInteger(session.claimSeq) && session.claimSeq !== latest.claimSeq) {
    failures.push("session record claimSeq does not match the latest gate attempt");
  }
  if (!isPositiveInteger(session.pid)) {
    failures.push("session record pid is missing or invalid");
  }
  if (session.currentStage !== null) {
    failures.push("session record is not at a terminal stage");
  }
  const scopeKnown =
    typeof evidence.scope === "string" && hasOwn(requiredStagesByScope, evidence.scope);
  if (scopeKnown) {
    const expectedCount = requiredStagesByScope[evidence.scope].length;
    if (session.completedStages !== expectedCount) {
      failures.push(
        `session record completed stage count ${session.completedStages ?? "missing"} does not match the required ${expectedCount}`,
      );
    }
  } else if (!Number.isInteger(session.completedStages)) {
    failures.push("session record completed stage count is missing or invalid");
  }
  if (!isIsoTimestamp(session.startedAt)) {
    failures.push("session record startedAt is missing or invalid");
  }
  if (!isIsoTimestamp(session.updatedAt)) {
    failures.push("session record updatedAt is missing or invalid");
  } else if (
    isIsoTimestamp(session.startedAt) &&
    Date.parse(session.updatedAt) < Date.parse(session.startedAt)
  ) {
    failures.push("session record updated before it started");
  }
  return failures;
}

function runIdentityFailures(evidence) {
  const failures = [];
  if (typeof evidence.runId !== "string" || !RUN_ID_PATTERN.test(evidence.runId)) {
    failures.push("runId must be a 128-bit hexadecimal string");
  }
  if (typeof evidence.startCommit !== "string" || evidence.startCommit.length === 0) {
    failures.push("startCommit must be a string");
  } else if (evidence.startCommit !== evidence.commit) {
    failures.push("evidence startCommit does not match commit");
  }
  return failures;
}

function scopeFailures(evidence) {
  const hasScope =
    typeof evidence.scope === "string" && hasOwn(requiredGatesByScope, evidence.scope);
  if (!hasScope) return [`unrecognised gate scope '${evidence.scope ?? "missing"}'`];
  if (JSON.stringify(evidence.gates) !== JSON.stringify(requiredGatesByScope[evidence.scope])) {
    return [`gate list does not match the '${evidence.scope}' scope contract`];
  }
  return [];
}

function stageFailures(evidence) {
  const failures = [];
  const { stages, scope } = evidence;
  if (!Array.isArray(stages)) return ["stages must be an array"];
  if (typeof scope !== "string" || !hasOwn(requiredStagesByScope, scope)) return failures;
  const names = stages.map((stage) => (isPlainObject(stage) ? stage.name : undefined));
  if (JSON.stringify(names) !== JSON.stringify(requiredStagesByScope[scope])) {
    failures.push(`stage list does not match the '${scope}' scope contract`);
  }
  stages.forEach((stage, index) => {
    if (!isPlainObject(stage)) {
      failures.push(`stage ${index + 1} is invalid`);
      return;
    }
    const label = typeof stage.name === "string" ? stage.name : `#${index + 1}`;
    if (stage.exitCode !== 0) failures.push(`stage '${label}' did not exit with code 0`);
    if (
      !Array.isArray(stage.command) ||
      stage.command.length === 0 ||
      !stage.command.every((part) => typeof part === "string")
    ) {
      failures.push(`stage '${label}' command is invalid`);
    }
    if (!isIsoTimestamp(stage.startedAt) || !isIsoTimestamp(stage.finishedAt)) {
      failures.push(`stage '${label}' timestamps are invalid`);
    } else if (Date.parse(stage.finishedAt) < Date.parse(stage.startedAt)) {
      failures.push(`stage '${label}' finished before it started`);
    }
  });
  return failures;
}

function datasetFailures(evidence) {
  const failures = datasetShapeFailures(evidence.dataset);
  if (evidence.scope === "local" && isPlainObject(evidence.dataset)) {
    if (evidence.dataset.exists !== true) {
      failures.push("dataset provenance reports a missing database");
    }
    if (evidence.dataset.integrityCheck !== "ok") {
      failures.push("dataset provenance reports a failed integrity check");
    }
  }
  return failures;
}

// Read-only, in-memory validation of a candidate receipt before publication.
// It never reads or writes the evidence store.
function validateEvidenceCandidate(candidate, expected = {}) {
  if (!isPlainObject(candidate)) return ["candidate evidence must be an object"];
  const failures = [];
  if (candidate.schemaVersion !== CURRENT_SCHEMA_VERSION) {
    failures.push(
      `evidence schema version ${candidate.schemaVersion ?? "missing"} is not supported; a fresh gate run is required`,
    );
  }
  if (candidate.status !== "passed") failures.push("gate status is not passed");
  failures.push(...runIdentityFailures(candidate));
  if (
    typeof expected.startCommit !== "string" ||
    candidate.startCommit !== expected.startCommit ||
    candidate.commit !== expected.startCommit
  ) {
    failures.push("candidate commit does not match the session start commit");
  }
  if (typeof candidate.runnerId !== "string" || !hasOwn(RUNNERS, candidate.runnerId)) {
    failures.push(`unrecognised gate runner identity '${candidate.runnerId ?? "missing"}'`);
  }
  if (
    typeof expected.runnerSha256 !== "string" ||
    candidate.runnerSha256 !== expected.runnerSha256
  ) {
    failures.push("gate runner hash does not match evidence");
  }
  if (
    typeof expected.sessionSha256 !== "string" ||
    candidate.sessionSha256 !== expected.sessionSha256
  ) {
    failures.push("gate session hash does not match evidence");
  }
  if (typeof candidate.scope !== "string") failures.push("scope must be a string");
  failures.push(...scopeFailures(candidate));
  failures.push(...stageFailures(candidate));
  failures.push(...datasetFailures(candidate));
  return failures;
}

function validateEvidence(options = {}) {
  const requireClean = options.requireClean !== false;
  const requiredScope = options.requiredScope || process.env.MGPL_REQUIRED_SCOPE;
  const evidence = readEvidence(evidencePathOf(options));
  const failures = [];

  if (evidence.error) failures.push(evidence.error);
  if (evidence.schemaVersion !== CURRENT_SCHEMA_VERSION) {
    failures.push(
      `evidence schema version ${evidence.schemaVersion ?? "missing"} is not supported; a fresh gate run is required`,
    );
  }
  if (evidence.status !== "passed") failures.push("gate status is not passed");
  if (evidence.commit !== currentCommit(options)) {
    failures.push("evidence commit does not match HEAD");
  }
  if (typeof evidence.runnerId !== "string") {
    failures.push("runnerId must be a string");
  } else {
    try {
      const expectedRunnerHash = runnerHash(evidence.runnerId);
      if (evidence.runnerSha256 !== expectedRunnerHash) {
        failures.push("gate runner hash does not match evidence");
      }
    } catch (error) {
      failures.push(error.message);
    }
  }
  if (typeof evidence.scope !== "string") failures.push("scope must be a string");
  if (requiredScope && evidence.scope !== requiredScope) {
    failures.push(
      `evidence scope '${evidence.scope ?? "missing"}' does not satisfy required scope '${requiredScope}'`,
    );
  }
  failures.push(...scopeFailures(evidence));
  failures.push(...datasetFailures(evidence));

  failures.push(...runIdentityFailures(evidence));
  failures.push(...stageFailures(evidence));
  try {
    if (evidence.sessionSha256 !== sessionHash()) {
      failures.push("gate session hash does not match evidence");
    }
  } catch (error) {
    failures.push(`gate session cannot be hashed: ${error.message}`);
  }
  const attempt = readLatestAttempt(options);
  if (attempt.error) {
    failures.push(attempt.error);
  } else {
    if (attempt.latest.runId !== evidence.runId) {
      failures.push("evidence runId is not the latest gate attempt");
    }
    if (attempt.latest.status !== "passed") {
      failures.push(`latest gate attempt status is '${attempt.latest.status}', not passed`);
    }
    if (attempt.session.status !== "passed") {
      failures.push(
        `latest gate attempt session status is '${attempt.session.status}', not passed`,
      );
    }
    failures.push(...sessionRecordFailures(evidence, attempt));
  }

  if (requireClean) {
    const dirty = dirtyPaths(options);
    if (dirty.length > 0) {
      failures.push("worktree is not clean");
      failures.push(`dirty paths: ${formatPaths(dirty)}`);
    }
  }

  return failures;
}

function validateRecordInputs(runnerId, scope) {
  if (typeof runnerId !== "string") throw new Error("MGPL_GATE_RUNNER_ID must be a string.");
  if (typeof scope !== "string") throw new Error("MGPL_GATE_SCOPE must be a string.");
  if (!hasOwn(requiredGatesByScope, scope)) {
    throw new Error(
      `MGPL_GATE_SCOPE must be one of: ${Object.keys(requiredGatesByScope).join(", ")}.`,
    );
  }
}

function verifyEvidence() {
  const failures = validateEvidence();
  if (failures.length > 0) {
    console.error(`MGPL push blocked: ${failures.join("; ")}.`);
    process.exitCode = 1;
    return;
  }
  console.log(`MGPL gate evidence verified for ${currentCommit()}.`);
}

if (require.main === module) {
  const command = process.argv[2] || "verify";
  try {
    if (command === "record") {
      throw new Error(
        "evidence is recorded only by scripts/mgpl-gate-session.js, launched by the canonical gate runner; this command does not record.",
      );
    } else if (command === "verify") verifyEvidence();
    else throw new Error(`Unknown command '${command}'. Use 'verify'.`);
  } catch (error) {
    console.error(`MGPL gate guard failed: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  CURRENT_SCHEMA_VERSION,
  RUNNERS,
  requiredGates,
  requiredGatesByScope,
  requiredStagesByScope,
  datasetProvenance,
  resolveDatabasePath,
  validateRecordInputs,
  validateEvidence,
  validateEvidenceCandidate,
  runnerHash,
  sessionHash,
  dirtyPaths,
  isClean,
  currentCommit,
  readLatestAttempt,
};
