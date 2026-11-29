#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot check; synchronous Node APIs keep it small.
// Guards what keeps a newer base easy to merge (PATCHY.md, "The guard"). Compares this checkout's
// working tree with the base branch, which holds only renamed snapshots of the base app, and
// exits 1 with one line per violation when:
//   - the base app's database gains a migration the base snapshot doesn't have;
//   - our edits to base files grow past HOOK_BUDGET;
//   - a line or file name we added names upstream: its names, hosts, home path, URL schemes or port.
//
//   node scripts/patchy-guard.ts [--base <ref>]     (pnpm patchy:guard; the base defaults to origin/main)
//   node scripts/patchy-guard.ts --digest <token>   (prints a token's digest for UPSTREAM_TOKENS)
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Our edits to base files, today plus a little room. Raising this is a decision, not a fix: every
// line here is one a base merge can conflict on. Prefer moving code into a `patchy/` folder.
export const HOOK_BUDGET: HookBudget = { files: 58, added: 470, removed: 150 };

export interface HookBudget {
  readonly files: number;
  readonly added: number;
  readonly removed: number;
}

// Rebuilt by the renaming script's regenerate step on every base merge, so they cost no
// conflict pass and don't count against the budget.
const GENERATED = new Set([
  "pnpm-lock.yaml",
  "apps/web/src/routeTree.gen.ts",
  "apps/web/src/i18n/translations/en.json",
  "apps/desktop/src/i18n/translations/en.json",
]);

const BASE_MIGRATIONS_DIR = "apps/server/src/persistence/Migrations/";
const BASE_MIGRATION_MANIFEST = "apps/server/src/persistence/Migrations.ts";
const MANIFEST_ENTRY = /\[(\d+),\s*"(\w+)",\s*Migration\d+\]/g;

// The repo never spells upstream's naming, so the check compares salted digests of the tokens it
// reads instead (`--digest` makes one). Tokens split on punctuation and camelCase, and each pair of
// neighbouring tokens is tried joined, so separators and case don't matter.
const DIGEST_SALT = "patchy-guard:1:";
const UPSTREAM_TOKENS = new Map([
  ["34ffe599780b7ae7", "upstream short name (its home folder, env prefix, CLI or branches)"],
  ["ab33dd44fe782d2a", "upstream product name or URL scheme"],
  ["7afcf36c40773b42", "upstream relay name"],
  ["c91672d37cca36e2", "upstream company name"],
  ["c97348dfe1e430dd", "upstream hosted product name"],
  ["6cb439616cef091d", "upstream hosted product name"],
  ["28000335ecff9f1e", "upstream GitHub organisation"],
  ["3488115c94209430", "upstream company name"],
  ["f7036dfb73715a6d", "upstream host"],
  ["12089caf8597ea3b", "upstream host"],
  ["fb42ce808dcecc17", "upstream host"],
  ["3fa4fd292bcb61e3", "upstream default port"],
]);
const NAMING_EXEMPT = /^third-party-licenses\//;

export const digest = (token: string) =>
  NodeCrypto.createHash("sha256")
    .update(DIGEST_SALT + token.toLowerCase())
    .digest("hex")
    .slice(0, 16);

// Base64, hashes and keys are skipped whole, as the renaming script's check does: they mix all
// three character classes and switch between them on more than 45% of their characters, where
// words, paths and identifiers stay under 40%.
const OPAQUE_RUN = /[A-Za-z0-9+/]{32,}={0,2}|[A-Za-z0-9_-]{40,}/g;
const isOpaque = (run: string) => {
  const kinds = [...run].flatMap((char) =>
    /\d/.test(char) ? ["d"] : /[A-Z]/.test(char) ? ["u"] : /[a-z]/.test(char) ? ["l"] : [],
  );
  const count = (kind: string) => kinds.filter((k) => k === kind).length;
  const switches = kinds.filter((kind, index) => index > 0 && kind !== kinds[index - 1]).length;
  return (
    count("d") >= 4 &&
    count("u") >= 3 &&
    count("l") >= 3 &&
    switches / Math.max(1, kinds.length - 1) >= 0.45
  );
};

/** What upstream naming a line or path carries, as labels; empty when it carries none. */
export function upstreamNaming(text: string): string[] {
  const tokens = text
    .replace(OPAQUE_RUN, (run) => (isOpaque(run) ? " " : run))
    .replace(/\\[nrt]/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((token) => token.length > 0);
  const candidates = [...tokens, ...tokens.slice(1).map((token, index) => tokens[index] + token)];
  return [...new Set(candidates.flatMap((token) => UPSTREAM_TOKENS.get(digest(token)) ?? []))];
}

interface Hook {
  readonly file: string;
  readonly added: number;
  readonly removed: number;
}

export interface GuardResult {
  readonly violations: ReadonlyArray<string>;
  readonly hooks: ReadonlyArray<Hook>;
  readonly ownFiles: number;
  readonly budget: HookBudget;
}

const git = (cwd: string, args: ReadonlyArray<string>) => {
  const result = NodeChildProcess.spawnSync("git", args, { cwd, maxBuffer: 1 << 28 });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  }
  return result.stdout;
};
const lines = (output: Buffer) => output.toString("utf8").split("\n").filter(Boolean);
const isText = (bytes: Buffer) => !bytes.subarray(0, 8000).includes(0);

function migrationViolations(
  cwd: string,
  base: string,
  changed: ReadonlyArray<string>,
  baseFiles: ReadonlySet<string>,
) {
  const violations = changed
    .filter((file) => file.startsWith(BASE_MIGRATIONS_DIR))
    .map((file) => {
      const state = !baseFiles.has(file)
        ? "is not in the base snapshot"
        : NodeFS.existsSync(NodePath.join(cwd, file))
          ? "differs from the base snapshot"
          : "was removed";
      return `migration: ${file} ${state}; the app's own state goes in assistants.sqlite`;
    });
  const manifestPath = NodePath.join(cwd, BASE_MIGRATION_MANIFEST);
  if (!baseFiles.has(BASE_MIGRATION_MANIFEST) || !NodeFS.existsSync(manifestPath)) {
    return violations;
  }
  const baseEntries = new Set(
    [
      ...git(cwd, ["show", `${base}:${BASE_MIGRATION_MANIFEST}`])
        .toString("utf8")
        .matchAll(MANIFEST_ENTRY),
    ].map(([, id, name]) => `${id}_${name}`),
  );
  NodeFS.readFileSync(manifestPath, "utf8")
    .split("\n")
    .forEach((line, index) => {
      for (const [, id, name] of line.matchAll(MANIFEST_ENTRY)) {
        if (baseEntries.has(`${id}_${name}`)) continue;
        violations.push(
          `migration: ${BASE_MIGRATION_MANIFEST}:${index + 1} lists ${id}_${name}, which the base snapshot doesn't have`,
        );
      }
    });
  return violations;
}

// A base file is one that exists on the base branch. Everything else the layer added (`patchy/`
// folders, PATCHY.md, `patchy*` files and scripts) is ours and costs a merge nothing.
function measureHooks(cwd: string, base: string, baseFiles: ReadonlySet<string>) {
  return lines(git(cwd, ["diff", "--numstat", "--no-renames", base]))
    .map((row) => row.split("\t"))
    .flatMap(([added = "", removed = "", file = ""]) =>
      baseFiles.has(file) && !GENERATED.has(file)
        ? [{ file, added: Number(added) || 0, removed: Number(removed) || 0 }]
        : [],
    )
    .sort((a, b) => b.added + b.removed - (a.added + a.removed));
}

// Only what the layer added: a line that also appears in the file's base version is the base's.
function namingViolations(
  cwd: string,
  base: string,
  changed: ReadonlyArray<string>,
  baseFiles: ReadonlySet<string>,
) {
  return changed
    .filter((file) => !NAMING_EXEMPT.test(file))
    .flatMap((file) => {
      const violations = baseFiles.has(file)
        ? []
        : upstreamNaming(file).map((label) => `naming: ${file}: file name carries an ${label}`);
      const path = NodePath.join(cwd, file);
      if (!NodeFS.existsSync(path) || !NodeFS.statSync(path).isFile()) return violations;
      const bytes = NodeFS.readFileSync(path);
      if (!isText(bytes)) return violations;
      const baseLines = new Map<string, number>();
      if (baseFiles.has(file)) {
        for (const line of git(cwd, ["show", `${base}:${file}`])
          .toString("utf8")
          .split("\n")) {
          baseLines.set(line, (baseLines.get(line) ?? 0) + 1);
        }
      }
      bytes
        .toString("utf8")
        .split("\n")
        .forEach((line, index) => {
          const inBase = baseLines.get(line) ?? 0;
          if (inBase > 0) {
            baseLines.set(line, inBase - 1);
            return;
          }
          for (const label of upstreamNaming(line)) {
            violations.push(`naming: ${file}:${index + 1}: carries an ${label}`);
          }
        });
      return violations;
    });
}

/** Runs every rule on the working tree at `cwd` against the base branch `base`. */
export function runGuard(options: {
  readonly cwd: string;
  readonly base: string;
  readonly budget?: HookBudget;
}): GuardResult {
  const { cwd, base, budget = HOOK_BUDGET } = options;
  if (
    NodeChildProcess.spawnSync("git", ["rev-parse", "--verify", `${base}^{commit}`], { cwd })
      .status !== 0
  ) {
    throw new Error(`The base branch ${base} is not here; fetch it first (git fetch origin main).`);
  }
  const baseFiles = new Set(lines(git(cwd, ["ls-tree", "-r", "--name-only", base])));
  const changed = [
    ...new Set([
      ...lines(git(cwd, ["diff", "--name-only", "--no-renames", base])),
      ...lines(git(cwd, ["ls-files", "--others", "--exclude-standard"])),
    ]),
  ].sort();

  const hooks = measureHooks(cwd, base, baseFiles);
  const added = hooks.reduce((sum, hook) => sum + hook.added, 0);
  const removed = hooks.reduce((sum, hook) => sum + hook.removed, 0);
  const overBudget = [
    hooks.length > budget.files &&
      `budget: ${hooks.length} base files edited, budget ${budget.files}`,
    added > budget.added && `budget: ${added} lines added to base files, budget ${budget.added}`,
    removed > budget.removed &&
      `budget: ${removed} lines removed from base files, budget ${budget.removed}`,
  ].filter((violation) => typeof violation === "string");

  return {
    violations: [
      ...migrationViolations(cwd, base, changed, baseFiles),
      ...overBudget,
      ...namingViolations(cwd, base, changed, baseFiles),
    ],
    hooks,
    ownFiles: changed.filter((file) => !baseFiles.has(file)).length,
    budget,
  };
}

export function formatReport(base: string, result: GuardResult): string {
  const added = result.hooks.reduce((sum, hook) => sum + hook.added, 0);
  const removed = result.hooks.reduce((sum, hook) => sum + hook.removed, 0);
  const width = Math.max(
    ...result.hooks.slice(0, 10).map((h) => `+${h.added} -${h.removed}`.length),
  );
  return [
    `Against ${base}:`,
    `  base files edited  ${result.hooks.length} (budget ${result.budget.files})`,
    `  lines added        ${added} (budget ${result.budget.added})`,
    `  lines removed      ${removed} (budget ${result.budget.removed})`,
    `  files of our own   ${result.ownFiles} (not counted)`,
    "Largest hooks:",
    ...result.hooks
      .slice(0, 10)
      .map((hook) => `  ${`+${hook.added} -${hook.removed}`.padEnd(width)}  ${hook.file}`),
    ...(result.violations.length === 0
      ? ["No violations."]
      : [`${result.violations.length} violations:`, ...result.violations]),
  ].join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const index = args.indexOf(name);
    return index === -1 ? undefined : args[index + 1];
  };
  const token = flag("--digest");
  if (token !== undefined) {
    console.log(digest(token));
  } else {
    const base = flag("--base") ?? "origin/main";
    const cwd = git(process.cwd(), ["rev-parse", "--show-toplevel"]).toString("utf8").trim();
    try {
      const result = runGuard({ cwd, base });
      console.log(formatReport(base, result));
      process.exitCode = result.violations.length === 0 ? 0 : 1;
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 2;
    }
  }
}
