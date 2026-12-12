#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- A one-shot check; synchronous Node APIs keep it small.
// Runs the base app's own tests and fails when a test file fails that isn't on the known list, so a
// base sync, or a hook of ours in a base file, can't hide a new failure (PATCHY.md, "Updating the
// base app"). The known list, patchy-base-tests-known.txt beside this file, holds only test files
// that also fail on the base app before its renaming.
//
//   node scripts/patchy-base-tests.ts                  (pnpm patchy:base-tests: every test file)
//   node scripts/patchy-base-tests.ts --changed <ref>  (only test files whose imports changed since <ref>)
//   node scripts/patchy-base-tests.ts <files...>       (only these)
//   --base <ref>  the base the guard's own test measures against (default origin/desktop-base), as for
//                 `pnpm patchy:guard --base desktop-base` while a newer base is merged but not pushed
//
// A file that fails and isn't on the list runs again on its own with two workers before it counts:
// on a busy machine browser tests time out. The test runner's output goes to a log file the report
// names. Exits 1 on a failure that isn't on the list, or when the run fails outside any test file.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const KNOWN_LIST = NodePath.join(import.meta.dirname, "patchy-base-tests-known.txt");

/** The parts of the test runner's JSON report this check reads. */
export interface TestReport {
  readonly numTotalTestSuites?: number;
  readonly testResults: ReadonlyArray<{ readonly name: string; readonly status: string }>;
}

export interface BaseTestsResult {
  readonly files: number;
  /** Failing test files that aren't on the known list: the check fails on these. */
  readonly unexpected: ReadonlyArray<string>;
  readonly knownFailing: ReadonlyArray<string>;
  /** Known failures that ran and passed: the list can lose them. */
  readonly knownPassing: ReadonlyArray<string>;
  /** The runner failed, but no test file did: an error outside any test, or no report at all. */
  readonly runFailed: boolean;
  readonly ok: boolean;
}

/** Test paths from the known list: one per line, `#` starts a comment. */
export const parseKnownList = (text: string): ReadonlyArray<string> =>
  text
    .split("\n")
    .map((line) => line.replace(/#.*/, "").trim())
    .filter((line) => line.length > 0);

/** Compares a finished run with the known list. Paths in the report are absolute, under `root`. */
export function compareRun(input: {
  readonly root: string;
  readonly report: TestReport | undefined;
  readonly exitCode: number;
  readonly known: ReadonlyArray<string>;
}): BaseTestsResult {
  const results = (input.report?.testResults ?? []).map(({ name, status }) => ({
    file: NodePath.relative(input.root, name).split(NodePath.sep).join("/"),
    status,
  }));
  const failing = [...new Set(results.filter((r) => r.status === "failed").map((r) => r.file))];
  const passing = new Set(results.filter((r) => r.status === "passed").map((r) => r.file));
  const known = new Set(input.known);
  const unexpected = failing.filter((file) => !known.has(file)).sort();
  const runFailed = input.report === undefined || (input.exitCode !== 0 && failing.length === 0);
  return {
    files: results.length,
    unexpected,
    knownFailing: failing.filter((file) => known.has(file)).sort(),
    knownPassing: input.known.filter((file) => passing.has(file)),
    runFailed,
    ok: unexpected.length === 0 && !runFailed,
  };
}

/** The first run's results, with the files run again replaced by their second results. */
export function withRerun(first: TestReport, rerun: TestReport): TestReport {
  const again = new Map(rerun.testResults.map((result) => [result.name, result]));
  return {
    testResults: first.testResults.map((result) => again.get(result.name) ?? result),
  };
}

export function formatResult(
  result: BaseTestsResult,
  log: string,
  passedAlone: ReadonlyArray<string> = [],
): string {
  return [
    `${result.files} test files ran (log: ${log}).`,
    ...(passedAlone.length > 0
      ? [`Failed at first, passed when run again alone (load): ${passedAlone.join(", ")}`]
      : []),
    ...(result.knownFailing.length > 0
      ? [`Known failures, which also fail before renaming: ${result.knownFailing.join(", ")}`]
      : []),
    ...(result.knownPassing.length > 0
      ? [`On the known list but passing now; drop them from it: ${result.knownPassing.join(", ")}`]
      : []),
    ...(result.runFailed
      ? ["The run failed outside any test file, or left no report: read the log."]
      : []),
    ...(result.unexpected.length > 0
      ? [
          `${result.unexpected.length} failing test files not on the known list:`,
          ...result.unexpected,
        ]
      : []),
    result.ok ? "No new failures." : "New failures: fix them, or the rules that caused them.",
  ].join("\n");
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const baseAt = argv.indexOf("--base");
  const base = baseAt === -1 ? undefined : argv[baseAt + 1];
  const args =
    baseAt === -1 ? argv : argv.filter((_, index) => index !== baseAt && index !== baseAt + 1);
  const root = NodeChildProcess.execFileSync("git", ["rev-parse", "--show-toplevel"], {
    encoding: "utf8",
  }).trim();
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "patchy-base-tests-"));
  const log = NodePath.join(dir, "run.log");
  const known = parseKnownList(NodeFS.readFileSync(KNOWN_LIST, "utf8"));
  console.log(
    `Running the base app's tests${argv.length > 0 ? ` (${argv.join(" ")})` : ""}; log: ${log}`,
  );
  const started = Date.now();
  const runTests = (name: string, testArgs: ReadonlyArray<string>) => {
    const reportPath = NodePath.join(dir, `${name}.json`);
    const logFd = NodeFS.openSync(log, "a");
    const run = NodeChildProcess.spawnSync(
      NodePath.join(root, "node_modules/.bin/vp"),
      [
        "test",
        "run",
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${reportPath}`,
        ...testArgs,
      ],
      {
        cwd: root,
        stdio: ["ignore", logFd, logFd],
        env: base === undefined ? process.env : { ...process.env, PATCHY_GUARD_BASE: base },
      },
    );
    NodeFS.closeSync(logFd);
    const report = NodeFS.existsSync(reportPath)
      ? (JSON.parse(NodeFS.readFileSync(reportPath, "utf8")) as TestReport)
      : undefined;
    return { report, exitCode: run.status ?? 1 };
  };
  const first = runTests("report", args);
  let result = compareRun({ root, ...first, known });
  let passedAlone: ReadonlyArray<string> = [];
  if (result.unexpected.length > 0 && first.report !== undefined) {
    const again = runTests("rerun", ["--maxWorkers=2", ...result.unexpected]);
    if (again.report !== undefined) {
      const merged = compareRun({
        root,
        report: withRerun(first.report, again.report),
        exitCode: 0,
        known,
      });
      passedAlone = result.unexpected.filter((file) => !merged.unexpected.includes(file));
      result = merged;
    }
  }
  // Hosted runners discard their temporary files when the job ends.
  if (!result.ok && process.env.CI) console.error(NodeFS.readFileSync(log, "utf8").slice(-32_000));
  console.log(formatResult(result, log, passedAlone));
  console.log(`Took ${Math.round((Date.now() - started) / 60_000)} minutes.`);
  process.exitCode = result.ok ? 0 : 1;
}
