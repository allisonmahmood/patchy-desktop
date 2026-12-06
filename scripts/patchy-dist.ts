#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off - A one-shot build; synchronous Node APIs keep it small.
// The downloadable Linux build (pnpm patchy:dist; PATCHY.md › The downloadable build): builds the
// server, web and desktop bundles, stages them with only the packages they load from disk, brings
// a pinned pnpm, and packs an unsigned AppImage with the base's packager into release/. No signing,
// no publishing, no update feed.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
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

/** The workspace settings the staged install carries over, so it keeps the repo's rules. */
const CARRIED_BUILDS = ["node-pty", "koffi", "bufferutil", "utf-8-validate", "electron"];

const run = (command: string, args: ReadonlyArray<string>, cwd = repo) => {
  console.log(`[patchy-dist] ${command} ${args.join(" ")}`);
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false" },
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (${result.status ?? result.signal})`);
  }
};

/**
 * One top-level block of pnpm-workspace.yaml: `key: value` entries, or `- item` entries, unquoted.
 * Enough for the flat blocks the staged install carries over; comments and blank lines are skipped.
 */
export function workspaceBlock(source: string, key: string): ReadonlyArray<string> {
  const lines = source.split("\n");
  const start = lines.findIndex((line) => line.trimEnd() === `${key}:`);
  if (start === -1) return [];
  const block: Array<string> = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const entry = line.replace(/\s+#.*$/, "").trim();
    if (entry === "" || entry.startsWith("#")) continue;
    block.push(entry);
  }
  return block;
}

const unquote = (value: string) => value.trim().replace(/^["']|["']$/g, "");

/** `key: value` entries as a record (keys may hold `@version`, so split at the last `: `). */
const entries = (block: ReadonlyArray<string>) =>
  Object.fromEntries(
    block.map((entry) => {
      const at = entry.lastIndexOf(": ");
      return [unquote(entry.slice(0, at)), unquote(entry.slice(at + 2))];
    }),
  );

const readJson = (file: string) => JSON.parse(NodeFS.readFileSync(file, "utf8"));

/** The version installed for `name` in a workspace package, so the stage matches the lockfile. */
const installedVersion = (workspacePackage: string, name: string): string =>
  readJson(NodePath.join(repo, workspacePackage, "node_modules", name, "package.json")).version;

/** Fetches the pinned pnpm, checks its digest and unpacks the binary into `folder`. */
const stagePnpm = async (folder: string) => {
  const response = await fetch(PNPM.tarball);
  if (!response.ok)
    throw new Error(`pnpm ${PNPM.version} couldn't be fetched (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = `sha512-${NodeCrypto.createHash("sha512").update(bytes).digest("base64")}`;
  if (digest !== PNPM.integrity) throw new Error(`pnpm ${PNPM.version} didn't match its digest`);
  const archive = NodePath.join(stage, "pnpm.tgz");
  NodeFS.writeFileSync(archive, bytes);
  NodeFS.mkdirSync(folder, { recursive: true });
  run("tar", [
    "-xzf",
    archive,
    "-C",
    folder,
    "--strip-components=1",
    "package/pnpm",
    "package/LICENSE",
  ]);
  NodeFS.rmSync(archive);
};

async function main() {
  const started = performance.now();
  // The production bundles: the desktop's main process, and the server with the web client in it.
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
  await stagePnpm(NodePath.join(stage, "pnpm"));

  // Only what the bundles load from disk: the base's own lists of runtime externals, at the
  // versions the lockfile installed.
  const server = readJson(NodePath.join(repo, "apps/server/package.json"));
  const desktop = readJson(NodePath.join(repo, "apps/desktop/package.json"));
  const dependencies = Object.fromEntries([
    ...Object.keys(selectCliRuntimeExternalDependencies(server.dependencies)).map((name) => [
      name,
      installedVersion("apps/server", name),
    ]),
    ...Object.keys(selectDesktopRuntimeExternalDependencies(desktop.dependencies)).map((name) => [
      name,
      installedVersion("apps/desktop", name),
    ]),
  ]);
  const workspace = NodeFS.readFileSync(NodePath.join(repo, "pnpm-workspace.yaml"), "utf8");
  const allowBuilds = entries(workspaceBlock(workspace, "allowBuilds"));
  const patches = Object.fromEntries(
    Object.entries(entries(workspaceBlock(workspace, "patchedDependencies"))).filter(
      ([key]) =>
        dependencies[key.slice(0, key.lastIndexOf("@"))] === key.slice(key.lastIndexOf("@") + 1),
    ),
  );
  for (const file of Object.values(patches)) {
    NodeFS.cpSync(NodePath.join(repo, file), NodePath.join(stage, file));
  }
  // JSON is YAML: the stage's own workspace, with the repo's build approvals, patches and its
  // release-age exceptions (the release age itself is never lowered).
  const stageWorkspace = {
    supportedArchitectures: { os: ["linux"], cpu: ["x64"], libc: ["glibc"] },
    allowBuilds: Object.fromEntries(
      CARRIED_BUILDS.filter((name) => name in allowBuilds).map((name) => [
        name,
        allowBuilds[name] === "true",
      ]),
    ),
    patchedDependencies: patches,
    minimumReleaseAgeExclude: workspaceBlock(workspace, "minimumReleaseAgeExclude").map((item) =>
      unquote(item.replace(/^-\s*/, "")),
    ),
  };
  NodeFS.writeFileSync(
    NodePath.join(stage, "pnpm-workspace.yaml"),
    `${JSON.stringify(stageWorkspace, null, 2)}\n`,
  );

  const require = NodeModule.createRequire(NodePath.join(repo, "apps/desktop/package.json"));
  const electron = NodePath.dirname(require.resolve("electron/package.json"));
  const manifest = {
    name: "patchy-desktop",
    productName: "Patchy",
    version: server.version,
    private: true,
    description: "Patchy: your company's tools, and an assistant that builds them.",
    author: "Patchy",
    main: "apps/desktop/dist-electron/boot.cjs",
    dependencies,
    devDependencies: { electron: desktop.dependencies.electron },
    build: {
      appId: "com.patchyhq.PatchyDesktop",
      productName: "Patchy",
      artifactName: "Patchy-${version}-${arch}.${ext}",
      electronVersion: desktop.dependencies.electron,
      // The Electron the repo already installed, rather than a second download.
      electronDist: NodePath.join(electron, "dist"),
      electronLanguages: ["en-US"],
      directories: { buildResources: "build", output: "dist" },
      files: [
        "**/*",
        "!pnpm/**",
        "!patches/**",
        "!pnpm-workspace.yaml",
        "!**/*.map",
        "!**/*.d.cts",
        // Cursor's and the Claude SDK's platform helpers need real paths outside the archive.
        "!**/node_modules/@cursor/sdk-*/**/*",
        "!**/node_modules/@anthropic-ai/claude-agent-sdk-*/**/*",
        "!**/node_modules/node-pty/prebuilds/{darwin,win32}-*/**/*",
        "!**/node_modules/node-pty/third_party/conpty/**/*",
      ],
      asarUnpack: ["**/node_modules/@transcribe-cpp/**/*.{so,so.*}"],
      extraResources: [{ from: "pnpm", to: "pnpm" }],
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

  run("pnpm", ["install", "--prod"], stage);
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
  const built = NodePath.join(stage, "dist", name);
  const target = NodePath.join(release, name);
  NodeFS.copyFileSync(built, target);
  NodeFS.chmodSync(target, 0o755);
  const megabytes = (NodeFS.statSync(target).size / 1024 / 1024).toFixed(0);
  const minutes = ((performance.now() - started) / 60_000).toFixed(1);
  console.log(
    `[patchy-dist] ${NodePath.relative(repo, target)}: ${megabytes} MB in ${minutes} min`,
  );
}

if (import.meta.main) await main();
