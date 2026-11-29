// @effect-diagnostics nodeBuiltinImport:off - builds throwaway git repos on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "vite-plus/test";

import { runGuard } from "./patchy-guard.ts";

// Upstream's short name and default port, built so this file never spells them.
const UPSTREAM_SHORT_NAME = String.fromCharCode(116, 51);
const UPSTREAM_PORT = String(3000 + 773);

const MANIFEST = "apps/server/src/persistence/Migrations.ts";
const roomy = { files: 10, added: 100, removed: 100 };
const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

// A repo whose `base` branch stands in for the base snapshot; the working tree is the product.
function fixture() {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "patchy-guard-"));
  cleanups.push(() => NodeFS.rmSync(cwd, { recursive: true, force: true }));
  const write = (file: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(cwd, file), content);
  };
  const git = (...args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync(
      "git",
      [
        "-c",
        "user.name=Guard",
        "-c",
        "user.email=guard@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    );
    if (result.status !== 0) throw new Error(result.stderr);
  };
  write(MANIFEST, 'const migrationEntries = [\n  [1, "First", Migration0001],\n] as const;\n');
  write("apps/server/src/persistence/Migrations/001_First.ts", "export default 1;\n");
  write("src/base.ts", `export const port = ${UPSTREAM_PORT};\nexport const a = 1;\n`);
  write("src/other.ts", "export const b = 2;\n");
  write("pnpm-lock.yaml", "lockfileVersion: 1\n");
  git("init", "-q", "-b", "base");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("checkout", "-qb", "product");
  return { cwd, write, guard: (budget = roomy) => runGuard({ cwd, base: "base", budget }) };
}

it("passes when the layer keeps to its own files and a small hook", () => {
  const { write, guard } = fixture();
  write("apps/server/src/patchy/Thing.ts", "export const thing = 1;\n");
  write("PATCHY.md", "# Ours\n");
  write(
    "src/base.ts",
    `export const port = ${UPSTREAM_PORT};\nexport const a = 1;\n// Patchy: a hook\n`,
  );
  const result = guard({ files: 1, added: 1, removed: 0 });
  expect(result.violations).toEqual([]);
  expect(result.hooks).toEqual([{ file: "src/base.ts", added: 1, removed: 0 }]);
  expect(result.ownFiles).toBe(2);
});

it("fails on a migration added to the base app's database", () => {
  const { write, guard } = fixture();
  write("apps/server/src/persistence/Migrations/002_Second.ts", "export default 2;\n");
  write(
    MANIFEST,
    'const migrationEntries = [\n  [1, "First", Migration0001],\n  [2, "Second", Migration0002],\n] as const;\n',
  );
  expect(guard().violations).toEqual([
    "migration: apps/server/src/persistence/Migrations/002_Second.ts is not in the base snapshot; the app's own state goes in assistants.sqlite",
    `migration: ${MANIFEST}:3 lists 2_Second, which the base snapshot doesn't have`,
  ]);
});

it("fails when edits to base files pass the budget, leaving generated files out", () => {
  const { write, guard } = fixture();
  write("src/base.ts", "export const a = 2;\n");
  write("src/other.ts", "export const b = 3;\nexport const c = 4;\n");
  write("pnpm-lock.yaml", "lockfileVersion: 2\nmore: lines\n");
  const result = guard({ files: 1, added: 2, removed: 1 });
  expect(result.violations).toEqual([
    "budget: 2 base files edited, budget 1",
    "budget: 3 lines added to base files, budget 2",
    "budget: 3 lines removed from base files, budget 1",
  ]);
  expect(result.hooks.map((hook) => hook.file)).toEqual(["src/base.ts", "src/other.ts"]);
});

it("fails on upstream naming the layer adds, but not on the base's own lines", () => {
  const { write, guard } = fixture();
  write(
    "apps/web/src/patchy/links.ts",
    `export const home = "~/.${UPSTREAM_SHORT_NAME}";\nexport const ok = 1;\nexport const url = "http://localhost:${UPSTREAM_PORT}/";\n`,
  );
  write(`scripts/${UPSTREAM_SHORT_NAME}-sync.sh`, "echo sync\n");
  write("third-party-licenses/NOTICE.txt", `${UPSTREAM_SHORT_NAME.toUpperCase()} authors\n`);
  expect(guard().violations).toEqual([
    "naming: apps/web/src/patchy/links.ts:1: carries an upstream short name (its home folder, env prefix, CLI or branches)",
    "naming: apps/web/src/patchy/links.ts:3: carries an upstream default port",
    `naming: scripts/${UPSTREAM_SHORT_NAME}-sync.sh: file name carries an upstream short name (its home folder, env prefix, CLI or branches)`,
  ]);
});

const repo = NodePath.resolve(import.meta.dirname, "..");
const hasBase =
  NodeChildProcess.spawnSync("git", ["rev-parse", "--verify", "origin/main^{commit}"], {
    cwd: repo,
  }).status === 0;

it.skipIf(!hasBase)("passes on this checkout", () => {
  expect(runGuard({ cwd: repo, base: "origin/main" }).violations).toEqual([]);
});
