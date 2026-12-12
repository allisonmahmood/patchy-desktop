// Patchy prototype: building from the app (PATCHY.md › Building). The app keeps its own copy of the
// `patchy` CLI, staged from its instance's release under the app's home and run on the app's own
// runtime, and adds this computer to Patchy itself (the CLI's device login, run by the app). Nothing
// here touches a CLI the person installed, its login or `~/.local/bin`. PatchyAccount owns it.
// oxlint-disable effecttsgo/node-builtin-import -- staging unpacks a tarball, checks its digest and probes it in a child process
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import type { PatchyBuilding } from "@patchy-desktop/contracts";
import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { withoutRedirects } from "./PatchyCredentials.ts";

/**
 * Where the app keeps its CLI: the CLI's own state dir, the staged releases, the launchers, and the
 * `node` and `pnpm` sessions fall back on when the person has none (last on their PATH).
 */
export interface BuildingDirs {
  readonly home: string;
  readonly root: string;
  readonly state: string;
  readonly releases: string;
  readonly bin: string;
  readonly fallback: string;
}

export const buildingDirs = (baseDir: string): BuildingDirs => {
  const root = NodePath.join(baseDir, "patchy", "cli");
  return {
    home: baseDir,
    root,
    state: NodePath.join(root, "state"),
    releases: NodePath.join(root, "releases"),
    bin: NodePath.join(root, "bin"),
    fallback: NodePath.join(root, "fallback"),
  };
};

/**
 * The runtime the CLI runs on: the app's own executable, as Node when it is Electron. `entry` is the
 * server's own script, which `patchy-update` runs again (none for a packaged server executable).
 * `pnpm` is the one a downloadable build brings (`pnpm patchy:dist`), beside its archive.
 */
export interface Runtime {
  readonly execPath: string;
  readonly electron: boolean;
  readonly windows: boolean;
  readonly entry: string | undefined;
  readonly pnpm: string | undefined;
}

/** The server's own runtime: on Electron exactly when the desktop started it as Node. */
export const appRuntime = Effect.gen(function* () {
  const argument = (yield* HostProcess.IsExecutable)
    ? undefined
    : (yield* HostProcess.Arguments)[1];
  const entry = argument === undefined ? undefined : NodePath.resolve(argument);
  // Packaged, the server runs from `<resources>/app.asar`; the build puts pnpm in `<resources>/pnpm`.
  const archive = entry?.lastIndexOf(`${NodePath.sep}app.asar${NodePath.sep}`) ?? -1;
  const bundled =
    entry === undefined || archive === -1
      ? undefined
      : NodePath.join(entry.slice(0, archive), "pnpm", "pnpm");
  const pnpm =
    bundled !== undefined &&
    (yield* Effect.promise(() =>
      NodeFSP.access(bundled).then(
        () => true,
        () => false,
      ),
    ))
      ? bundled
      : undefined;
  return {
    execPath: yield* HostProcess.ExecutablePath,
    electron: (yield* HostProcess.Environment).ELECTRON_RUN_AS_NODE === "1",
    windows: (yield* HostProcess.Platform) === "win32",
    entry,
    pnpm,
  } satisfies Runtime;
});

/** Something Patchy or the disk refused; `offline` when Patchy couldn't be reached at all. */
export class BuildingFailed extends Schema.TaggedError<BuildingFailed>()("BuildingFailed", {
  reason: Schema.Literals(["offline", "cli", "login"]),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const offline = (detail: string) => new BuildingFailed({ reason: "offline", detail });
const cliFailed = (detail: string) => new BuildingFailed({ reason: "cli", detail });

const REQUEST_DEADLINE = Duration.seconds(20);
const DOWNLOAD_DEADLINE = Duration.minutes(3);
/** The release tarball is about 30 MB; anything far past that isn't one. */
const MAX_TARBALL_BYTES = 200 * 1024 * 1024;

/** One JSON request to the instance: its status and body, or offline. Never follows a redirect. */
const requestJson = (
  http: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<{ readonly status: number; readonly body: unknown }, BuildingFailed> =>
  http.execute(HttpClientRequest.setHeader(request, "accept", "application/json")).pipe(
    withoutRedirects,
    Effect.flatMap((answer) =>
      Effect.map(answer.json.pipe(Effect.orElseSucceed((): unknown => undefined)), (body) => ({
        status: answer.status,
        body,
      })),
    ),
    Effect.timeoutOrElse({
      duration: REQUEST_DEADLINE,
      orElse: () => Effect.fail(offline("Patchy didn't answer in time.")),
    }),
    Effect.mapError((cause) =>
      cause._tag === "BuildingFailed" ? cause : offline("Patchy couldn't be reached."),
    ),
  );

const bearer = (request: HttpClientRequest.HttpClientRequest, token: string) =>
  HttpClientRequest.setHeader(request, "authorization", `Bearer ${token}`);

// The CLI's own login file, `credentials.json` in its state dir: one entry per instance, as
// `patchy login` writes it, so the CLI reads the app's login as its own.
const Machine = Schema.Struct({ id: Schema.String, name: Schema.String });
const HostLogin = Schema.Struct({
  token: Schema.NonEmptyString,
  machine: Schema.optionalKey(Machine),
});
const decodeHostLogin = Schema.decodeUnknownOption(HostLogin);
const decodeHosts = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ hosts: Schema.Record(Schema.String, Schema.Unknown) })),
);

export interface MachineLogin {
  readonly token: string;
  readonly machine: typeof Machine.Type | undefined;
}

/** The login file's hosts: none when there is no file, `unreadable` when it can't be read as one. */
const readHosts = (stateDir: string) =>
  Effect.promise(() =>
    NodeFSP.readFile(NodePath.join(stateDir, "credentials.json"), "utf8").then(
      (text): Readonly<Record<string, unknown>> | "unreadable" =>
        Option.getOrUndefined(decodeHosts(text))?.hosts ?? "unreadable",
      (error: NodeJS.ErrnoException): Readonly<Record<string, unknown>> | "unreadable" =>
        error.code === "ENOENT" ? {} : "unreadable",
    ),
  );

/** Where this computer has a login in the CLI's state dir: the origins it was saved under. */
const savedOrigins = (stateDir: string) =>
  Effect.map(readHosts(stateDir), (hosts) => (hosts === "unreadable" ? hosts : Object.keys(hosts)));

/** This computer's login for `apiUrl` in the CLI's state dir, if there is one. */
export const readMachineLogin = (stateDir: string, apiUrl: string) =>
  readHosts(stateDir).pipe(
    Effect.map((hosts): MachineLogin | undefined => {
      const login = hosts === "unreadable" ? undefined : decodeHostLogin(hosts[apiUrl]);
      return login === undefined || Option.isNone(login)
        ? undefined
        : { token: login.value.token, machine: login.value.machine };
    }),
  );

const encodeLoginFile = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** Saves this computer's login for `apiUrl` as the CLI would: owner-only, replaced whole. */
export const saveMachineLogin = Effect.fn("PatchyBuilding.saveMachineLogin")(function* (
  stateDir: string,
  apiUrl: string,
  login: { readonly token: string; readonly machine: typeof Machine.Type },
) {
  const failed = () =>
    new BuildingFailed({ reason: "login", detail: "This computer's login couldn't be saved." });
  const entry = {
    token: login.token,
    updatedAt: DateTime.formatIso(yield* DateTime.now),
    source: "login",
    machine: login.machine,
  };
  const content = yield* encodeLoginFile({ hosts: { [apiUrl]: entry } }).pipe(
    Effect.mapError(failed),
  );
  yield* Effect.tryPromise({
    try: async () => {
      await NodeFSP.mkdir(stateDir, { recursive: true, mode: 0o700 });
      const file = NodePath.join(stateDir, "credentials.json");
      const staging = `${file}.${process.pid}.tmp`;
      await NodeFSP.writeFile(staging, `${content}\n`, { mode: 0o600 });
      await NodeFSP.rename(staging, file);
    },
    catch: failed,
  });
});

/** One entry of a ustar archive: a file with its bytes and mode, or a folder. */
export interface TarEntry {
  readonly path: string;
  readonly mode: number;
  readonly data: Uint8Array | undefined;
}

const text = (block: Uint8Array, start: number, length: number) => {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return new TextDecoder().decode(end === -1 ? field : field.subarray(0, end));
};
const octal = (block: Uint8Array, start: number, length: number) =>
  Number.parseInt(text(block, start, length).trim() || "0", 8);

/**
 * The entries of a gzipped ustar archive (what `npm pack` writes), under `package/` with that prefix
 * removed. Plain files and folders only, with pax and GNU long names; a link, an absolute path, a
 * drive or a `..` anywhere, split at either slash, refuses the whole archive.
 */
export function untarGz(gzipped: Uint8Array): ReadonlyArray<TarEntry> {
  const archive = NodeZlib.gunzipSync(gzipped);
  const entries: Array<TarEntry> = [];
  let offset = 0;
  let longName: string | undefined;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] ?? 0);
    const body = archive.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "x" || type === "g") {
      const path = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(new TextDecoder().decode(body))?.[1];
      if (type === "x" && path !== undefined) longName = path;
      continue;
    }
    if (type === "L") {
      longName = text(body, 0, body.length);
      continue;
    }
    const prefix = text(header, 345, 155);
    const name =
      longName ?? (prefix === "" ? text(header, 0, 100) : `${prefix}/${text(header, 0, 100)}`);
    longName = undefined;
    if (type !== "0" && type !== "\0" && type !== "5") {
      throw new Error(`The archive holds something other than files and folders: ${name}`);
    }
    const segments = name.split(/[\\/]/).filter((segment) => segment !== "" && segment !== ".");
    if (
      /^[\\/]/.test(name) ||
      segments.some((segment) => segment === ".." || segment.includes(":")) ||
      segments[0] !== "package"
    ) {
      throw new Error(`The archive holds a path outside its package: ${name}`);
    }
    const path = segments.slice(1).join("/");
    if (path === "") continue;
    entries.push({ path, mode: octal(header, 100, 8), data: type === "5" ? undefined : body });
  }
  return entries;
}

/** Writes `entries` under `folder`, which must not exist yet; each lands inside it or none do. */
const writeEntries = async (folder: string, entries: ReadonlyArray<TarEntry>) => {
  await NodeFSP.mkdir(folder, { recursive: true });
  for (const entry of entries) {
    const target = NodePath.resolve(folder, ...entry.path.split("/"));
    const inside = NodePath.relative(folder, target);
    if (inside === "" || NodePath.isAbsolute(inside) || inside.split(NodePath.sep)[0] === "..") {
      throw new Error(`The archive holds a path outside its package: ${entry.path}`);
    }
    if (entry.data === undefined) {
      await NodeFSP.mkdir(target, { recursive: true });
      continue;
    }
    await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
    await NodeFSP.writeFile(target, entry.data, { mode: entry.mode & 0o111 ? 0o755 : 0o644 });
  }
};

const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
const cmdWord = (value: string) => `"${value.replaceAll("%", "%%")}"`;

export const LAUNCHER_MARKER = "Written by Patchy Desktop";

/** The server's own subcommand behind `patchy-update` (binMain.ts). */
export const UPDATE_COMMAND = "__patchy-update-cli";

/**
 * The launchers in `dirs.bin`: `patchy` runs the release on the app's runtime, pinned to `instance`,
 * with the app's state dir and no ambient token; `patchy-update` stages Patchy's release as the app
 * does. On Electron, `patchy-node` runs it as Node and its preload points `process.execPath` at
 * itself, so what the CLI starts again (its dev loop keeps only PATH and HOME) runs as Node too.
 */
export function renderLaunchers(input: {
  readonly dirs: BuildingDirs;
  readonly release: string;
  readonly instance: string;
  readonly runtime: Runtime;
}): Readonly<Record<string, string>> {
  const { dirs, runtime } = input;
  const entry = NodePath.join(input.release, "dist", "bin.js");
  const update = [
    ...(runtime.entry === undefined ? [] : [runtime.entry]),
    UPDATE_COMMAND,
    dirs.home,
    input.instance,
  ];
  if (runtime.windows) {
    const electron = runtime.electron ? ['set "ELECTRON_RUN_AS_NODE=1"'] : [];
    return {
      "patchy.cmd": [
        "@echo off",
        `rem ${LAUNCHER_MARKER}: its own patchy CLI, on its own runtime, against its Patchy.`,
        "setlocal EnableExtensions DisableDelayedExpansion",
        'set "PATCHY_API_TOKEN="',
        `set "PATCHY_STATE_DIR=${dirs.state.replaceAll("%", "%%")}"`,
        ...electron,
        `${cmdWord(runtime.execPath)} ${cmdWord(entry)} --api-url ${cmdWord(input.instance)} %*`,
        "",
      ].join("\r\n"),
      "patchy-update.cmd": [
        "@echo off",
        `rem ${LAUNCHER_MARKER}: brings its patchy CLI up to its Patchy's release.`,
        "setlocal EnableExtensions DisableDelayedExpansion",
        ...electron,
        [runtime.execPath, ...update].map(cmdWord).join(" "),
        "",
      ].join("\r\n"),
    };
  }
  const node = NodePath.join(dirs.bin, "patchy-node");
  const preload = NodePath.join(dirs.bin, "patchy-node.cjs");
  return {
    "patchy-node": [
      "#!/bin/sh",
      `# ${LAUNCHER_MARKER}: its own runtime as Node, for its patchy CLI and what that starts.`,
      runtime.electron
        ? `ELECTRON_RUN_AS_NODE=1 exec ${shellWord(runtime.execPath)} --require ${shellWord(preload)} "$@"`
        : `exec ${shellWord(runtime.execPath)} "$@"`,
      "",
    ].join("\n"),
    ...(runtime.electron
      ? {
          "patchy-node.cjs": `// ${LAUNCHER_MARKER}: what the CLI starts again runs through patchy-node too.\nprocess.execPath = ${JSON.stringify(node)};\n`,
        }
      : {}),
    patchy: [
      "#!/bin/sh",
      `# ${LAUNCHER_MARKER}: its own patchy CLI, on its own runtime, against its Patchy.`,
      "unset PATCHY_API_TOKEN",
      `export PATCHY_STATE_DIR=${shellWord(dirs.state)}`,
      `exec ${shellWord(node)} ${shellWord(entry)} --api-url ${shellWord(input.instance)} "$@"`,
      "",
    ].join("\n"),
    "patchy-update": [
      "#!/bin/sh",
      `# ${LAUNCHER_MARKER}: brings its patchy CLI up to its Patchy's release.`,
      `${runtime.electron ? "ELECTRON_RUN_AS_NODE=1 " : ""}exec ${[runtime.execPath, ...update].map(shellWord).join(" ")}`,
      "",
    ].join("\n"),
  };
}

/**
 * What sessions fall back on, last on their PATH so the person's own always come first: `node` as
 * the app's runtime (`patchy-node`), and the build's own `pnpm`. None on Windows yet.
 */
export function renderFallbacks(input: {
  readonly dirs: BuildingDirs;
  readonly runtime: Runtime;
}): Readonly<Record<string, string>> {
  const { dirs, runtime } = input;
  if (runtime.windows) return {};
  const script = (target: string) =>
    ["#!/bin/sh", `# ${LAUNCHER_MARKER}: used only when there is no other.`, target, ""].join("\n");
  return {
    node: script(`exec ${shellWord(NodePath.join(dirs.bin, "patchy-node"))} "$@"`),
    ...(runtime.pnpm === undefined ? {} : { pnpm: script(`exec ${shellWord(runtime.pnpm)} "$@"`) }),
  };
}

/** Writes each launcher beside its name and renames it into place. */
const writeLaunchers = async (bin: string, launchers: Readonly<Record<string, string>>) => {
  await NodeFSP.mkdir(bin, { recursive: true });
  for (const [name, content] of Object.entries(launchers)) {
    const target = NodePath.join(bin, name);
    const staging = `${target}.${process.pid}.tmp`;
    await NodeFSP.writeFile(staging, content, { mode: 0o755 });
    await NodeFSP.rename(staging, target);
  }
};

/** What `patchy --version` prints when run as `node <entry>` through the launchers' runtime. */
const probe = (dirs: BuildingDirs, runtime: Runtime, folder: string) =>
  new Promise<string>((resolve) => {
    const entry = NodePath.join(folder, "dist", "bin.js");
    const [command, args, env] = runtime.windows
      ? [runtime.execPath, [entry, "--version"], { ...process.env, ELECTRON_RUN_AS_NODE: "1" }]
      : [NodePath.join(dirs.bin, "patchy-node"), [entry, "--version"], process.env];
    NodeChildProcess.execFile(command, args, { env, timeout: 30_000 }, (error, stdout) =>
      resolve(error === null ? stdout.trim() : ""),
    );
  });

const Release = Schema.Struct({
  release: Schema.String,
  package: Schema.Struct({ tarball: Schema.String, integrity: Schema.String }),
});
const decodeRelease = Schema.decodeUnknownOption(Release);

/** A staged release's folder: its version and the start of its SHA-512, so a rebuild gets its own. */
const folderFor = (release: typeof Release.Type) => {
  const digest = Buffer.from(release.package.integrity.replace(/^sha512-/, ""), "base64");
  return `${release.release.replace(/[^\w.-]/g, "_")}-${digest.toString("hex").slice(0, 16)}`;
};

/** How long a stage waits before looking again at a lock another stage holds. */
const LOCK_RETRY = Duration.millis(250);

/** Whether process `pid` still runs: a lock it holds is still held. */
const stillRuns = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * `work` holding `<root>/stage.lock`, which the app and `patchy-update` (another process) share, so
 * only one stages, switches and prunes at a time. A lock whose process is gone is taken over.
 */
const withStageLock = <A, E, R>(dirs: BuildingDirs, work: Effect.Effect<A, E, R>) => {
  const lock = NodePath.join(dirs.root, "stage.lock");
  const attempt = Effect.promise(async () => {
    await NodeFSP.mkdir(dirs.root, { recursive: true });
    try {
      await NodeFSP.writeFile(lock, String(process.pid), { flag: "wx" });
      return true;
    } catch {
      const holder = Number(await NodeFSP.readFile(lock, "utf8").catch(() => ""));
      if (!stillRuns(holder)) await NodeFSP.rm(lock, { force: true });
      return false;
    }
  });
  const take: Effect.Effect<void> = Effect.flatMap(attempt, (taken) =>
    taken
      ? Effect.void
      : Effect.logInfo("Patchy's CLI is being staged elsewhere; waiting.").pipe(
          Effect.andThen(Effect.sleep(LOCK_RETRY)),
          Effect.andThen(Effect.suspend(() => take)),
        ),
  );
  const release = Effect.promise(() => NodeFSP.rm(lock, { force: true }));
  return Effect.acquireUseRelease(
    take,
    () => work,
    () => release,
  );
};

/**
 * The instance's current CLI release staged and the launchers switched to it: fetched, checked
 * against its SHA-512, unpacked into a versioned folder, probed, then made current. A release already
 * staged is only switched to. Older folders but the one before are removed. Its folder. One at a
 * time (`withStageLock`): a second waits, then finds the release staged.
 */
export const stageRelease = (input: {
  readonly http: HttpClient.HttpClient;
  readonly instance: string;
  readonly dirs: BuildingDirs;
  readonly runtime: Runtime;
}) => withStageLock(input.dirs, stageUnlocked(input));

const stageUnlocked = Effect.fn("PatchyBuilding.stageRelease")(function* (input: {
  readonly http: HttpClient.HttpClient;
  readonly instance: string;
  readonly dirs: BuildingDirs;
  readonly runtime: Runtime;
}) {
  const { http, instance, dirs, runtime } = input;
  const answer = yield* requestJson(http, HttpClientRequest.get(`${instance}/api/release`));
  const release = Option.getOrUndefined(
    answer.status === 200 ? decodeRelease(answer.body) : Option.none(),
  );
  if (release === undefined) return yield* cliFailed("Patchy's release couldn't be read.");
  const folder = NodePath.join(dirs.releases, folderFor(release));
  const launchers = renderLaunchers({ dirs, release: folder, instance, runtime });
  const staged = yield* Effect.promise(() =>
    NodeFSP.stat(folder).then(
      () => true,
      () => false,
    ),
  );
  if (!staged) {
    const url = new URL(release.package.tarball, `${instance}/`).href;
    const bytes = yield* http.execute(HttpClientRequest.get(url)).pipe(
      withoutRedirects,
      Effect.flatMap(
        (response): Effect.Effect<ArrayBuffer, BuildingFailed | HttpClientError.HttpClientError> =>
          response.status === 200
            ? response.arrayBuffer
            : Effect.fail(cliFailed(`The CLI couldn't be fetched (${response.status}).`)),
      ),
      Effect.timeoutOrElse({
        duration: DOWNLOAD_DEADLINE,
        orElse: () => Effect.fail(offline("The CLI's download didn't finish in time.")),
      }),
      Effect.mapError((cause) =>
        cause._tag === "BuildingFailed" ? cause : offline("The CLI couldn't be downloaded."),
      ),
    );
    if (bytes.byteLength > MAX_TARBALL_BYTES)
      return yield* cliFailed("The CLI's download is too large.");
    const integrity = `sha512-${NodeCrypto.createHash("sha512").update(new Uint8Array(bytes)).digest("base64")}`;
    if (integrity !== release.package.integrity) {
      return yield* cliFailed("The CLI's download didn't match its checksum.");
    }
    // Unpacked beside its folder, probed there, then renamed into place: a half-written or broken
    // release is never what the launchers run.
    const staging = `${folder}.${process.pid}.tmp`;
    const written = yield* Effect.tryPromise({
      try: async () => {
        const entries = untarGz(new Uint8Array(bytes));
        await NodeFSP.rm(staging, { recursive: true, force: true });
        await writeEntries(staging, entries);
        // The runtime's own launchers first, for the probe; `patchy` still runs the release before.
        await writeLaunchers(
          dirs.bin,
          Object.fromEntries(
            Object.entries(launchers).filter(([name]) => name.startsWith("patchy-node")),
          ),
        );
        return await probe(dirs, runtime, staging);
      },
      catch: () => cliFailed("The CLI's download couldn't be unpacked."),
    });
    if (written !== release.release) {
      yield* Effect.promise(() => NodeFSP.rm(staging, { recursive: true, force: true }));
      return yield* cliFailed("The CLI didn't run once unpacked.");
    }
    yield* Effect.tryPromise({
      try: () => NodeFSP.rename(staging, folder),
      catch: () => cliFailed("The CLI couldn't be put in place."),
    });
  }
  const currentJson = yield* encodeLoginFile({ folder }).pipe(
    Effect.mapError(() => cliFailed("The CLI's launcher couldn't be written.")),
  );
  yield* Effect.tryPromise({
    try: async () => {
      await writeLaunchers(dirs.bin, launchers);
      await writeLaunchers(dirs.fallback, renderFallbacks({ dirs, runtime }));
      const current = NodePath.join(dirs.root, "current.json");
      await NodeFSP.writeFile(`${current}.tmp`, `${currentJson}\n`);
      await NodeFSP.rename(`${current}.tmp`, current);
    },
    catch: () => cliFailed("The CLI's launcher couldn't be written."),
  });
  yield* Effect.promise(async () => {
    const names = await NodeFSP.readdir(dirs.releases).catch(() => []);
    const others = names.filter(
      (name) => name !== NodePath.basename(folder) && !name.endsWith(".tmp"),
    );
    const byAge = [];
    for (const name of others) {
      const file = await NodeFSP.stat(NodePath.join(dirs.releases, name)).catch(() => undefined);
      byAge.push({ name, at: file?.mtimeMs ?? 0 });
    }
    // The one before stays, for a command that started on it; the rest go.
    for (const { name } of byAge.toSorted((a, b) => b.at - a.at).slice(1)) {
      await NodeFSP.rm(NodePath.join(dirs.releases, name), { recursive: true, force: true });
    }
  });
  return folder;
});

/**
 * `patchy-update`, run from a session when the CLI says its release doesn't match Patchy's: stages
 * the release as the app does, instead of the instance's installer, which would write a global CLI
 * and skills. A failure keeps the CLI it had. Its own process: `__patchy-update-cli <home> <instance>`.
 */
export async function runPatchyUpdateCli(args: ReadonlyArray<string>): Promise<void> {
  const [home, instance] = args;
  if (home === undefined || instance === undefined) {
    process.stderr.write(`${UPDATE_COMMAND} requires the app's home and its Patchy.\n`);
    process.exitCode = 2;
    return;
  }
  const update = Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const runtime = yield* appRuntime;
    yield* stageRelease({ http, instance, dirs: buildingDirs(home), runtime });
    return "This app's patchy CLI now matches Patchy's release. Run your command again.";
  }).pipe(Effect.provide(FetchHttpClient.layer), Effect.result);
  const result = await Effect.runPromise(update);
  if (Result.isSuccess(result)) {
    process.stdout.write(`${result.success}\n`);
    return;
  }
  process.stderr.write(`${result.failure.detail} The patchy CLI it had still works.\n`);
  process.exitCode = 1;
}

const decodeCurrent = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ folder: Schema.String })),
);

/** The release the launchers run, when one is staged and still there. */
const stagedFolder = (dirs: BuildingDirs) =>
  Effect.promise(async () => {
    const text = await NodeFSP.readFile(NodePath.join(dirs.root, "current.json"), "utf8").catch(
      () => "",
    );
    const folder = Option.getOrUndefined(decodeCurrent(text))?.folder;
    if (folder === undefined) return undefined;
    const there = await Promise.all([
      NodeFSP.stat(NodePath.join(dirs.bin, "patchy")),
      NodeFSP.stat(folder),
    ]).then(
      () => true,
      () => false,
    );
    return there ? folder : undefined;
  });

const Started = Schema.Struct({
  deviceCode: Schema.String,
  userCode: Schema.String,
  verificationUrl: Schema.String,
  interval: Schema.Number,
  expiresAt: Schema.String,
});
const decodeStarted = Schema.decodeUnknownOption(Started);
const Waiting = Schema.Struct({ status: Schema.Literals(["pending", "slow_down"]) });
const Complete = Schema.Struct({
  status: Schema.Literal("complete"),
  token: Schema.NonEmptyString,
  machine: Machine,
});
const decodePoll = Schema.decodeUnknownOption(Schema.Union([Waiting, Complete]));
const Gone = Schema.Struct({ code: Schema.Literals(["expired", "denied", "unknown"]) });
const decodeGone = Schema.decodeUnknownOption(Gone);
const Identity = Schema.Struct({
  user: Schema.Struct({ name: Schema.String, email: Schema.String }),
});
const decodeIdentity = Schema.decodeUnknownOption(Identity);

export type DeviceStarted = typeof Started.Type;
export type DevicePoll =
  | { readonly kind: "waiting"; readonly slowDown: boolean }
  | { readonly kind: "complete"; readonly token: string; readonly machine: typeof Machine.Type }
  | { readonly kind: "gone"; readonly code: "expired" | "denied" | "unknown" };

/** Starts this computer's device login, naming it after the computer as `patchy login` does. */
export const startDeviceLogin = (
  http: HttpClient.HttpClient,
  instance: string,
  previousMachineTokenId: string | undefined,
): Effect.Effect<DeviceStarted, BuildingFailed> =>
  Effect.flatMap(HostProcess.Hostname, (hostname) =>
    requestJson(
      http,
      HttpClientRequest.post(`${instance}/api/login/device`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          machineNameHint: hostname,
          ...(previousMachineTokenId === undefined ? {} : { previousMachineTokenId }),
        }),
      ),
    ),
  ).pipe(
    Effect.flatMap(({ status, body }) => {
      const started = status === 201 ? Option.getOrUndefined(decodeStarted(body)) : undefined;
      return started === undefined
        ? Effect.fail(
            new BuildingFailed({
              reason: "login",
              detail: "Patchy didn't start adding this computer.",
            }),
          )
        : Effect.succeed(started);
    }),
  );

/** One poll of a device login. */
export const pollDeviceLogin = (
  http: HttpClient.HttpClient,
  instance: string,
  deviceCode: string,
): Effect.Effect<DevicePoll | undefined, BuildingFailed> =>
  requestJson(
    http,
    HttpClientRequest.post(`${instance}/api/login/device/token`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ deviceCode }),
    ),
  ).pipe(
    Effect.map(({ status, body }): DevicePoll | undefined => {
      if (status === 410) {
        return { kind: "gone", code: Option.getOrUndefined(decodeGone(body))?.code ?? "unknown" };
      }
      const answer = status === 200 ? Option.getOrUndefined(decodePoll(body)) : undefined;
      if (answer === undefined) return undefined;
      return answer.status === "complete"
        ? { kind: "complete", token: answer.token, machine: answer.machine }
        : { kind: "waiting", slowDown: answer.status === "slow_down" };
    }),
  );

/** Who this computer's login acts as: its person, `expired` once Patchy refuses it. */
export const whoBuilds = (
  http: HttpClient.HttpClient,
  instance: string,
  token: string,
): Effect.Effect<"expired" | { readonly name: string; readonly email: string }, BuildingFailed> =>
  requestJson(http, bearer(HttpClientRequest.get(`${instance}/api/me`), token)).pipe(
    Effect.flatMap(
      ({
        status,
        body,
      }): Effect.Effect<
        "expired" | { readonly name: string; readonly email: string },
        BuildingFailed
      > => {
        if (status === 401) return Effect.succeed("expired");
        const identity = status === 200 ? Option.getOrUndefined(decodeIdentity(body)) : undefined;
        return identity === undefined
          ? Effect.fail(offline("Patchy didn't say who this computer builds as."))
          : Effect.succeed(identity.user);
      },
    ),
  );

/** Ends this computer's login on Patchy: true once Patchy says it is ended (or already was). */
export const endComputerLogin = (http: HttpClient.HttpClient, instance: string, token: string) =>
  requestJson(http, bearer(HttpClientRequest.post(`${instance}/api/logout`), token)).pipe(
    Effect.map(({ status }) => status === 200 || status === 401),
    Effect.orElseSucceed(() => false),
  );

type Login =
  | { readonly kind: "none" }
  | { readonly kind: "starting" }
  | { readonly kind: "waiting"; readonly userCode: string; readonly verificationUrl: string }
  | {
      readonly kind: "ready";
      readonly account: { readonly name: string; readonly email: string } | null;
    }
  | { readonly kind: "expired" }
  | { readonly kind: "stopped"; readonly why: "denied" | "expired" | "lost" }
  | { readonly kind: "offline" };
type Cli = "missing" | "staging" | "ready" | "failed" | "offline";

/** The one line's state, from this computer's login and the app's CLI. */
export function buildingStatus(login: Login, cli: Cli): PatchyBuilding {
  const approval =
    login.kind === "waiting"
      ? { userCode: login.userCode, verificationUrl: login.verificationUrl }
      : null;
  const account = login.kind === "ready" ? login.account : null;
  const of = (
    state: PatchyBuilding["state"],
    stopped: PatchyBuilding["stopped"] = null,
  ): PatchyBuilding => ({
    state,
    approval,
    account,
    stopped,
  });
  if (login.kind === "waiting" || login.kind === "starting") return of("settingUp");
  if (login.kind === "offline" || cli === "offline") return of("offline");
  if (cli === "failed") return of("failed", "cli");
  if (login.kind === "expired") return of("expired");
  if (login.kind === "stopped") return of("notSetUp", login.why);
  if (login.kind === "none") return of("notSetUp");
  return cli === "ready" ? of("ready") : of("settingUp");
}

/** The CLI's login in its state dir, and its pending one; nothing else there is the login. */
const LOGIN_FILES = ["credentials.json", "device-login.json"];

/** How long a release check after one answers again from what is staged. */
const FRESH_FOR = Duration.minutes(10);

/**
 * Building for one signed-in person: this computer's login and the app's CLI, each set up by the
 * app. `cli` is what sessions get while both are ready. Nothing here runs on a timer: it checks at
 * launch, when sign-in finishes, when the person asks, when New patch opens and when a session
 * sets up to build.
 */
export const makeBuilding = Effect.fn("PatchyBuilding.make")(function* (input: {
  readonly http: HttpClient.HttpClient;
  /** The instance building acts on now; undefined while not signed in. */
  readonly instance: () => string | undefined;
  readonly dirs: BuildingDirs;
  readonly runtime: Runtime;
  /** Heard on every change; readiness moving changes what sessions get. */
  readonly changed: () => void;
}) {
  const { http, dirs, runtime } = input;
  const scope = yield* Effect.scope;
  let login: Login = { kind: "none" };
  let cli: Cli = "missing";
  let checkedAt = Number.NEGATIVE_INFINITY;
  let folder: string | undefined;
  let running: Fiber.Fiber<unknown, unknown> | undefined;
  let installing = false;
  const set = (next: { login?: Login; cli?: Cli }) =>
    Effect.sync(() => {
      if (next.login !== undefined) login = next.login;
      if (next.cli !== undefined) cli = next.cli;
      input.changed();
    });

  const stage = Effect.fn("PatchyBuilding.stage")(function* (instance: string) {
    yield* set({ cli: cli === "ready" ? "ready" : "staging" });
    const outcome = yield* stageRelease({ http, instance, dirs, runtime }).pipe(Effect.result);
    checkedAt = yield* Clock.currentTimeMillis;
    if (outcome._tag === "Success") {
      folder = outcome.success;
      return yield* set({ cli: "ready" });
    }
    // A launcher already in place keeps working when only the check for a newer one failed.
    if (cli === "ready") return;
    yield* set({ cli: outcome.failure.reason === "offline" ? "offline" : "failed" });
  });

  const identify = Effect.fn("PatchyBuilding.identify")(function* (
    instance: string,
    token: string,
  ) {
    const who = yield* whoBuilds(http, instance, token).pipe(Effect.option);
    yield* set({
      login: Option.match(who, {
        onNone: (): Login => ({ kind: "offline" }),
        onSome: (answer): Login =>
          answer === "expired" ? { kind: "expired" } : { kind: "ready", account: answer },
      }),
    });
  });

  /** Adds this computer, polling at Patchy's pace until the person answers or it runs out. */
  const addComputer = Effect.fn("PatchyBuilding.addComputer")(
    function* (instance: string, previous: string | undefined) {
      const started = yield* startDeviceLogin(http, instance, previous);
      yield* set({
        login: {
          kind: "waiting",
          userCode: started.userCode,
          verificationUrl: started.verificationUrl,
        },
      });
      let interval = Math.max(1, started.interval);
      for (;;) {
        yield* Effect.sleep(Duration.seconds(interval));
        const answer = yield* pollDeviceLogin(http, instance, started.deviceCode).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (answer === undefined) {
          // Unreachable for now: keep asking until the login itself runs out.
          if ((yield* Clock.currentTimeMillis) > Date.parse(started.expiresAt)) {
            return yield* set({ login: { kind: "stopped", why: "expired" } });
          }
          continue;
        }
        if (answer.kind === "waiting") {
          if (answer.slowDown) interval += 5;
          continue;
        }
        if (answer.kind === "gone") {
          // `unknown` after a completing poll whose answer was lost: Patchy may list this computer
          // with no login here; the next setup adds it again.
          return yield* set({
            login: { kind: "stopped", why: answer.code === "unknown" ? "lost" : answer.code },
          });
        }
        yield* saveMachineLogin(dirs.state, instance, {
          token: answer.token,
          machine: answer.machine,
        });
        return yield* identify(instance, answer.token);
      }
    },
    Effect.catch((failure) =>
      set({
        login:
          failure.reason === "offline" ? { kind: "offline" } : { kind: "stopped", why: "lost" },
      }),
    ),
  );

  /**
   * Stages the CLI in a fiber of its own unless a stage is already under way. Closing the setup view
   * stops only the wait for approval: an install it interrupted would leave building setting up.
   */
  const install = Effect.fn("PatchyBuilding.install")(function* (instance: string) {
    if (installing) return;
    installing = true;
    const done = Effect.sync(() => {
      installing = false;
    });
    yield* Effect.forkIn(Effect.ensuring(stage(instance), done), scope);
  });

  /** Runs `work` as the one setup in flight, ending any before it. */
  const runOnly = Effect.fn("PatchyBuilding.runOnly")(function* (work: Effect.Effect<void>) {
    if (running !== undefined) yield* Fiber.interrupt(running);
    running = yield* Effect.forkIn(work, scope);
  });

  /** Sets building up as far as it can: the CLI, and this computer's login unless it still works. */
  const setUp = Effect.gen(function* () {
    const instance = input.instance();
    if (instance === undefined) return;
    const existing = yield* readMachineLogin(dirs.state, instance);
    // Said at once, before the sign-in that started it lets go of its view.
    yield* set({
      login: existing === undefined ? { kind: "starting" } : login,
      cli: cli === "ready" ? "ready" : "staging",
    });
    yield* install(instance);
    yield* runOnly(
      Effect.gen(function* () {
        if (existing !== undefined) {
          yield* identify(instance, existing.token);
          if (login.kind !== "expired") return;
        }
        yield* addComputer(instance, existing?.machine?.id);
      }),
    );
  });

  /** At launch, signed in: what is there, checked once, adding nothing the person didn't start. */
  const start = Effect.gen(function* () {
    const instance = input.instance();
    if (instance === undefined) return;
    // A release already staged keeps working while the check for a newer one runs, or fails.
    folder = yield* stagedFolder(dirs);
    if (folder !== undefined) {
      cli = "ready";
      // An AppImage's runtime moves every launch: the launchers follow it at once, offline too.
      const release = folder;
      yield* withStageLock(
        dirs,
        Effect.tryPromise({
          try: async () => {
            await writeLaunchers(dirs.bin, renderLaunchers({ dirs, release, instance, runtime }));
            await writeLaunchers(dirs.fallback, renderFallbacks({ dirs, runtime }));
          },
          catch: () => cliFailed("The CLI's launcher couldn't be written."),
        }).pipe(Effect.ignore),
      );
    }
    const existing = yield* readMachineLogin(dirs.state, instance);
    if (existing === undefined) return yield* set({ login: { kind: "none" } });
    yield* install(instance);
    yield* runOnly(identify(instance, existing.token));
  });

  /**
   * New patch opening: whether this computer's login still works. Patchy refusing it is the expired
   * state (Reconnect); a login that's gone is not set up. Only a login that was working is asked.
   */
  const recheck = Effect.gen(function* () {
    const instance = input.instance();
    if (instance === undefined || (login.kind !== "ready" && login.kind !== "offline")) return;
    const existing = yield* readMachineLogin(dirs.state, instance);
    if (existing === undefined) return yield* set({ login: { kind: "none" } });
    yield* identify(instance, existing.token);
  });

  /** Stops waiting for approval; an install under way goes on, and this computer stays as it was. */
  const cancel = Effect.gen(function* () {
    if (running !== undefined) yield* Fiber.interrupt(running);
    running = undefined;
    if (login.kind === "waiting" || login.kind === "starting")
      yield* set({ login: { kind: "none" } });
  });

  /** A session about to build: checks for a newer release at most every few minutes. */
  const freshen = Effect.gen(function* () {
    const instance = input.instance();
    if (instance === undefined || cli !== "ready") return;
    const now = yield* Clock.currentTimeMillis;
    if (now - checkedAt < Duration.toMillis(FRESH_FOR)) return;
    checkedAt = now;
    yield* install(instance);
  });

  /**
   * Sign-out: this computer's login ended on Patchy at the origin it was saved under, whatever the
   * connection's state, then removed here. The rest of the CLI's state stays: which page is which
   * patch, and publishes to recover. `unconfirmed` when Patchy didn't say it ended; `kept` when
   * the disk wouldn't let go of it.
   */
  const end = Effect.gen(function* () {
    if (running !== undefined) yield* Fiber.interrupt(running);
    running = undefined;
    // A login file that can't be read can't be ended on Patchy: not confirmed, and removed.
    const origins = yield* savedOrigins(dirs.state);
    let confirmed = origins !== "unreadable";
    for (const origin of origins === "unreadable" ? [] : origins) {
      const saved = yield* readMachineLogin(dirs.state, origin);
      if (saved !== undefined && !(yield* endComputerLogin(http, origin, saved.token))) {
        confirmed = false;
      }
    }
    let removed = true;
    for (const name of LOGIN_FILES) {
      const gone = yield* Effect.promise(() =>
        NodeFSP.rm(NodePath.join(dirs.state, name), { force: true }).then(
          () => true,
          () => false,
        ),
      );
      if (!gone) removed = false;
    }
    yield* set({ login: { kind: "none" } });
    return !removed ? "kept" : confirmed ? "ended" : "unconfirmed";
  });

  return {
    status: (): PatchyBuilding => buildingStatus(login, cli),
    /** What sessions get while building is ready: the launchers, the CLI's state and its skill. */
    cli: () =>
      login.kind === "ready" && cli === "ready" && folder !== undefined
        ? {
            binDir: dirs.bin,
            stateDir: dirs.state,
            skill: NodePath.join(folder, "global-skill", "SKILL.md"),
            fallbackDir: dirs.fallback,
          }
        : undefined,
    setUp,
    start,
    cancel,
    recheck,
    freshen,
    end,
  };
});

export type Building = Effect.Success<ReturnType<typeof makeBuilding>>;
