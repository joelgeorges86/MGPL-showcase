import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { filePaths, main } from "../../scripts/check-gate-runner-consistency.js";

const repositoryRoot = path.resolve(__dirname, "../..");
const checkerPath = path.join(repositoryRoot, "scripts", "check-gate-runner-consistency.js");
const fixtureRoots: string[] = [];
const requiredFixtureFiles: string[] = Object.values(filePaths(repositoryRoot));

const validInstructions =
  "The gate helper runs AGENTS.md integrity, environment doctor, TypeScript, client syntax, CSpell, unit tests, and `gates/run-all.sh` via explicitly resolved Git Bash. The gate helper does not run Playwright. Hosted CI workflows own the full Playwright E2E suite, and a local helper pass does not replace it. Targeted local Playwright diagnosis, for example of one spec, remains optional; it is not part of the canonical chain and does not replace hosted E2E.";

function createFixture(instructions = validInstructions) {
  const fixtureRoot = mkdtempSync(path.join(tmpdir(), "mgpl-gate-runner-consistency-"));
  fixtureRoots.push(fixtureRoot);

  for (const source of requiredFixtureFiles) {
    const destination = path.join(fixtureRoot, path.relative(repositoryRoot, source));
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(source, destination);
  }

  writeInstructions(fixtureRoot, instructions);
  return fixtureRoot;
}

function writeInstructions(fixtureRoot: string, instructions: string) {
  const clineDirectory = path.join(fixtureRoot, ".vscode");
  mkdirSync(clineDirectory, { recursive: true });
  writeFileSync(
    path.join(clineDirectory, "cline.json"),
    `${JSON.stringify({ customInstructions: instructions }, null, 2)}\n`,
    "utf8",
  );
}

// Rewrites one fixture file and asserts the edit really changed it, so a
// mutation that silently does nothing cannot pass a negative test. The
// repository copy is never modified.
function editFixtureFile(
  fixtureRoot: string,
  segments: string[],
  edit: (text: string) => string,
): void {
  const target = path.join(fixtureRoot, ...segments);
  const before = readFileSync(target, "utf8");
  const after = edit(before);
  expect(after).not.toBe(before);
  writeFileSync(target, after, "utf8");
}

// Rewrites a fixture file without requiring a change. Used to restyle text
// that may already be in the requested style.
function rewriteFixtureFile(
  fixtureRoot: string,
  segments: string[],
  edit: (text: string) => string,
): string {
  const target = path.join(fixtureRoot, ...segments);
  const after = edit(readFileSync(target, "utf8"));
  writeFileSync(target, after, "utf8");
  return after;
}

const runnerDirectory = [".agents", "skills", "mgpl-gate-runner", "scripts"];
const sessionSegments = ["scripts", "mgpl-gate-session.js"];
const pullRequestSegments = [".github", "workflows", "pull-request-validation.yml"];

const STAGE_NAMES = [
  "AGENTS.md integrity",
  "Environment doctor",
  "TypeScript",
  "Client syntax",
  "Spelling",
  "Unit tests",
  "Security and quality gates",
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Matches a stage name property in any quote style and spacing the formatter
// or an author may produce.
function stageNamePattern(names = STAGE_NAMES): RegExp {
  return new RegExp(`name:\\s*(['"])(${names.map(escapeRegExp).join("|")})\\1`, "g");
}

function restyleStageNames(text: string, quote: string, gap: string): string {
  return text.replace(
    stageNamePattern(),
    (_match, _quote: string, name: string) => `name:${gap}${quote}${name}${quote}`,
  );
}

function countStageNames(text: string): number {
  return (text.match(stageNamePattern()) || []).length;
}

// The checker compares the complete ordered seven-element table and reports
// both the expected table and the table it actually found.
function expectedStageDiagnostic(found: string[]): string {
  return `mgpl-gate-session.js must define exactly the fixed seven stages in order (${STAGE_NAMES.join(" > ")}); found ${found.length === 0 ? "none" : found.join(" > ")}`;
}

function runChecker(root?: string) {
  const output: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const capture = (...messages: unknown[]) => {
    output.push(messages.map(String).join(" "));
  };
  console.log = capture;
  console.error = capture;

  try {
    main(root);
    return { output };
  } catch (error) {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
      output,
    };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

afterEach(() => {
  for (const fixtureRoot of fixtureRoots.splice(0)) {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

describe("check-gate-runner-consistency", () => {
  it("accepts corrected helper, hosted ownership, and optional diagnosis guidance", () => {
    const result = runChecker(createFixture());

    expect(result.error).toBeUndefined();
    expect(result.output).toContain("Gate-runner consistency passed.");
  });

  it("passes through its no-argument API and CLI entry point", () => {
    const apiResult = runChecker();
    const cliResult = spawnSync(process.execPath, [checkerPath], {
      cwd: repositoryRoot,
      encoding: "utf8",
    });

    expect(apiResult.error).toBeUndefined();
    expect(apiResult.output).toContain("Gate-runner consistency passed.");
    expect(cliResult.error).toBeUndefined();
    expect(cliResult.status).toBe(0);
    expect(String(cliResult.stdout)).toContain("Gate-runner consistency passed.");
  });

  it("includes the gate session in the files the checker reads", () => {
    expect(filePaths(repositoryRoot).session).toBe(path.join(repositoryRoot, ...sessionSegments));
  });

  it("rejects the verbatim stale helper guidance", () => {
    const staleSentence =
      "The gate helper runs doctor, TypeScript, client syntax, spelling, unit tests, Playwright with exactly one worker, and `gates/run-all.sh` via explicitly resolved Git Bash.";
    const result = runChecker(createFixture(staleSentence));

    expect(result.error?.message).toContain(".vscode/cline.json customInstructions");
    expect(result.error?.message).toContain(staleSentence.slice(0, -1));
    expect(result.error?.message).toContain("does not run Playwright");
    expect(result.error?.message).toContain("hosted CI owns the full E2E suite");
    expect(result.error?.message).toContain("local diagnosis is optional");
  });

  it.each([
    ["missing file", undefined, "is missing"],
    ["invalid JSON", "{", "contains invalid JSON"],
    ["non-object top level", "[]", "top-level value must be an object"],
    ["missing customInstructions", "{}", "customInstructions is missing"],
    [
      "non-string customInstructions",
      '{"customInstructions":false}',
      "customInstructions must be a string",
    ],
    [
      "blank customInstructions",
      '{"customInstructions":" \\n\\t"}',
      "customInstructions must not be blank",
    ],
  ])("rejects %s", (_name, contents, expectedMessage) => {
    const fixtureRoot = createFixture();
    const clinePath = path.join(fixtureRoot, ".vscode", "cline.json");

    if (contents === undefined) {
      unlinkSync(clinePath);
    } else {
      writeFileSync(clinePath, contents, "utf8");
    }

    const result = runChecker(fixtureRoot);

    expect(result.error?.message).toContain(".vscode/cline.json");
    expect(result.error?.message).toContain(expectedMessage);
    expect(result.error?.message).toMatch(/add|fix|set|replace|provide/i);
  });

  it("preserves existing failures before validating valid and invalid cline instructions", () => {
    const expectedMessage = "run-gates.ps1 must not execute Playwright; CI owns E2E execution";

    for (const contents of [validInstructions, "{"]) {
      const fixtureRoot = createFixture();
      writeFileSync(
        path.join(fixtureRoot, ".agents", "skills", "mgpl-gate-runner", "scripts", "run-gates.ps1"),
        "Playwright E2E",
        "utf8",
      );

      if (contents === "{") {
        writeFileSync(path.join(fixtureRoot, ".vscode", "cline.json"), contents, "utf8");
      }

      const result = runChecker(fixtureRoot);

      expect(result.error?.message).toBe(expectedMessage);
    }
  });
});

describe("check-gate-runner-consistency: gate session ownership of recording", () => {
  it("rejects a missing gate session file", () => {
    const fixtureRoot = createFixture();
    unlinkSync(path.join(fixtureRoot, ...sessionSegments));

    const result = runChecker(fixtureRoot);

    expect(result.error?.message).toContain("Required gate-runner file is missing");
    expect(result.error?.message).toContain(path.join(...sessionSegments));
  });

  it.each([
    ["run-gates.ps1", "scripts/mgpl-gate-session.js", "run-gates.ps1 must launch"],
    ["run-gates.sh", "scripts/mgpl-gate-session.js", "run-gates.sh must launch"],
  ])("rejects %s without a session launch", (runner, needle, expectedMessage) => {
    const fixtureRoot = createFixture();
    editFixtureFile(fixtureRoot, [...runnerDirectory, runner], (text) =>
      text.split(needle).join("scripts/something-else.js"),
    );

    const result = runChecker(fixtureRoot);

    expect(result.error?.message).toContain(expectedMessage);
    expect(result.error?.message).toContain("scripts/mgpl-gate-session.js");
  });

  it.each(["run-gates.ps1", "run-gates.sh"])(
    "rejects %s invoking the guard record command",
    (runner) => {
      const fixtureRoot = createFixture();
      editFixtureFile(fixtureRoot, [...runnerDirectory, runner], (text) =>
        text.concat("\nnode scripts/mgpl-gate-guard.js record\n"),
      );

      const result = runChecker(fixtureRoot);

      expect(result.error?.message).toContain(
        `${runner} must not invoke mgpl-gate-guard.js record`,
      );
    },
  );

  it("rejects a runner that passes identity through ambient variables", () => {
    const fixtureRoot = createFixture();
    editFixtureFile(fixtureRoot, [...runnerDirectory, "run-gates.sh"], (text) =>
      text.concat("\nexport MGPL_GATE_RUNNER_ID=bash\n"),
    );

    const result = runChecker(fixtureRoot);

    expect(result.error?.message).toContain("run-gates.sh must pass runner identity and scope");
  });

  it("rejects a session that invokes the guard record command", () => {
    const fixtureRoot = createFixture();
    editFixtureFile(fixtureRoot, sessionSegments, (text) =>
      text.concat("\n// node scripts/mgpl-gate-guard.js record\n"),
    );

    const result = runChecker(fixtureRoot);

    expect(result.error?.message).toContain(
      "mgpl-gate-session.js must not invoke mgpl-gate-guard.js record",
    );
  });

  it("rejects a session that exports a recording function", () => {
    const fixtureRoot = createFixture();
    editFixtureFile(fixtureRoot, sessionSegments, (text) =>
      text.concat("\nmodule.exports = { runSession() {} };\n"),
    );

    const result = runChecker(fixtureRoot);

    expect(result.error?.message).toContain("must export no recording, executor or stage-table");
  });

  it("rejects a session that is not command-line only", () => {
    const fixtureRoot = createFixture();
    editFixtureFile(fixtureRoot, sessionSegments, (text) =>
      text.split("require.main === module").join("true"),
    );

    const result = runChecker(fixtureRoot);

    expect(result.error?.message).toContain("must run only as a command-line entry point");
  });
});

describe("check-gate-runner-consistency: fixed seven-stage table", () => {
  const styles: Array<[string, string, string]> = [
    ["single quotes", "'", " "],
    ["double quotes", '"', " "],
    ["single quotes without a space", "'", ""],
    ["double quotes with wide spacing", '"', "   "],
  ];

  it("starts from a real session whose stage table the checker can find", () => {
    const text = readFileSync(path.join(repositoryRoot, ...sessionSegments), "utf8");
    expect(countStageNames(text)).toBeGreaterThanOrEqual(STAGE_NAMES.length);
  });

  it.each(styles)("accepts a valid stage table written with %s", (_label, quote, gap) => {
    const fixtureRoot = createFixture();
    const restyled = rewriteFixtureFile(fixtureRoot, sessionSegments, (text) =>
      restyleStageNames(text, quote, gap),
    );
    // The fixture really carries the requested style for every stage.
    expect(countStageNames(restyled)).toBeGreaterThanOrEqual(STAGE_NAMES.length);
    expect(restyled).toContain(`name:${gap}${quote}Spelling${quote}`);

    const result = runChecker(fixtureRoot);

    expect(result.error).toBeUndefined();
    expect(result.output).toContain("Gate-runner consistency passed.");
  });

  it.each(styles)("rejects a missing Spelling stage written with %s", (_label, quote, gap) => {
    const fixtureRoot = createFixture();
    rewriteFixtureFile(fixtureRoot, sessionSegments, (text) => restyleStageNames(text, quote, gap));
    editFixtureFile(fixtureRoot, sessionSegments, (text) =>
      text.replace(stageNamePattern(["Spelling"]), "label: 'Spelling'"),
    );

    const result = runChecker(fixtureRoot);

    expect(result.error?.message).toBe(
      expectedStageDiagnostic(STAGE_NAMES.filter((name) => name !== "Spelling")),
    );
  });

  it.each(styles)("rejects a renamed Spelling stage written with %s", (_label, quote, gap) => {
    const fixtureRoot = createFixture();
    rewriteFixtureFile(fixtureRoot, sessionSegments, (text) => restyleStageNames(text, quote, gap));
    editFixtureFile(fixtureRoot, sessionSegments, (text) =>
      text.replace(stageNamePattern(["Spelling"]), `name:${gap}${quote}Spell${quote}`),
    );

    const result = runChecker(fixtureRoot);

    expect(result.error?.message).toBe(
      expectedStageDiagnostic(STAGE_NAMES.map((name) => (name === "Spelling" ? "Spell" : name))),
    );
  });

  it("rejects an unquoted stage name", () => {
    const fixtureRoot = createFixture();
    editFixtureFile(fixtureRoot, sessionSegments, (text) =>
      text.replace(stageNamePattern(["Spelling"]), "name: Spelling"),
    );

    const result = runChecker(fixtureRoot);

    expect(result.error?.message).toBe(
      expectedStageDiagnostic(STAGE_NAMES.filter((name) => name !== "Spelling")),
    );
  });

  it.each(styles)("rejects reordered stages written with %s", (_label, quote, gap) => {
    const fixtureRoot = createFixture();
    rewriteFixtureFile(fixtureRoot, sessionSegments, (text) => restyleStageNames(text, quote, gap));
    editFixtureFile(fixtureRoot, sessionSegments, (text) =>
      text.replace(
        stageNamePattern(["Spelling", "Unit tests"]),
        (_match, _quote: string, name: string) =>
          `name:${gap}${quote}${name === "Spelling" ? "Unit tests" : "Spelling"}${quote}`,
      ),
    );

    const result = runChecker(fixtureRoot);

    expect(result.error?.message).toBe(
      expectedStageDiagnostic(
        STAGE_NAMES.map((name) =>
          name === "Spelling" ? "Unit tests" : name === "Unit tests" ? "Spelling" : name,
        ),
      ),
    );
  });

  it("rejects an extra stage name replacing a required one", () => {
    const fixtureRoot = createFixture();
    editFixtureFile(fixtureRoot, sessionSegments, (text) =>
      text.replace(stageNamePattern(["Client syntax"]), "name: 'Client syntax extra'"),
    );

    const result = runChecker(fixtureRoot);

    expect(result.error?.message).toBe(
      expectedStageDiagnostic(
        STAGE_NAMES.map((name) => (name === "Client syntax" ? "Client syntax extra" : name)),
      ),
    );
  });

  it("rejects a session whose stage table cannot be found at all", () => {
    const fixtureRoot = createFixture();
    editFixtureFile(fixtureRoot, sessionSegments, (text) =>
      text.replace(stageNamePattern(), "label: 'stage'"),
    );

    const result = runChecker(fixtureRoot);

    expect(result.error?.message).toBe(expectedStageDiagnostic([]));
  });
});

describe("check-gate-runner-consistency: browser artifact retention upload", () => {
  it("rejects a failure upload without if-no-files-found: error", () => {
    const fixtureRoot = createFixture();
    editFixtureFile(fixtureRoot, pullRequestSegments, (text) => {
      const marker = "path: test-results/";
      const index = text.indexOf(marker);
      expect(index).toBeGreaterThan(-1);
      const rest = text.slice(index).replace(/^ {10}if-no-files-found: error[ \t]*\r?\n/m, "");
      return text.slice(0, index) + rest;
    });

    const result = runChecker(fixtureRoot);

    expect(result.error?.message).toContain("set if-no-files-found: error");
  });

  it("rejects a failure upload that overwrites artifacts", () => {
    const fixtureRoot = createFixture();
    editFixtureFile(fixtureRoot, pullRequestSegments, (text) =>
      text.replace("path: test-results/", "path: test-results/\n          overwrite: true"),
    );

    const result = runChecker(fixtureRoot);

    expect(result.error?.message).toContain("not overwrite artifacts");
  });
});
