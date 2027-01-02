#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot check; synchronous Node APIs keep it small.
// Guards what keeps a newer base easy to merge (PATCHY.md, "Its own database, and the guard").
// Measures the working tree, staged, unstaged and untracked changes together, against the base
// branch, which holds only renamed snapshots of the base app. It is not a commit hook. Exits 1 with
// one line per violation when:
//   - anything under the base app's persistence folder differs from the base, or a file in a
//     `patchy/` folder imports the base's database client or persistence;
//   - our edits to base files, or our new files outside our own paths, grow past HOOK_BUDGET;
//   - a line or file name we added names upstream: its names, hosts, home folder, URL schemes or
//     ports.
// Exits 2 when the base ref doesn't resolve or this branch hasn't merged it.
//
//   node scripts/patchy-guard.ts [--base <ref>]     (pnpm patchy:guard; the base defaults to origin/desktop-base)
//   node scripts/patchy-guard.ts --digest <token>   (prints a token's digest for UPSTREAM_TOKENS)
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// main carries the product. Measuring against it would hide every hook already merged.
export const DEFAULT_BASE = "origin/desktop-base";

// Our reach into the base, exactly as it stands. Raising this is a decision, not a fix: every
// edited line is one a base merge can conflict on, and every new file outside our own paths is
// one more place the layer lives. Prefer moving code into a `patchy/` folder.
// Includes the Claude folder permission check and its client label listed in PATCHY.md.
export const HOOK_BUDGET: HookBudget = { files: 286, added: 3875, removed: 1125, newFiles: 1 };

export interface HookBudget {
  readonly files: number;
  readonly added: number;
  readonly removed: number;
  readonly newFiles: number;
}

// Rebuilt by the renaming script's regenerate step on every base merge, so they cost no conflict
// pass. Hand edits here are exempt too: the guard can't tell them from a regeneration.
const GENERATED = new Set([
  "pnpm-lock.yaml",
  "apps/web/src/routeTree.gen.ts",
  "apps/web/src/i18n/translations/en.json",
  "apps/desktop/src/i18n/translations/en.json",
]);

// The layer has no business here at all. If the base moves this folder, update the path.
const BASE_PERSISTENCE_DIR = "apps/server/src/persistence/";

// The layer reads base state through the base's services, never its tables: no file in a `patchy/`
// folder imports a database client or the base's persistence. AssistantsDatabase.ts builds our own
// client from them; tests don't ship, so they may build fixture files.
const DATABASE_CLIENTS = [
  "@patchy-desktop/shared/nodeSqliteClient",
  "effect/sql/SqlClient",
  "node:sqlite",
];
const OWN_CLIENT = "apps/server/src/patchy/AssistantsDatabase.ts";
const IMPORT = /\b(?:from|import|require)\s*\(?\s*["']([^"']+)["']/g;

// Only the root editor manifest needs its upstream filename. Still scan its contents.
const isEditorManifest = (file: string) =>
  file === file.toLowerCase() && digest(file) === "4ed8acea3216c230";
// Projects imported from the base need the original manifest name and eight shell variables.
// Exempt those exact literals in the adapter only, never the rest of the line or file.
const projectLiterals = new Set([
  "4ed8acea3216c230",
  "5fb62c7d4f6d5c3a",
  "e7b9d26b381f45d1",
  "fd42e7965d76e7e5",
  "c40c39a008692450",
  "d060a0becfe93fd9",
  "920f7a1805bd46e7",
  "babe84d6e162bdae",
  "18f712fbcfd6740f",
]);
const skillFiles = new Set([
  ".claude/skills",
  ".agents/skills/test-patchy-desktop/SKILL.md",
  ".agents/skills/record-feature-clip/SKILL.md",
]);

const isOurs = (file: string) =>
  isEditorManifest(file) ||
  skillFiles.has(file) ||
  // The iPad app names a native module and its Xcode folder in capitals, as Apple's tools expect.
  /(?:^|\/)(?:patchy|Patchy|PatchyViews)\//.test(file) ||
  file === "PATCHY.md" ||
  /^patchy/i.test(NodePath.basename(file));

// Product files avoid upstream naming, so the check compares salted digests of the tokens it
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
  // Its default port and its dev servers' first ports; numeric separators join back into one.
  ["3fa4fd292bcb61e3", "upstream port (the base's are 4773, and 14773 and 6733 up in dev)"],
  ["72989afa21326b80", "upstream port (the base's are 4773, and 14773 and 6733 up in dev)"],
  ["a3adab6435bf18cd", "upstream port (the base's are 4773, and 14773 and 6733 up in dev)"],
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
  readonly binary: boolean;
}

export interface GuardResult {
  readonly baseSha: string;
  readonly violations: ReadonlyArray<string>;
  readonly hooks: ReadonlyArray<Hook>;
  readonly newFiles: ReadonlyArray<string>;
  readonly ownFiles: number;
  readonly budget: HookBudget;
}

const run = (cwd: string, args: ReadonlyArray<string>, input?: string) =>
  NodeChildProcess.spawnSync("git", args, { cwd, input, maxBuffer: 1 << 28 });
const git = (cwd: string, args: ReadonlyArray<string>, input?: string) => {
  const result = run(cwd, args, input);
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  }
  return result.stdout.toString("utf8");
};
// Every listing is NUL-separated, so tabs, newlines and paths git would quote come through as they are.
const records = (output: string) => output.split("\0").filter(Boolean);
const isText = (bytes: Buffer) => !bytes.subarray(0, 8000).includes(0);
// lstat, so a symlink counts as itself, dangling or not.
const entry = (cwd: string, file: string) =>
  NodeFS.lstatSync(NodePath.join(cwd, file), { throwIfNoEntry: false });

function persistenceViolations(
  cwd: string,
  changed: ReadonlyArray<string>,
  baseFiles: ReadonlySet<string>,
) {
  if (![...baseFiles].some((file) => file.startsWith(BASE_PERSISTENCE_DIR))) {
    return [`persistence: the base has no ${BASE_PERSISTENCE_DIR}; update BASE_PERSISTENCE_DIR`];
  }
  return changed
    .filter((file) => file.startsWith(BASE_PERSISTENCE_DIR))
    .map((file) => {
      const state = !baseFiles.has(file)
        ? "was added"
        : entry(cwd, file)
          ? "was changed"
          : "was removed";
      return `persistence: ${file} ${state}; the base's persistence stays as the base has it, and our state goes in assistants.sqlite`;
    });
}

function importViolations(cwd: string, files: ReadonlyArray<string>) {
  return files
    .filter(
      (file) =>
        /(?:^|\/)patchy\//.test(file) &&
        /\.[cm]?[jt]sx?$/.test(file) &&
        !/\.test\.[cm]?[jt]sx?$/.test(file) &&
        entry(cwd, file)?.isFile() === true,
    )
    .flatMap((file) =>
      NodeFS.readFileSync(NodePath.join(cwd, file), "utf8")
        .split("\n")
        .flatMap((line, index) =>
          [...line.matchAll(IMPORT)].flatMap(([, specifier = ""]) => {
            const resolved = specifier.startsWith(".")
              ? NodePath.posix.join(NodePath.posix.dirname(file), specifier)
              : specifier;
            const forbidden = resolved.startsWith(BASE_PERSISTENCE_DIR)
              ? true
              : DATABASE_CLIENTS.includes(specifier) && file !== OWN_CLIENT;
            return forbidden
              ? [
                  `imports: ${file}:${index + 1} imports ${specifier}; the layer reads base state through the base's services, and its own through AssistantsDatabase`,
                ]
              : [];
          }),
        ),
    );
}

// A base file is one that exists on the base branch. Renames are off, so a moved base file counts
// as removed here and as a new file in the caller.
function measureHooks(cwd: string, base: string, baseFiles: ReadonlySet<string>) {
  return records(git(cwd, ["diff", "--numstat", "--no-renames", "-z", base]))
    .flatMap((record) => {
      const [, added = "", removed = "", file = ""] = /^(\S+)\t(\S+)\t(.*)$/s.exec(record) ?? [];
      return baseFiles.has(file) && !GENERATED.has(file)
        ? [
            {
              file,
              added: Number(added) || 0,
              removed: Number(removed) || 0,
              binary: added === "-",
            },
          ]
        : [];
    })
    .sort((a, b) => b.added + b.removed - (a.added + a.removed));
}

// Only what the layer wrote: a line that also appears in the file's base version is the base's,
// and a new file identical to a base blob is a moved or copied base file.
function namingViolations(
  cwd: string,
  base: string,
  changed: ReadonlyArray<string>,
  baseFiles: ReadonlySet<string>,
  baseBlobs: ReadonlySet<string>,
) {
  const checked = changed.filter((file) => !NAMING_EXEMPT.test(file));
  const present = checked.filter((file) => entry(cwd, file)?.isFile() === true);
  const links = checked.filter((file) => entry(cwd, file)?.isSymbolicLink() === true);
  const added = present.filter((file) => !baseFiles.has(file));
  // As arguments: `--stdin-paths` has no NUL-separated form.
  const blobs =
    added.length === 0
      ? []
      : git(cwd, ["hash-object", "--", ...added])
          .trim()
          .split("\n");
  const fromBase = new Set(added.filter((_, index) => baseBlobs.has(blobs[index] ?? "")));

  return [
    ...checked
      .filter((file) => !baseFiles.has(file) && !isEditorManifest(file))
      .flatMap((file) =>
        upstreamNaming(file).map((label) => `naming: ${file}: file name carries an ${label}`),
      ),
    ...links.flatMap((file) =>
      upstreamNaming(NodeFS.readlinkSync(NodePath.join(cwd, file))).map(
        (label) => `naming: ${file}: link target carries an ${label}`,
      ),
    ),
    ...present
      .filter((file) => !fromBase.has(file))
      .flatMap((file) => {
        const bytes = NodeFS.readFileSync(NodePath.join(cwd, file));
        if (!isText(bytes)) return [];
        const baseLines = new Map<string, number>();
        if (baseFiles.has(file)) {
          for (const line of git(cwd, ["show", `${base}:${file}`]).split("\n")) {
            baseLines.set(line, (baseLines.get(line) ?? 0) + 1);
          }
        }
        return bytes
          .toString("utf8")
          .split("\n")
          .flatMap((line, index) => {
            const inBase = baseLines.get(line) ?? 0;
            if (inBase > 0) {
              baseLines.set(line, inBase - 1);
              return [];
            }
            const checkedLine =
              file === "packages/shared/src/patchyProjectCompatibility.ts"
                ? line.replace(/"([A-Za-z0-9._]+)"/g, (match, value: string) =>
                    projectLiterals.has(digest(value)) ? "" : match,
                  )
                : line;
            return upstreamNaming(checkedLine).map(
              (label) => `naming: ${file}:${index + 1}: carries an ${label}`,
            );
          });
      }),
  ];
}

/** Runs every rule on the working tree at `cwd` against the base branch `base`. Throws when the
 * base ref doesn't resolve or isn't an ancestor of HEAD; the command then exits 2. */
export function runGuard(options: {
  readonly cwd: string;
  readonly base: string;
  readonly budget?: HookBudget;
}): GuardResult {
  const { cwd, base, budget = HOOK_BUDGET } = options;
  const resolved = run(cwd, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  if (resolved.status !== 0) {
    throw new Error(
      `The base ref ${base} doesn't resolve here; fetch it first (git fetch origin desktop-base).`,
    );
  }
  const sha = resolved.stdout.toString("utf8").trim();
  const baseSha = sha.slice(0, 10);
  if (run(cwd, ["merge-base", "--is-ancestor", sha, "HEAD"]).status !== 0) {
    throw new Error(
      `The base ref ${base} (${baseSha}) is not an ancestor of HEAD: this branch hasn't merged that base yet. Merge it first (PATCHY.md, "Updating the base app"), or pass the base this branch has merged with --base.`,
    );
  }

  // "<mode> <type> <blob>\t<path>": the path is everything after the first tab.
  const baseTree = records(git(cwd, ["ls-tree", "-r", "-z", sha])).map((record) => {
    const tab = record.indexOf("\t");
    return { file: record.slice(tab + 1), blob: record.slice(0, tab).split(" ")[2] ?? "" };
  });
  const baseFiles = new Set(baseTree.map(({ file }) => file));
  const baseBlobs = new Set(baseTree.map(({ blob }) => blob));
  const changed = [
    ...new Set([
      ...records(git(cwd, ["diff", "--name-only", "--no-renames", "-z", sha])),
      ...records(git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"])),
    ]),
  ].sort();
  const added = changed.filter((file) => !baseFiles.has(file) && entry(cwd, file) !== undefined);
  const newFiles = added.filter((file) => !isOurs(file));

  const hooks = measureHooks(cwd, sha, baseFiles);
  const linesAdded = hooks.reduce((sum, hook) => sum + hook.added, 0);
  const linesRemoved = hooks.reduce((sum, hook) => sum + hook.removed, 0);
  const overBudget = [
    hooks.length > budget.files &&
      `budget: ${hooks.length} base files edited, budget ${budget.files}`,
    linesAdded > budget.added &&
      `budget: ${linesAdded} lines added to base files, budget ${budget.added}`,
    linesRemoved > budget.removed &&
      `budget: ${linesRemoved} lines removed from base files, budget ${budget.removed}`,
    newFiles.length > budget.newFiles &&
      `budget: ${newFiles.length} new files outside our own paths, budget ${budget.newFiles}: ${newFiles.join(", ")}`,
    ...hooks
      .filter((hook) => hook.binary)
      .map(
        (hook) =>
          `budget: ${hook.file} is a binary base file the layer changed; lines can't measure it`,
      ),
  ].filter((violation) => typeof violation === "string");

  return {
    baseSha,
    violations: [
      ...persistenceViolations(cwd, changed, baseFiles),
      ...importViolations(
        cwd,
        records(git(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])),
      ),
      ...overBudget,
      ...namingViolations(cwd, sha, changed, baseFiles, baseBlobs),
    ],
    hooks,
    newFiles,
    ownFiles: added.length - newFiles.length,
    budget,
  };
}

export function formatReport(base: string, result: GuardResult): string {
  const added = result.hooks.reduce((sum, hook) => sum + hook.added, 0);
  const removed = result.hooks.reduce((sum, hook) => sum + hook.removed, 0);
  const largest = result.hooks.slice(0, 10).map((hook) => ({
    file: hook.file,
    size: hook.binary ? "binary" : `+${hook.added} -${hook.removed}`,
  }));
  const width = Math.max(0, ...largest.map(({ size }) => size.length));
  return [
    `Against ${base} (${result.baseSha}):`,
    `  base files edited     ${result.hooks.length} (budget ${result.budget.files})`,
    `  lines added           ${added} (budget ${result.budget.added})`,
    `  lines removed         ${removed} (budget ${result.budget.removed})`,
    `  new files elsewhere   ${result.newFiles.length} (budget ${result.budget.newFiles})`,
    ...result.newFiles.map((file) => `    ${file}`),
    `  new files of our own  ${result.ownFiles} (not counted)`,
    "Largest hooks:",
    ...largest.map(({ size, file }) => `  ${size.padEnd(width)}  ${file}`),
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
    const base = flag("--base") ?? DEFAULT_BASE;
    try {
      const cwd = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
      const result = runGuard({ cwd, base });
      console.log(formatReport(base, result));
      process.exitCode = result.violations.length === 0 ? 0 : 1;
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 2;
    }
  }
}
