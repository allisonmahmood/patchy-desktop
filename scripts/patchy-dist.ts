#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-fetch -- A one-shot build; synchronous Node APIs keep it small.
// The downloadable build (pnpm patchy:dist; PATCHY.md › The downloadable build): builds the server,
// web and desktop bundles from a clean checkout, stages them with only the packages they load from
// disk (installed frozen to the workspace lockfile), brings a pinned pnpm, and packs an unsigned app
// with the base's packager, on an Electron checked against the checksum Electron's own package pins,
// into release/. On Linux an AppImage for x64; on a Mac a dmg for Apple silicon (`--x64`: Intel),
// signed ad hoc so it opens at all. No Developer ID, no notarising, no publishing.
//
//   pnpm patchy:dist [--allow-dirty] [--x64]
//     --allow-dirty  builds a checkout with uncommitted changes
//     --x64          on a Mac, builds for Intel instead of Apple silicon
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { CLI_RELEASE_REPOSITORY } from "@patchy-desktop/shared/cliRelease";

import { selectCliRuntimeExternalDependencies } from "./lib/cli-external-packages.ts";
import { selectDesktopRuntimeExternalDependencies } from "./lib/desktop-external-packages.ts";
import { resolveTaggedSourceVersion } from "./lib/tagged-source-version.ts";

const repo = NodePath.resolve(import.meta.dirname, "..");
const release = NodePath.join(repo, "release");

/**
 * What a build is for, in the names Electron, pnpm, node-pty and Cursor all give their per-system
 * files: the system it runs on (`os`) and the chip (`arch`).
 */
export type Target = "linux-x64" | "darwin-arm64" | "darwin-x64";

/** Every prebuild folder node-pty ships; a build keeps only its own target's. */
const NODE_PTY_PREBUILDS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
] as const;

/**
 * The target of a build on this computer: Linux builds for x64, a Mac for Apple silicon unless
 * `--x64` asks for Intel. A build is made on the system it is for (the packagers need its tools).
 */
export function resolveTarget(platform: NodeJS.Platform, argv: ReadonlyArray<string>): Target {
  if (platform === "darwin") return argv.includes("--x64") ? "darwin-x64" : "darwin-arm64";
  if (platform === "linux") return "linux-x64";
  throw new Error(`patchy:dist builds on Linux or a Mac, not ${platform}.`);
}

/**
 * The pnpm a build brings, so a computer with no developer tools can build a patch: pnpm's own
 * native binary for the target (the `pnpm` package only fetches it on first use), from its official
 * npm release, checked against these digests. Never fetched when the app runs.
 */
export const PNPM = {
  version: "12.20.0",
  integrity: {
    "linux-x64":
      "sha512-FQlCX0bSn8CBQQodfWYIv9Nq98/Zpxaoj5onCzHuSdfaO7bGXUDZAtscaaEuJnxkIQOle7mVOLssoEy4Gp9shA==",
    "darwin-arm64":
      "sha512-W1/HpqljOibAKfiZWGugHBrsYSVIw7VOOle/zkRIMK49S4PUdJw0Fnpv0Xummo5RE59TLFWvEHYzsfOCd8yfBg==",
    "darwin-x64":
      "sha512-OU+Mfuk+pJQwnWSveYDbBRHPfOIILk24cn/Mrzg6rvf6CSAXnQEiUqwJYfokB3wDCw0s8N+q/AszVusc9CihIQ==",
  } satisfies Record<Target, string>,
} as const;

/** The base's licence notice, which the app must carry verbatim (it redistributes the base). */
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
    PATCHY_DESKTOP_DESKTOP_UPDATE_REPOSITORY: CLI_RELEASE_REPOSITORY,
    // The release workflow names a version. Only its builds send usage data (`PatchyIngest.ts`).
    PATCHY_DESKTOP_TELEMETRY_CHANNEL: process.env.PATCHY_RELEASE_VERSION ? "stable" : undefined,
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

/** The same version goes into both Vite builds, Electron and the installer filename. */
export function releaseVersion(version: string): string {
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)) {
    throw new Error(`Expected a release version like 0.2.1, got ${JSON.stringify(version)}`);
  }
  return version;
}

/** ONNX ships every platform together. An Intel Mac can't load its Apple silicon binding. */
export function pruneOnnxBindings(stage: string, target: Target) {
  const bin = NodePath.join(stage, "node_modules/onnxruntime-node/bin/napi-v6");
  for (const system of NodeFS.readdirSync(bin)) {
    const dir = NodePath.join(bin, system);
    for (const cpu of NodeFS.readdirSync(dir)) {
      if (`${system}-${cpu}` !== target) {
        NodeFS.rmSync(NodePath.join(dir, cpu), { recursive: true });
      }
    }
  }
}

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

/** Fetches the target's pinned pnpm, checks its digest and unpacks the binary into `folder`. */
const stagePnpm = async (target: Target, stage: string, folder: string) => {
  const tarball = `https://registry.npmjs.org/@pnpm/exe.${target}/-/exe.${target}-${PNPM.version}.tgz`;
  const response = await fetch(tarball);
  if (!response.ok) {
    throw new Error(`pnpm ${PNPM.version} couldn't be fetched (${response.status})`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (`sha512-${sha("sha512", bytes).toString("base64")}` !== PNPM.integrity[target]) {
    throw new Error(`pnpm ${PNPM.version} for ${target} didn't match its digest`);
  }
  const archive = NodePath.join(stage, "pnpm.tgz");
  NodeFS.writeFileSync(archive, bytes);
  NodeFS.mkdirSync(folder, { recursive: true });
  const unpack = ["-xzf", archive, "-C", folder, "--strip-components=1"];
  run("tar", [...unpack, "package/pnpm", "package/LICENSE"]);
  NodeFS.rmSync(archive);
};

/**
 * The Electron the app packages: its release zip, checked against the checksum Electron's own npm
 * package pins (`checksums.json`), and unpacked fresh. A cached zip is used only once it matches;
 * otherwise it comes from Electron's release. Any mismatch refuses the build.
 */
const stageElectron = async (version: string, target: Target): Promise<string> => {
  const require = NodeModule.createRequire(NodePath.join(repo, "apps/desktop/package.json"));
  const pinned = readJson(
    NodePath.join(NodePath.dirname(require.resolve("electron/package.json")), "checksums.json"),
  );
  const name = `electron-v${version}-${target}.zip`;
  const expected: string | undefined = pinned[name];
  if (expected === undefined) throw new Error(`Electron's package pins no checksum for ${name}`);
  // Where Electron's own install step caches its zips (a build runs on the system it is for).
  const cacheRoot = target.startsWith("darwin")
    ? NodePath.join(NodeOS.homedir(), "Library", "Caches", "electron")
    : NodePath.join(NodeOS.homedir(), ".cache", "electron");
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
  const folder = NodePath.join(release, `electron-v${version}-${target}`);
  NodeFS.writeFileSync(zip, bytes);
  NodeFS.rmSync(folder, { recursive: true, force: true });
  // A Mac's Electron.app holds framework symlinks; ditto keeps them as macOS's own archiver does.
  if (target.startsWith("darwin")) run("ditto", ["-x", "-k", zip, folder]);
  else run("unzip", ["-q", zip, "-d", folder]);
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

/** Exercise the installed backend with the installer's own runtime, without opening a window. */
function verifyPackagedVersion(executable: string, resources: string, version: string) {
  using temporaryHome = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "patchy-version-"),
  );
  const home = temporaryHome.path;
  const result = NodeChildProcess.execFileSync(
    executable,
    [NodePath.join(resources, "app.asar/apps/server/dist/bin.mjs"), "--version"],
    {
      cwd: home,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...buildEnv,
        HOME: home,
        PATCHY_DESKTOP_HOME: home,
        PATCHY_DESKTOP_INSTANCE: "none",
        ELECTRON_RUN_AS_NODE: "1",
      },
    },
  ).trim();
  if (result !== `patchy-desktop v${version}`) {
    throw new Error(`Packaged server reported ${result}, expected v${version}`);
  }
  console.log(`[patchy-dist] verified ${result}`);
}

/** Mach-O's first four bytes as they sit on disk: thin 64- and 32-bit, and fat (universal). */
const MACH_O_MAGIC = new Set(["cffaedfe", "cefaedfe", "cafebabe", "cafebabf"]);

/** Every Mach-O file under `folder`: what the system may load or run, so what must be signed. */
export function findMachO(folder: string): ReadonlyArray<string> {
  const found: Array<string> = [];
  const head = Buffer.alloc(4);
  for (const entry of NodeFS.readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = NodePath.join(entry.parentPath, entry.name);
    const fd = NodeFS.openSync(file, "r");
    const read = NodeFS.readSync(fd, head, 0, 4, 0);
    NodeFS.closeSync(fd);
    if (read === 4 && MACH_O_MAGIC.has(head.toString("hex"))) found.push(file);
  }
  return found;
}

/**
 * What stops a Mac app from opening, as one line each: a bundle whose seal doesn't verify (macOS then
 * calls a downloaded copy damaged, with no way past it), or a file the system would run that isn't
 * validly signed or has no code for this chip (Apple silicon runs no unsigned code at all).
 */
const macAppProblems = (app: string, arch: "arm64" | "x86_64"): ReadonlyArray<string> => {
  const quiet = (command: string, args: ReadonlyArray<string>) =>
    NodeChildProcess.spawnSync(command, args, { encoding: "utf8", env: buildEnv });
  const problems: Array<string> = [];
  const sealed = quiet("codesign", ["--verify", "--deep", "--strict", app]);
  if (sealed.status !== 0) problems.push(`the bundle's signature: ${sealed.stderr.trim()}`);
  const binaries = findMachO(app);
  // A sealed app that left out a runtime helper would still verify.
  for (const helper of ["pnpm", "spawn-helper", "pty.node", "patchy-mac-installer"]) {
    const file = binaries.find((binary) =>
      helper === "patchy-mac-installer"
        ? binary === NodePath.join(app, "Contents/Resources", helper)
        : NodePath.basename(binary) === helper,
    );
    if (file === undefined) problems.push(`${helper} is missing`);
    else if (helper !== "pty.node" && (NodeFS.statSync(file).mode & 0o111) === 0) {
      problems.push(`${helper} isn't executable`);
    }
  }
  for (const file of binaries) {
    const where = NodePath.relative(app, file);
    if (quiet("codesign", ["--verify", "--strict", file]).status !== 0) {
      problems.push(`${where} isn't validly signed`);
    }
    const archs = quiet("lipo", ["-archs", file]).stdout.trim().split(/\s+/);
    if (!archs.includes(arch)) problems.push(`${where} has no ${arch} code (${archs.join(" ")})`);
  }
  console.log(`[patchy-dist] checked the seal and ${binaries.length} executables for ${arch}`);
  return problems;
};

async function main() {
  const started = performance.now();
  // oxlint-disable-next-line patchy-desktop/no-global-process-runtime -- A one-shot build script with no Effect runtime.
  const target = resolveTarget(NodeOS.platform(), process.argv.slice(2));
  const mac = target.startsWith("darwin");
  const arch = target === "darwin-arm64" ? "arm64" : "x64";
  const stage = NodePath.join(release, `${target}-stage`);
  refuseLocalState(process.argv.includes("--allow-dirty"));
  const server = readJson(NodePath.join(repo, "apps/server/package.json"));
  const version = releaseVersion(
    process.env.PATCHY_RELEASE_VERSION ?? resolveTaggedSourceVersion(repo, server.version),
  );
  buildEnv.APP_VERSION = version;
  // Fresh production bundles: the desktop's main process, and the server with the web client in it.
  for (const output of ["apps/desktop/dist-electron", "apps/server/dist", "apps/web/dist"]) {
    NodeFS.rmSync(NodePath.join(repo, output), { recursive: true, force: true });
  }
  run("pnpm", ["run", "build:desktop:bundle"]);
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
  // The packager's icon (a Mac's has its rounded square drawn in), and the one the app looks for in
  // its archive (window, URL handler).
  const icon = NodePath.join(repo, "assets/prod/black-universal-1024.png");
  const packagerIcon = mac ? NodePath.join(repo, "assets/prod/black-macos-1024.png") : icon;
  NodeFS.mkdirSync(NodePath.join(stage, "build"), { recursive: true });
  NodeFS.copyFileSync(packagerIcon, NodePath.join(stage, "build/icon.png"));
  NodeFS.mkdirSync(NodePath.join(stage, "apps/desktop/prod-resources"), { recursive: true });
  NodeFS.copyFileSync(icon, NodePath.join(stage, "apps/desktop/prod-resources/icon.png"));
  NodeFS.mkdirSync(NodePath.join(stage, NodePath.dirname(NOTICE)), { recursive: true });
  NodeFS.copyFileSync(NodePath.join(repo, NOTICE), NodePath.join(stage, NOTICE));
  await stagePnpm(target, stage, NodePath.join(stage, "pnpm"));

  // Only what the bundles load from disk (the base's own lists of runtime externals), with the
  // specifiers their packages declare, installed frozen to the workspace lockfile: the stage takes
  // the workspace's settings, catalogs, overrides, patches and pnpmfile, without its package list.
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
      `  os: [${mac ? "darwin" : "linux"}]`,
      `  cpu: [${arch}]`,
      ...(mac ? [] : ["  libc: [glibc]"]),
      "",
    ].join("\n"),
  );
  NodeFS.writeFileSync(NodePath.join(stage, "pnpm-lock.yaml"), staged.lockfile);
  NodeFS.copyFileSync(NodePath.join(repo, ".pnpmfile.cjs"), NodePath.join(stage, ".pnpmfile.cjs"));
  NodeFS.cpSync(NodePath.join(repo, "patches"), NodePath.join(stage, "patches"), {
    recursive: true,
  });

  const electron = await stageElectron(desktop.dependencies.electron, target);
  const otherPrebuilds = NODE_PTY_PREBUILDS.filter((folder) => folder !== target);
  if (mac) {
    const helper = NodePath.join(stage, "build/patchy-mac-installer");
    run("xcrun", [
      "swiftc",
      "-O",
      "-target",
      // Match Electron's deployment target. New arm64 toolchains lack Intel Swift 5.6 backports.
      `${arch === "x64" ? "x86_64" : arch}-apple-macosx13.0`,
      NodePath.join(repo, "apps/desktop/src/patchy/patchyMacInstaller.swift"),
      "-o",
      helper,
    ]);
    run("codesign", ["--force", "--sign", "-", helper]);
  }
  const platform = mac
    ? {
        mac: {
          target: ["dmg"],
          icon: "build/icon.png",
          category: "public.app-category.productivity",
          // Signed ad hoc ("-"): Apple silicon runs nothing unsigned, and a sealed bundle is what
          // lets macOS offer Open Anyway for a download instead of calling it damaged. The hardened
          // runtime is for notarising, which this build doesn't do.
          identity: "-",
          hardenedRuntime: false,
          extendInfo: {
            // macOS 26 offers Messages/Mail codes in every text field unless opted out.
            NSAutoFillRequiresTextContentTypeForOneTimeCodeOnMac: true,
            // Agents' commands and pages beside the chat act as the app; macOS ends an app that
            // asks for the camera or microphone without saying why.
            NSCameraUsageDescription: "Commands your assistant runs may use the camera.",
            NSMicrophoneUsageDescription: "Commands your assistant runs may use the microphone.",
            NSScreenCaptureUsageDescription:
              "Patchy uses screen access for window snapshots and to start chat minimap audio sync. Sync stops video immediately.",
            NSAudioCaptureUsageDescription:
              "The chat minimap reacts to system audio, including calls and alerts. Audio stays on this Mac and is never saved.",
            NSLocalNetworkUsageDescription:
              "Commands your assistant runs may reach devices on your local network.",
            NSAppleEventsUsageDescription: "Commands your assistant runs may control other apps.",
          },
          protocols: [{ name: "Patchy", schemes: ["patchy-desktop"] }],
        },
      }
    : {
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
      };
  const manifest = {
    name: "patchy-desktop",
    productName: "Patchy",
    version,
    private: true,
    description: "Patchy: your company's tools, and an assistant that builds them.",
    author: "Patchy",
    main: "apps/desktop/dist-electron/boot.cjs",
    // The repo's own pnpm installs the stage, as the lockfile pins it.
    packageManager: readJson(NodePath.join(repo, "package.json")).packageManager,
    dependencies,
    build: {
      // A Mac's is the base's bundle id (its dev launcher, boot service and policy profile use it).
      appId: mac ? "com.patchyhq.patchydesktop" : "com.patchyhq.PatchyDesktop",
      productName: "Patchy",
      artifactName: "Patchy-${version}-${arch}.${ext}",
      electronVersion: desktop.dependencies.electron,
      electronDist: electron,
      electronLanguages: ["en-US"],
      // Native packages run from their own prebuilds; a rebuild here would tie them to this
      // machine (on Linux, to its glibc; node-pty's prebuild needs 2.28).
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
        // node-pty: the target's own prebuild only, never a build made on this machine.
        "!**/node_modules/node-pty/build/**",
        `!**/node_modules/node-pty/prebuilds/{${otherPrebuilds.join(",")}}/**`,
        "!**/node_modules/node-pty/third_party/conpty/**/*",
        // Other native packages ship both Mac chips' prebuilds; macOS 27 warns that an app holding
        // code only for the other chip won't open on macOS 28.
        ...(mac
          ? [`!**/node_modules/**/prebuilds/darwin-${arch === "arm64" ? "x64" : "arm64"}/**`]
          : []),
      ],
      asarUnpack: ["**/node_modules/@transcribe-cpp/**/*.{so,so.*,dylib}"],
      extraResources: [
        ...(mac ? [{ from: "build/patchy-mac-installer", to: "patchy-mac-installer" }] : []),
        { from: "pnpm", to: "pnpm" },
        { from: "third-party-licenses", to: "third-party-licenses" },
        // Cursor's SDK walks up from the server's entry to `node_modules/@cursor/sdk-<platform>`.
        { from: "cursor-sdk", to: "node_modules/@cursor" },
      ],
      publish: null,
      ...platform,
    },
  };
  NodeFS.writeFileSync(
    NodePath.join(stage, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );

  run("pnpm", ["install", "--frozen-lockfile", "--prod"], stage);
  pruneOnnxBindings(stage, target);
  // The target's helper of the pinned SDK, copied out of the store with real files.
  NodeFS.cpSync(
    NodeFS.realpathSync(NodePath.join(stage, `node_modules/@cursor/sdk-${target}`)),
    NodePath.join(stage, `cursor-sdk/sdk-${target}`),
    { recursive: true, dereference: true },
  );
  run("pnpm", [
    "--filter",
    "@patchy-desktop/desktop",
    "exec",
    "electron-builder",
    "--projectDir",
    stage,
    ...(mac ? ["--mac", "dmg", `--${arch}`] : ["--linux", "AppImage", "--x64"]),
    "--publish",
    "never",
  ]);

  const name = mac ? `Patchy-${version}-${arch}.dmg` : `Patchy-${version}-x86_64.AppImage`;
  const packaged = NodePath.join(stage, "dist", name);
  const built = NodePath.join(release, name);
  // The finished file carries the base's notice verbatim, and a Mac's opens, or it isn't a build. It
  // is checked where the packager left it and reaches release/ only once it passes, so a refused
  // build is never there to pick up and never replaces the last good one.
  using directory = NodeFS.mkdtempDisposableSync(NodePath.join(release, "check-"));
  const check = directory.path;
  let problems: ReadonlyArray<string>;
  if (mac) {
    run("hdiutil", [
      "attach",
      packaged,
      "-readonly",
      "-nobrowse",
      "-noautoopen",
      "-mountpoint",
      check,
    ]);
    try {
      const app = NodePath.join(check, "Patchy.app");
      const shipped = NodePath.join(app, "Contents/Resources", NOTICE);
      problems = [
        ...(NodeFS.existsSync(shipped) &&
        NodeFS.readFileSync(shipped).equals(NodeFS.readFileSync(NodePath.join(repo, NOTICE)))
          ? []
          : [`it doesn't carry ${NOTICE} verbatim`]),
        ...macAppProblems(app, arch === "arm64" ? "arm64" : "x86_64"),
      ];
      // Local builds can cross-package the other Mac architecture. CI builds each natively.
      // oxlint-disable-next-line patchy-desktop/no-global-process-runtime -- This build script runs outside Effect.
      if (problems.length === 0 && arch === NodeOS.arch()) {
        verifyPackagedVersion(
          NodePath.join(app, "Contents/MacOS/Patchy"),
          NodePath.join(app, "Contents/Resources"),
          version,
        );
      }
    } finally {
      // A busy image is forced off, so a failed check never leaves it mounted.
      try {
        run("hdiutil", ["detach", check, "-quiet"]);
      } catch {
        run("hdiutil", ["detach", check, "-force"]);
      }
    }
  } else {
    NodeFS.chmodSync(packaged, 0o755);
    run(packaged, ["--appimage-extract"], check);
    verifyPackagedVersion(
      NodePath.join(check, "squashfs-root/patchy-desktop"),
      NodePath.join(check, "squashfs-root/resources"),
      version,
    );
    const shipped = NodePath.join(check, "squashfs-root/resources", NOTICE);
    problems =
      NodeFS.existsSync(shipped) &&
      NodeFS.readFileSync(shipped).equals(NodeFS.readFileSync(NodePath.join(repo, NOTICE)))
        ? []
        : [`it doesn't carry ${NOTICE} verbatim`];
  }
  if (problems.length > 0) {
    throw new Error(`${name} was refused:\n- ${problems.join("\n- ")}`);
  }
  NodeFS.copyFileSync(packaged, built);
  if (!mac) NodeFS.chmodSync(built, 0o755);
  const megabytes = (NodeFS.statSync(built).size / 1024 / 1024).toFixed(0);
  const minutes = ((performance.now() - started) / 60_000).toFixed(1);
  console.log(`[patchy-dist] ${NodePath.relative(repo, built)}: ${megabytes} MB in ${minutes} min`);
}

if (import.meta.main) await main();
