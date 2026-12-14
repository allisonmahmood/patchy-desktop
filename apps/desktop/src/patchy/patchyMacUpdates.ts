// oxlint-disable effecttsgo/node-builtin-import -- The installer must outlive Electron and wait for its parent to exit.
import * as NodeChildProcess from "node:child_process";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import {
  downloadMacRelease,
  latestMacRelease,
  MacReleaseAccessError,
  type MacRelease,
} from "./patchyMacFeed.ts";

interface PreparedInstaller {
  readonly cancel: () => void;
  readonly commit: () => Promise<void>;
}

// Keep the app and backends running until the signed bundle has been staged on the
// destination volume. EOF (including a parent crash) without INSTALL cancels the swap.
export function stageMacInstaller(
  helper: string,
  dmg: string,
  release: MacRelease,
  signal: AbortSignal,
): Promise<PreparedInstaller> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
  return new Promise((resolve, reject) => {
    deadline.throwIfAborted();
    const child = NodeChildProcess.spawn(
      helper,
      [dmg, release.digest, release.version, release.arch],
      {
        detached: true,
        stdio: ["pipe", "pipe", "ignore"],
        env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
        cwd: "/",
      },
    );
    let ready = "";
    const cancel = () => {
      deadline.removeEventListener("abort", fail);
      child.stdin.destroy();
      child.stdout.destroy();
      child.unref();
    };
    function fail() {
      cancel();
      reject(new Error("Patchy could not prepare the update."));
    }
    deadline.addEventListener("abort", fail, { once: true });
    child.once("error", fail);
    child.once("exit", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      ready += chunk;
      if (!"READY\n".startsWith(ready)) return fail();
      if (ready !== "READY\n") return;
      deadline.removeEventListener("abort", fail);
      child.stdout.destroy();
      resolve({
        cancel,
        commit: () =>
          new Promise<void>((sent, failed) => {
            if (!child.stdin.writable || child.exitCode !== null || child.signalCode !== null) {
              failed(new Error("The installer exited before restart."));
              return;
            }
            child.stdin.once("error", failed);
            child.stdin.end("INSTALL\n", (error?: Error | null) => {
              if (error) failed(error);
              else sent();
            });
          }),
      });
    });
  });
}

const live = {
  latest: latestMacRelease,
  download: downloadMacRelease,
  prepare: stageMacInstaller,
  quit: ElectronApp.make.quit,
};
export const MacUpdateRuntime = Context.Reference<typeof live>(
  "@patchy-desktop/desktop/patchy/MacUpdateRuntime",
  { defaultValue: () => live },
);

const isAccessError = Schema.is(MacReleaseAccessError);
export const macUpdateMessage = (cause: unknown, fallback: string) =>
  isAccessError(cause) ? cause.message : fallback;

const installFailure = (cause: unknown) =>
  new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
    channel: "latest",
    isSilent: false,
    isForceRunAfter: true,
    cause,
  });

export const makeMacUpdates = Effect.gen(function* () {
  const runtime = yield* MacUpdateRuntime;
  const {
    platform,
    path,
    homeDirectory,
    resourcesPath,
    runtimeInfo,
    appVersion,
    isPackaged,
    isDevelopment,
  } = yield* DesktopEnvironment.DesktopEnvironment;
  const arch = runtimeInfo.hostArch;
  if (platform !== "darwin" || !isPackaged || isDevelopment || (arch !== "arm64" && arch !== "x64"))
    return;
  const installed = ["/", homeDirectory].some(
    (root) => resourcesPath === path.join(root, "Applications/Patchy.app/Contents/Resources"),
  );
  const helper = path.join(resourcesPath, "patchy-mac-installer");
  if (
    !installed ||
    !(yield* (yield* FileSystem.FileSystem).exists(helper).pipe(Effect.orElseSucceed(() => false)))
  )
    return;

  const cache = path.join(homeDirectory, "Library/Caches/com.patchyhq.patchydesktop/updates");
  const offer = yield* Ref.make<MacRelease | null>(null);
  const channel = "latest";
  return {
    check: Effect.gen(function* () {
      const release = yield* Effect.tryPromise({
        try: (signal) => runtime.latest(appVersion, arch, signal),
        catch: (cause) =>
          new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({ channel, cause }),
      });
      const previous = yield* Ref.getAndSet(offer, release);
      return { release, changed: previous?.digest !== release?.digest };
    }),
    download: Effect.fn("MacUpdates.download")(function* (
      version: string | null,
      progress: (percent: number) => void,
    ) {
      const release = yield* Ref.get(offer);
      if (!release || release.version !== version) {
        return yield* new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
          channel,
          cause: new Error("Check for updates again."),
        });
      }
      const downloadedFile = yield* Effect.tryPromise({
        try: (signal) => runtime.download(release, cache, progress, signal),
        catch: (cause) =>
          new ElectronUpdater.ElectronUpdaterDownloadUpdateError({ channel, cause }),
      });
      return { version: release.version, downloadedFile };
    }),
    prepare: Effect.fn("MacUpdates.prepare")(function* (
      version: string | null,
      dmg: string | undefined,
    ) {
      const release = yield* Ref.get(offer);
      if (!dmg || !release || version !== release.version) {
        return yield* installFailure(new Error("The download no longer matches the release."));
      }
      const installer = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: (signal) => runtime.prepare(helper, dmg, release, signal),
          catch: installFailure,
        }),
        (installer) => Effect.sync(installer.cancel),
        { interruptible: true },
      );
      return Effect.tryPromise({ try: installer.commit, catch: installFailure }).pipe(
        Effect.andThen(runtime.quit),
        Effect.uninterruptible,
      );
    }),
  };
});
