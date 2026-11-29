import { expect, it } from "vite-plus/test";

import { compareRun, parseKnownList, withRerun } from "./patchy-base-tests.ts";

const root = "/repo";
const file = (name: string, status: string) => ({ name: `${root}/${name}`, status });

it("fails only on failures the known list doesn't have, and names known ones that pass", () => {
  const result = compareRun({
    root,
    exitCode: 1,
    known: parseKnownList("# fails before renaming too\na.test.ts\nb.test.ts  # flaky\n\n"),
    report: {
      testResults: [
        file("a.test.ts", "failed"),
        file("b.test.ts", "passed"),
        file("c.test.ts", "failed"),
        file("d.test.ts", "passed"),
      ],
    },
  });
  expect(result).toMatchObject({
    files: 4,
    unexpected: ["c.test.ts"],
    knownFailing: ["a.test.ts"],
    knownPassing: ["b.test.ts"],
    ok: false,
  });
  expect(
    compareRun({
      root,
      exitCode: 1,
      known: ["a.test.ts"],
      report: { testResults: [file("a.test.ts", "failed")] },
    }).ok,
  ).toBe(true);
});

it("fails when the run fails outside any test file or leaves no report", () => {
  const passing = { testResults: [file("a.test.ts", "passed")] };
  expect(compareRun({ root, exitCode: 1, known: [], report: passing })).toMatchObject({
    runFailed: true,
    ok: false,
  });
  expect(compareRun({ root, exitCode: 1, known: [], report: undefined }).ok).toBe(false);
  expect(compareRun({ root, exitCode: 0, known: [], report: passing }).ok).toBe(true);
});

it("takes a file's second result when it ran again", () => {
  const first = { testResults: [file("a.test.ts", "failed"), file("b.test.ts", "failed")] };
  const rerun = { testResults: [file("a.test.ts", "passed")] };
  expect(
    compareRun({ root, exitCode: 0, known: [], report: withRerun(first, rerun) }),
  ).toMatchObject({
    files: 2,
    unexpected: ["b.test.ts"],
  });
});
