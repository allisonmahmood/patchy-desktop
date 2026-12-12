// oxlint-disable effecttsgo/node-builtin-import -- builds throwaway git repos on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "vite-plus/test";

import { DEFAULT_BASE, formatReport, runGuard } from "./patchy-guard.ts";

// Upstream's short name, built so this file never spells it.
const UPSTREAM = String.fromCharCode(116, 51);
const SHORT_NAME = "upstream short name (its home folder, env prefix, CLI or branches)";
const PERSISTENCE = "apps/server/src/persistence";
const KEEP_OUT =
  "the base's persistence stays as the base has it, and our state goes in assistants.sqlite";
const roomy = { files: 10, added: 100, removed: 100, newFiles: 10 };

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

// A repo whose `base` branch stands in for the base snapshot; the working tree is the product.
function fixture({
  persistence = true,
  extraBase = {},
}: { persistence?: boolean; extraBase?: Record<string, string> } = {}) {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "patchy-guard-"));
  cleanups.push(() => NodeFS.rmSync(cwd, { recursive: true, force: true }));
  const path = (file: string) => NodePath.join(cwd, file);
  const write = (file: string, content: string | Buffer) => {
    NodeFS.mkdirSync(NodePath.dirname(path(file)), { recursive: true });
    NodeFS.writeFileSync(path(file), content);
  };
  const git = (...args: ReadonlyArray<string>) => {
    const identity = ["-c", "user.name=Guard", "-c", "user.email=guard@example.invalid"];
    const result = NodeChildProcess.spawnSync(
      "git",
      [...identity, "-c", "commit.gpgsign=false", ...args],
      { cwd, encoding: "utf8" },
    );
    if (result.status !== 0) throw new Error(result.stderr);
  };
  if (persistence) {
    write(
      `${PERSISTENCE}/Migrations.ts`,
      'const migrationEntries = [[1, "First", Migration0001]];\n',
    );
    write(`${PERSISTENCE}/Migrations/001_First.ts`, "export default 1;\n");
  }
  // A base line that carries upstream's name is the base's, not the layer's.
  write("src/base.ts", `export const legacy = "${UPSTREAM}";\nexport const a = 1;\n`);
  write("src/other.ts", "export const b = 2;\n");
  write("src/legacy.ts", `export const old = "~/.${UPSTREAM}";\nexport const kept = true;\n`);
  write("assets/icon.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
  write("pnpm-lock.yaml", "lockfileVersion: 1\n");
  for (const [file, content] of Object.entries(extraBase)) write(file, content);
  git("init", "-q", "-b", "base");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("checkout", "-qb", "product");
  return {
    cwd,
    path,
    write,
    git,
    guard: (budget = roomy) => runGuard({ cwd, base: "base", budget }),
  };
}

it("passes when the layer keeps to its own files and a small hook", () => {
  const { write, guard } = fixture();
  write("apps/server/src/patchy/Thing.ts", "export const thing = 1;\n");
  write("PATCHY.md", "# Ours\n");
  write("scripts/patchy-sync.sh", "echo sync\n");
  write(
    "src/base.ts",
    `export const legacy = "${UPSTREAM}";\nexport const a = 1;\n// Patchy: a hook\n`,
  );
  const result = guard({ files: 1, added: 1, removed: 0, newFiles: 0 });
  expect(result.violations).toEqual([]);
  expect(result.hooks).toEqual([{ file: "src/base.ts", added: 1, removed: 0, binary: false }]);
  expect(result.newFiles).toEqual([]);
  expect(result.ownFiles).toBe(3);
  expect(formatReport("base", result)).toContain(`Against base (${result.baseSha}):`);
});

it("fails on any change to the base app's persistence, however it is made", () => {
  const { path, write, guard } = fixture();
  write(`${PERSISTENCE}/Migrations/002_Second.ts`, "export default 2;\n");
  write(
    `${PERSISTENCE}/Migrations.ts`,
    'const migrationEntries = [\n  [\n    1,\n    "First",\n    Migration0001,\n  ],\n];\n',
  );
  NodeFS.renameSync(
    path(`${PERSISTENCE}/Migrations/001_First.ts`),
    path(`${PERSISTENCE}/Migrations/001_Renamed.ts`),
  );
  expect(guard().violations).toEqual([
    `persistence: ${PERSISTENCE}/Migrations.ts was changed; ${KEEP_OUT}`,
    `persistence: ${PERSISTENCE}/Migrations/001_First.ts was removed; ${KEEP_OUT}`,
    `persistence: ${PERSISTENCE}/Migrations/001_Renamed.ts was added; ${KEEP_OUT}`,
    `persistence: ${PERSISTENCE}/Migrations/002_Second.ts was added; ${KEEP_OUT}`,
  ]);
});

it("fails when the base has no persistence folder where the rule looks", () => {
  const { guard } = fixture({ persistence: false });
  expect(guard().violations).toEqual([
    `persistence: the base has no ${PERSISTENCE}/; update BASE_PERSISTENCE_DIR`,
  ]);
});

it("fails when the layer's reach into the base passes the budget", () => {
  const { path, write, guard } = fixture();
  write("src/base.ts", `export const legacy = "${UPSTREAM}";\nexport const a = 2;\n`);
  write("src/other.ts", "export const b = 3;\nexport const c = 4;\n");
  write("assets/icon.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 9, 9, 9]));
  write("pnpm-lock.yaml", "lockfileVersion: 2\nhand: edit\n");
  NodeFS.mkdirSync(path("src/lib"));
  NodeFS.renameSync(path("src/legacy.ts"), path("src/lib/legacy.ts"));
  write("src/extra.ts", "export const extra = 1;\n");
  const result = guard({ files: 3, added: 2, removed: 3, newFiles: 1 });
  expect(result.violations).toEqual([
    "budget: 4 base files edited, budget 3",
    "budget: 3 lines added to base files, budget 2",
    "budget: 4 lines removed from base files, budget 3",
    "budget: 2 new files outside our own paths, budget 1: src/extra.ts, src/lib/legacy.ts",
    "budget: assets/icon.png is a binary base file the layer changed; lines can't measure it",
  ]);
});

it("allows only the editor's root manifest to use its required name", () => {
  const { write, guard } = fixture();
  const file = `${UPSTREAM}.json`;
  write(file, JSON.stringify({ name: UPSTREAM }));
  write(`src/${file}`, "{}");
  const result = guard();
  expect(result.newFiles).toEqual([`src/${file}`]);
  expect(result.violations).toEqual([
    `naming: src/${file}: file name carries an ${SHORT_NAME}`,
    `naming: ${file}:1: carries an ${SHORT_NAME}`,
  ]);
});

it("fails on upstream naming the layer writes, but not on the base's own lines or moved files", () => {
  const { path, write, guard } = fixture();
  write(
    "apps/web/src/patchy/links.ts",
    `export const home = "~/.${UPSTREAM}";\nexport const ok = 1;\nexport const open = "${UPSTREAM}code://open";\n`,
  );
  // git quotes this path unless it lists paths NUL-separated.
  write(`apps/web/src/patchy/naïve ${UPSTREAM}.ts`, "export const x = 1;\n");
  write("third-party-licenses/NOTICE.txt", `${UPSTREAM.toUpperCase()} authors\n`);
  NodeFS.mkdirSync(path("src/lib"));
  NodeFS.renameSync(path("src/legacy.ts"), path("src/lib/legacy.ts"));
  expect(guard().violations).toEqual([
    `naming: apps/web/src/patchy/naïve ${UPSTREAM}.ts: file name carries an ${SHORT_NAME}`,
    `naming: apps/web/src/patchy/links.ts:1: carries an ${SHORT_NAME}`,
    "naming: apps/web/src/patchy/links.ts:3: carries an upstream product name or URL scheme",
  ]);
});

it("fails on upstream's ports the layer writes, with or without a numeric separator", () => {
  const { write, guard } = fixture();
  // Built so this file never spells them: the default port, then a dev server's first port.
  const port = String(3000 + 773);
  const devPort = String(13_000 + 773);
  write(
    "apps/web/src/patchy/ports.ts",
    `export const url = "http://127.0.0.1:${port}";\nexport const dev = ${devPort.slice(0, 2)}_${devPort.slice(2)};\nexport const ours = 4773;\n`,
  );
  const label = "upstream port (the base's are 4773, and 14773 and 6733 up in dev)";
  expect(guard().violations).toEqual([
    `naming: apps/web/src/patchy/ports.ts:1: carries an ${label}`,
    `naming: apps/web/src/patchy/ports.ts:2: carries an ${label}`,
  ]);
});

it("refuses a base ref that doesn't resolve or that this branch hasn't merged", () => {
  const { cwd, write, git } = fixture();
  expect(() => runGuard({ cwd, base: "nowhere" })).toThrow(/doesn't resolve/);
  git("checkout", "-qb", "newer-base", "base");
  write("src/other.ts", "export const b = 5;\n");
  git("commit", "-qam", "a newer base");
  git("checkout", "-q", "product");
  expect(() => runGuard({ cwd, base: "newer-base" })).toThrow(/not an ancestor of HEAD/);

  const script = NodePath.join(import.meta.dirname, "patchy-guard.ts");
  const cli = NodeChildProcess.spawnSync(process.execPath, [script, "--base", "newer-base"], {
    cwd,
    encoding: "utf8",
  });
  expect(cli.status).toBe(2);
  expect(cli.stderr).toMatch(/hasn't merged that base yet/);
});

it("reads paths with tabs and newlines whole, and counts a dangling symlink as a new file", () => {
  const { path, write, guard } = fixture({ extraBase: { "src/tab\there.ts": "a\nb\nc\n" } });
  write("src/tab\there.ts", "x\ny\nz\n");
  write("src/new\nline.ts", `export const home = "~/.${UPSTREAM}";\n`);
  NodeFS.symlinkSync("missing-target", path("src/dangling"));
  const result = guard();
  expect(result.hooks).toContainEqual({
    file: "src/tab\there.ts",
    added: 3,
    removed: 3,
    binary: false,
  });
  expect(result.newFiles).toEqual(["src/dangling", "src/new\nline.ts"]);
  expect(result.violations).toEqual([`naming: src/new\nline.ts:1: carries an ${SHORT_NAME}`]);
});

it("fails when a file in a patchy folder imports a database client or the base's persistence", () => {
  const { write, guard } = fixture();
  write(
    "apps/server/src/patchy/AssistantsDatabase.ts",
    'import * as NodeSqliteClient from "@patchy-desktop/shared/nodeSqliteClient";\nimport * as SqlClient from "effect/sql/SqlClient";\n',
  );
  write("apps/server/src/patchy/Leak.test.ts", 'import * as NodeSqlite from "node:sqlite";\n');
  write(
    "apps/server/src/patchy/Leak.ts",
    'import * as SqlClient from "effect/sql/SqlClient";\nimport { runMigrations } from "../persistence/Migrations.ts";\nexport const x = 1;\n',
  );
  write(
    "apps/web/src/patchy/state.ts",
    'export { layer } from "@patchy-desktop/shared/nodeSqliteClient";\n',
  );
  const reason =
    "the layer reads base state through the base's services, and its own through AssistantsDatabase";
  expect(guard().violations).toEqual([
    `imports: apps/server/src/patchy/Leak.ts:1 imports effect/sql/SqlClient; ${reason}`,
    `imports: apps/server/src/patchy/Leak.ts:2 imports ../persistence/Migrations.ts; ${reason}`,
    `imports: apps/web/src/patchy/state.ts:1 imports @patchy-desktop/shared/nodeSqliteClient; ${reason}`,
  ]);
});

const repo = NodePath.resolve(import.meta.dirname, "..");
// `pnpm patchy:base-tests --base <ref>` sets this while a newer base is merged but not pushed.
const base = process.env.PATCHY_GUARD_BASE ?? DEFAULT_BASE;
const hasBase =
  NodeChildProcess.spawnSync("git", ["merge-base", "--is-ancestor", base, "HEAD"], {
    cwd: repo,
  }).status === 0;

it.skipIf(!hasBase)("passes on this checkout", () => {
  expect(runGuard({ cwd: repo, base }).violations).toEqual([]);
});
