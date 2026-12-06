#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off - A one-shot build; synchronous Node APIs keep it small.
// The downloadable Linux build (pnpm patchy:dist; PATCHY.md › The downloadable build): builds the
// server, web and desktop bundles from a clean checkout, stages them with only the packages they
// load from disk (installed frozen to the workspace lockfile), brings a pinned pnpm, and packs an
// unsigned AppImage with the base's packager, on an Electron checked against the checksum
// Electron's own package pins, into release/. No signing, no publishing, no update feed.
//
//   pnpm patchy:dist [--allow-dirty]   (--allow-dirty builds a checkout with uncommitted changes)
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { selectCliRuntimeExternalDependencies } from "./lib/cli-external-packages.ts";
import { selectDesktopRuntimeExternalDependencies } from "./lib/desktop-external-packages.ts";

const repo = NodePath.resolve(import.meta.dirname, "..");
const release = NodePath.join(repo, "release");
const stage = NodePath.join(release, "linux-stage");

/**
 * The pnpm a build brings, so a computer with no developer tools can build a patch: pnpm's own
 * native binary for Linux x64 (the `pnpm` package only fetches it on first use), from its official
 * npm release, checked against this digest. Never fetched when the app runs.
 */
export const PNPM = {
  version: "12.20.0",
  tarball: "https://registry.npmjs.org/@pnpm/exe.linux-x64/-/exe.linux-x64-12.20.0.tgz",
  integrity:
    "sha512-FQlCX0bSn8CBQQodfWYIv9Nq98/Zpxaoj5onCzHuSdfaO7bGXUDZAtscaaEuJnxkIQOle7mVOLssoEy4Gp9shA==",
} as const;

/** The base's licence notice, which the image must carry verbatim (it redistributes the base). */
const NOTICE = "third-party-licenses/upstream-MIT-LICENSE.txt";

/** Where a build reads `.env` files from: the repo's root config, and each app's own Vite root. */
const ENV_FILE_FOLDERS = [".", "apps/web", "apps/desktop", "apps/server"];

/** The builds' environment: enough to find the tools and their caches, nothing else of the caller's. */
const buildEnv: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries({
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USER: process.env.USER,
    LANG: process.env.LANG,
    TERM: process.env.TERM,
    TMPDIR: process.env.TMPDIR,
    CSC_IDENTITY_AUTO_DISCOVERY: "false",
  }).filter(([, value]) => value !== undefined),
);

const run = (command: string, args: ReadonlyArray<string>, cwd = repo) => {
  console.log(`[patchy-dist] ${command} ${args.join(" ")}`);
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    env: buildEnv,
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (${result.status ?? result.signal})`);
  }
};

const readJson = (file: string) => JSON.parse(NodeFS.readFileSync(file, "utf8"));

const sha = (algorithm: "sha256" | "sha512", bytes: Uint8Array) =>
  NodeCrypto.createHash(algorithm).update(bytes).digest();

/** Refuses a build that could differ from the committed tree: changes, or `.env` files it reads. */
const refuseLocalState = (allowDirty: boolean) => {
  const status = NodeChildProcess.execFileSync("git", ["status", "--porcelain"], {
    cwd: repo,
    encoding: "utf8",
  });
  if (status.trim() !== "" && !allowDirty) {
    throw new Error(
      `The checkout has uncommitted changes:\n${status}Commit them, or pass --allow-dirty.`,
    );
  }
  const envFiles = ENV_FILE_FOLDERS.flatMap((folder) =>
    NodeFS.readdirSync(NodePath.join(repo, folder))
      .filter((name) => name.startsWith(".env"))
      .map((name) => NodePath.join(folder, name)),
  );
  if (envFiles.length > 0) {
    throw new Error(`The build would read ${envFiles.join(", ")}: move them aside first.`);
  }
};

/** Fetches the pinned pnpm, checks its digest and unpacks the binary into `folder`. */
const stagePnpm = async (folder: string) => {
  const response = await fetch(PNPM.tarball);
  if (!response.ok) {
    throw new Error(`pnpm ${PNPM.version} couldn't be fetched (${response.status})`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (`sha512-${sha("sha512", bytes).toString("base64")}` !== PNPM.integrity) {
    throw new Error(`pnpm ${PNPM.version} didn't match its digest`);
  }
  const archive = NodePath.join(stage, "pnpm.tgz");
  NodeFS.writeFileSync(archive, bytes);
  NodeFS.mkdirSync(folder, { recursive: true });
  const unpack = ["-xzf", archive, "-C", folder, "--strip-components=1"];
  run("tar", [...unpack, "package/pnpm", "package/LICENSE"]);
  NodeFS.rmSync(archive);
};

/**
 * The Electron the image packages: its release zip, checked against the checksum Electron's own npm
 * package pins (`checksums.json`), and unpacked fresh. A cached zip is used only once it matches;
 * otherwise it comes from Electron's release. Any mismatch refuses the build.
 */
const stageElectron = async (version: string): Promise<string> => {
  const require = NodeModule.createRequire(NodePath.join(repo, "apps/desktop/package.json"));
  const pinned = readJson(
    NodePath.join(NodePath.dirname(require.resolve("electron/package.json")), "checksums.json"),
  );
  const name = `electron-v${version}-linux-x64.zip`;
  const expected: string | undefined = pinned[name];
  if (expected === undefined) throw new Error(`Electron's package pins no checksum for ${name}`);
  const cacheRoot = NodePath.join(NodeOS.homedir(), ".cache", "electron");
  const cached = NodeFS.existsSync(cacheRoot)
    ? NodeFS.readdirSync(cacheRoot)
        .map((folder) => NodePath.join(cacheRoot, folder, name))
        .find((file) => NodeFS.existsSync(file))
    : undefined;
  let bytes: Uint8Array | undefined =
    cached === undefined ? undefined : new Uint8Array(NodeFS.readFileSync(cached));
  if (bytes === undefined || sha("sha256", bytes).toString("hex") !== expected) {
    const url = `https://github.com/electron/electron/releases/download/v${version}/${name}`;
    console.log(`[patchy-dist] fetching ${url}`);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${name} couldn't be fetched (${response.status})`);
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  if (sha("sha256", bytes).toString("hex") !== expected) {
    throw new Error(`${name} didn't match the checksum Electron's package pins`);
  }
  const zip = NodePath.join(release, name);
  const folder = NodePath.join(release, `electron-v${version}-linux-x64`);
  NodeFS.writeFileSync(zip, bytes);
  NodeFS.rmSync(folder, { recursive: true, force: true });
  run("unzip", ["-q", zip, "-d", folder]);
  NodeFS.rmSync(zip);
  return folder;
};

/**
 * The workspace lockfile cut to one importer of the staged packages' server and desktop entries, so
 * a frozen install gets the workspace's graph, overrides and patches; and the stage manifest's
 * specifiers, a `catalog:` one spelled as its catalog's, as pnpm records it for a root project.
 */
export function stageLockfile(
  lockfile: string,
  names: ReadonlyArray<string>,
): { readonly lockfile: string; readonly specifiers: Readonly<Record<string, string>> } {
  const main = lockfile.split(/^---$/m).find((document) => /^settings:/m.test(document));
  if (main === undefined) throw new Error("pnpm-lock.yaml has no main document");
  const lines = main.trim().split("\n");
  const importersAt = lines.indexOf("importers:");
  const packagesAt = lines.indexOf("packages:");
  const unquote = (value: string) => value.trim().replace(/^'|'$/g, "");
  /** The entries under `header` at `indent`, each its name line and the lines indented under it. */
  const block = (from: number, header: string, indent: number) => {
    const found = new Map<string, Array<string>>();
    const start = lines.indexOf(header, from);
    let current: Array<string> | undefined;
    for (const line of lines.slice(start + 1)) {
      if (!line.startsWith(" ".repeat(indent))) break;
      if (!line.startsWith(" ".repeat(indent + 2))) {
        current = [line];
        found.set(unquote(line.trim().replace(/:$/, "")), current);
      } else current?.push(line);
    }
    return found;
  };
  const importer = (path: string) =>
    block(lines.indexOf(`  ${path}:`, importersAt), "    dependencies:", 6);
  const catalog = block(lines.indexOf("catalogs:"), "  default:", 4);
  const known = new Map([...importer("apps/desktop"), ...importer("apps/server")]);
  const specifiers: Record<string, string> = {};
  const entries = [...names].toSorted().flatMap((name) => {
    const entry = known.get(name);
    if (entry === undefined) throw new Error(`The lockfile has no entry for ${name}`);
    return entry.map((line) => {
      if (!line.trim().startsWith("specifier:")) return line;
      let specifier = unquote(line.trim().slice("specifier:".length));
      if (specifier === "catalog:") {
        const pinned = catalog.get(name)?.find((field) => field.trim().startsWith("specifier:"));
        if (pinned === undefined) throw new Error(`The lockfile's catalog has no ${name}`);
        specifier = unquote(pinned.trim().slice("specifier:".length));
      }
      specifiers[name] = specifier;
      return `${line.slice(0, line.indexOf("specifier:"))}specifier: ${specifier}`;
    });
  });
  // The documents before the main one (pnpm's own pin) stay as they are.
  const before = lockfile.slice(0, lockfile.indexOf(main));
  return {
    lockfile: `${before}\n${[
      ...lines.slice(0, importersAt + 1),
      "",
      "  .:",
      "    dependencies:",
      ...entries,
      "",
      ...lines.slice(packagesAt),
      "",
    ].join("\n")}`,
    specifiers,
  };
}

async function main() {
  const started = performance.now();
  refuseLocalState(process.argv.includes("--allow-dirty"));
  // Fresh production bundles: the desktop's main process, and the server with the web client in it.
  for (const output of ["apps/desktop/dist-electron", "apps/server/dist", "apps/web/dist"]) {
    NodeFS.rmSync(NodePath.join(repo, output), { recursive: true, force: true });
  }
  run("pnpm", ["run", "build:desktop:bundle"]);
  run("pnpm", ["exec", "vp", "run", "--filter", "patchy-desktop", "build"]);
  for (const built of [
    "apps/desktop/dist-electron/boot.cjs",
    "apps/server/dist/bin.mjs",
    "apps/server/dist/client/index.html",
  ]) {
    if (!NodeFS.existsSync(NodePath.join(repo, built))) throw new Error(`${built} wasn't built`);
  }

  NodeFS.rmSync(stage, { recursive: true, force: true });
  NodeFS.mkdirSync(stage, { recursive: true });
  for (const folder of ["apps/desktop/dist-electron", "apps/server/dist"]) {
    NodeFS.cpSync(NodePath.join(repo, folder), NodePath.join(stage, folder), { recursive: true });
  }
  // The packager's icon, and the one the app looks for in its archive (window, URL handler).
  const icon = NodePath.join(repo, "assets/prod/black-universal-1024.png");
  for (const target of ["build/icon.png", "apps/desktop/prod-resources/icon.png"]) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(stage, target)), { recursive: true });
    NodeFS.copyFileSync(icon, NodePath.join(stage, target));
  }
  NodeFS.mkdirSync(NodePath.join(stage, NodePath.dirname(NOTICE)), { recursive: true });
  NodeFS.copyFileSync(NodePath.join(repo, NOTICE), NodePath.join(stage, NOTICE));
  await stagePnpm(NodePath.join(stage, "pnpm"));

  // Only what the bundles load from disk (the base's own lists of runtime externals), with the
  // specifiers their packages declare, installed frozen to the workspace lockfile: the stage takes
  // the workspace's settings, catalogs, overrides, patches and pnpmfile, without its package list.
  const server = readJson(NodePath.join(repo, "apps/server/package.json"));
  const desktop = readJson(NodePath.join(repo, "apps/desktop/package.json"));
  const staged = stageLockfile(
    NodeFS.readFileSync(NodePath.join(repo, "pnpm-lock.yaml"), "utf8"),
    Object.keys({
      ...selectDesktopRuntimeExternalDependencies(desktop.dependencies),
      ...selectCliRuntimeExternalDependencies(server.dependencies),
    }),
  );
  const dependencies = staged.specifiers;
  const workspace = NodeFS.readFileSync(NodePath.join(repo, "pnpm-workspace.yaml"), "utf8");
  // The stage is a workspace of its own root only: pnpm keeps catalogs and the lockfile's form then.
  const withoutPackages = workspace.replace(/^packages:\n(?:[ \t].*\n|\n)*/m, "");
  NodeFS.writeFileSync(
    NodePath.join(stage, "pnpm-workspace.yaml"),
    [
      "packages:",
      '  - "."',
      "",
      withoutPackages.trimEnd(),
      "",
      "# The stage installs a few packages, so most of the workspace's patches go unused.",
      "allowUnusedPatches: true",
      "supportedArchitectures:",
      "  os: [linux]",
      "  cpu: [x64]",
      "  libc: [glibc]",
      "",
    ].join("\n"),
  );
  NodeFS.writeFileSync(NodePath.join(stage, "pnpm-lock.yaml"), staged.lockfile);
  NodeFS.copyFileSync(NodePath.join(repo, ".pnpmfile.cjs"), NodePath.join(stage, ".pnpmfile.cjs"));
  NodeFS.cpSync(NodePath.join(repo, "patches"), NodePath.join(stage, "patches"), {
    recursive: true,
  });

  const electron = await stageElectron(desktop.dependencies.electron);
  const manifest = {
    name: "patchy-desktop",
    productName: "Patchy",
    version: server.version,
    private: true,
    description: "Patchy: your company's tools, and an assistant that builds them.",
    author: "Patchy",
    main: "apps/desktop/dist-electron/boot.cjs",
    // The repo's own pnpm installs the stage, as the lockfile pins it.
    packageManager: readJson(NodePath.join(repo, "package.json")).packageManager,
    dependencies,
    build: {
      appId: "com.patchyhq.PatchyDesktop",
      productName: "Patchy",
      artifactName: "Patchy-${version}-${arch}.${ext}",
      electronVersion: desktop.dependencies.electron,
      electronDist: electron,
      electronLanguages: ["en-US"],
      // node-pty ships a prebuild for glibc 2.28; a rebuild here would need this machine's glibc.
      npmRebuild: false,
      directories: { buildResources: "build", output: "dist" },
      files: [
        "**/*",
        "!{pnpm,patches,cursor-sdk,third-party-licenses}/**",
        "!{pnpm-workspace.yaml,pnpm-lock.yaml,.pnpmfile.cjs}",
        "!**/*.map",
        "!**/*.d.cts",
        // Dependencies' own tests.
        "!**/node_modules/**/{test,tests,__tests__}/**",
        "!**/node_modules/**/*.{test,spec}.{js,cjs,mjs,ts,cts,mts}",
        // Platform helpers that need real paths ship beside the archive (cursor-sdk below); the
        // Claude SDK's bundled CLIs aren't used (the person's own Claude Code is).
        "!**/node_modules/@cursor/sdk-*/**/*",
        "!**/node_modules/@anthropic-ai/claude-agent-sdk-*/**/*",
        // node-pty: its Linux x64 prebuild only, never a build made on this machine.
        "!**/node_modules/node-pty/build/**",
        "!**/node_modules/node-pty/prebuilds/{darwin-*,win32-*,linux-arm64}/**",
        "!**/node_modules/node-pty/third_party/conpty/**/*",
      ],
      asarUnpack: ["**/node_modules/@transcribe-cpp/**/*.{so,so.*}"],
      extraResources: [
        { from: "pnpm", to: "pnpm" },
        { from: "third-party-licenses", to: "third-party-licenses" },
        // Cursor's SDK walks up from the server's entry to `node_modules/@cursor/sdk-<platform>`.
        { from: "cursor-sdk", to: "node_modules/@cursor" },
      ],
      publish: null,
      // The static AppImage runtime, so a computer with only FUSE 3 needs no libfuse2.
      toolsets: { appimage: "1.0.3" },
      linux: {
        target: ["AppImage"],
        executableName: "patchy-desktop",
        icon: "build/icon.png",
        category: "Office",
        synopsis: "Your company's tools, and an assistant that builds them",
        desktop: { entry: { StartupWMClass: "com.patchyhq.PatchyDesktop" } },
      },
    },
  };
  NodeFS.writeFileSync(
    NodePath.join(stage, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );

  run("pnpm", ["install", "--frozen-lockfile", "--prod"], stage);
  // The Linux x64 helper of the pinned SDK, copied out of the store with real files.
  NodeFS.cpSync(
    NodeFS.realpathSync(NodePath.join(stage, "node_modules/@cursor/sdk-linux-x64")),
    NodePath.join(stage, "cursor-sdk/sdk-linux-x64"),
    { recursive: true, dereference: true },
  );
  run("pnpm", [
    "--filter",
    "@patchy-desktop/desktop",
    "exec",
    "electron-builder",
    "--projectDir",
    stage,
    "--linux",
    "AppImage",
    "--x64",
    "--publish",
    "never",
  ]);

  const name = `Patchy-${server.version}-x86_64.AppImage`;
  const target = NodePath.join(release, name);
  NodeFS.copyFileSync(NodePath.join(stage, "dist", name), target);
  NodeFS.chmodSync(target, 0o755);
  // The finished image carries the base's notice verbatim, or it isn't a build.
  const check = NodeFS.mkdtempSync(NodePath.join(release, "notice-check-"));
  run(target, ["--appimage-extract", `resources/${NOTICE}`], check);
  const shipped = NodePath.join(check, "squashfs-root/resources", NOTICE);
  const carried =
    NodeFS.existsSync(shipped) &&
    NodeFS.readFileSync(shipped).equals(NodeFS.readFileSync(NodePath.join(repo, NOTICE)));
  NodeFS.rmSync(check, { recursive: true, force: true });
  if (!carried) {
    NodeFS.rmSync(target);
    throw new Error(`The image doesn't carry ${NOTICE} verbatim; removed it.`);
  }
  const megabytes = (NodeFS.statSync(target).size / 1024 / 1024).toFixed(0);
  const minutes = ((performance.now() - started) / 60_000).toFixed(1);
  console.log(
    `[patchy-dist] ${NodePath.relative(repo, target)}: ${megabytes} MB in ${minutes} min`,
  );
}

if (import.meta.main) await main();
