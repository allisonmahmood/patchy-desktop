// oxlint-disable effecttsgo/node-builtin-import -- Test the detached helper's real pipes in a disposable directory.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { DesktopUpdateStateSchema } from "@patchy-desktop/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { DesktopUpdates } from "../updates/DesktopUpdates.ts";
import { makeHarness, type UpdatesHarnessOptions } from "../updates/updatesTestHarness.ts";
import { MacReleaseAccessError, type MacRelease } from "./patchyMacFeed.ts";
import { stageMacInstaller } from "./patchyMacUpdates.ts";
import { unmanagedUpdatePolicy } from "../updates/DesktopUpdatePolicy.ts";

const encodeState = Schema.encodeEffect(DesktopUpdateStateSchema);
const release: MacRelease = {
  version: "1.2.4",
  digest: "a".repeat(64),
  size: 800,
  arch: "arm64",
  id: 2,
  private: true,
};

function macHarness(options: Omit<UpdatesHarnessOptions, "mac"> = {}) {
  const events: string[] = [];
  const feed = {
    latest: (): Promise<MacRelease | null> => Promise.resolve(release),
    canStage: true,
    canCommit: true,
  };
  const harness = makeHarness({
    ...options,
    env: { PATCHY_DESKTOP_DESKTOP_MOCK_UPDATES: "false", ...options.env },
    stopBackend: Effect.sync(() => {
      events.push("stop");
    }),
    mac: {
      latest: (version, arch) => {
        events.push(`check ${version} ${arch}`);
        return feed.latest();
      },
      download: (asset, _cacheDir, progress) => {
        events.push(`download ${asset.id}`);
        progress(50);
        progress(100);
        return Promise.resolve("/cache/pending.dmg");
      },
      prepare: (_helper, dmg, asset) => {
        events.push(`prepare ${asset.version} ${dmg}`);
        if (!feed.canStage) return Promise.reject(new Error("Cannot write here"));
        return Promise.resolve({
          cancel: () => {
            events.push("close");
          },
          commit: () => {
            events.push("commit");
            return feed.canCommit ? Promise.resolve() : Promise.reject(new Error("Child exited"));
          },
        });
      },
      quit: Effect.sync(() => {
        events.push("quit");
      }),
    },
  });
  return { ...harness, events, feed, layer: Layer.merge(TestClock.layer(), harness.layer) };
}

describe("Patchy Mac updates", () => {
  it("only sends INSTALL after readiness and a separate commit", async () => {
    using dir = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "patchy stage-"));
    const helper = NodePath.join(dir.path, "installer");
    const receipt = NodePath.join(dir.path, "receipt");
    NodeFS.writeFileSync(
      helper,
      `#!/bin/sh
[ "$2" = "${release.digest}" ] && [ "$3" = "${release.version}" ] && [ "$4" = "${release.arch}" ] || exit 1
printf 'READY\\n'
IFS= read -r command || command=cancelled
printf %s "$command" > "$1.tmp"
mv "$1.tmp" "$1"
`,
      { mode: 0o700 },
    );
    for (const commit of [false, true]) {
      const signal = AbortSignal.timeout(5000);
      const staged = await stageMacInstaller(helper, receipt, release, signal);
      assert.isFalse(NodeFS.existsSync(receipt));
      const changes = NodeFSP.watch(dir.path, { signal });
      const recorded = (async () => {
        for await (const event of changes) if (event.filename === "receipt") return;
      })();
      if (commit) await staged.commit();
      staged.cancel();
      await recorded;
      assert.equal(NodeFS.readFileSync(receipt, "utf8"), commit ? "INSTALL" : "cancelled");
      NodeFS.unlinkSync(receipt);
    }
  });

  it.effect(
    "fetches the native build on startup, waits for confirmation and stages before shutdown",
    () => {
      const harness = macHarness({
        savedChannel: "nightly",
        // The base downloads only on machines that stay on. Laptops get Patchy's updates too.
        alwaysOn: false,
        prepareInstall: Effect.die("Unexpected native ZIP staging"),
      });
      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates;
          yield* updates.configure;
          yield* TestClock.adjust("15 seconds");
          const state = yield* encodeState(yield* updates.getState);
          assert.isTrue(state.githubMacUpdate);
          assert.equal(state.channel, "latest");
          assert.equal(state.status, "downloaded");
          assert.equal(state.downloadedVersion, release.version);
          assert.deepEqual(harness.events, ["check 1.2.3 arm64", "download 2"]);
          assert.isTrue(harness.sentStates.some((s) => s.downloadPercent === 50));
          assert.equal(harness.checkCount(), 0);
          assert.equal(harness.updateRestartMarkers.size, 0);
          assert.isTrue(yield* Effect.isFailure(updates.setChannel("nightly")));
          assert.isFalse((yield* updates.installPrepared("1.2.5")).accepted);
          const result = yield* updates.installPrepared(release.version);
          assert.isTrue(result.accepted);
          assert.deepEqual(harness.events.slice(2), [
            "check 1.2.3 arm64",
            "prepare 1.2.4 /cache/pending.dmg",
            "stop",
            "commit",
            "quit",
            "close",
          ]);
          assert.deepEqual(harness.installSteps, ["closeSshTunnels"]);
          assert.equal(harness.updateRestartMarkers.size, 1);
        }),
      ).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "leaves all work running if preparation fails and recovers when the helper goes away",
    () => {
      const harness = macHarness();
      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates;
          yield* updates.configure;
          yield* updates.check("menu");
          assert.deepEqual(harness.events, ["check 1.2.3 arm64"]);
          assert.isTrue((yield* updates.download).completed);
          harness.feed.canStage = false;
          assert.equal((yield* updates.install).state.errorContext, "install");
          assert.isFalse(yield* updates.isActionActive);
          assert.notInclude(harness.events, "stop");
          assert.isEmpty(harness.installSteps);
          assert.equal(harness.updateRestartMarkers.size, 0);
          harness.feed.canStage = true;
          harness.feed.canCommit = false;
          assert.isTrue((yield* updates.download).completed);
          assert.isTrue((yield* updates.installPrepared(release.version)).failed);
          assert.deepEqual(harness.installSteps, ["closeSshTunnels", "startBackend"]);
          assert.notInclude(harness.events, "quit");
          assert.equal(harness.updateRestartMarkers.size, 0);
        }),
      ).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("has a downloaded update ready again after quitting without installing it", () => {
    const harness = macHarness();
    const launch = Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates;
        yield* updates.configure;
        yield* TestClock.adjust("15 seconds");
        return (yield* updates.getState).status;
      }),
    ).pipe(Effect.provide(harness.layer));
    return Effect.gen(function* () {
      assert.equal(yield* launch, "downloaded");
      assert.equal(yield* launch, "downloaded");
    });
  });

  it.effect("withdraws a replaced or recalled download, even if its version is unchanged", () => {
    const harness = macHarness();
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates;
        yield* updates.configure;
        yield* TestClock.adjust("15 seconds");
        harness.feed.latest = () => Promise.resolve({ ...release, digest: "b".repeat(64), id: 3 });
        const changed = yield* updates.install;
        assert.isFalse(changed.accepted);
        assert.equal(changed.state.downloadedVersion, release.version);
        assert.equal(changed.state.status, "downloaded");
        assert.include(harness.events, "download 3");
        harness.feed.latest = () => Promise.resolve(null);
        assert.isFalse((yield* updates.install).accepted);
        assert.equal((yield* updates.getState).status, "up-to-date");
        assert.notInclude(harness.events, "stop");
      }),
    ).pipe(Effect.provide(harness.layer));
  });

  it.effect("offers a useful recovery for private access and retries after sign-in", () => {
    const harness = macHarness();
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates;
        yield* updates.configure;
        harness.feed.latest = () => Promise.reject(new MacReleaseAccessError());
        yield* TestClock.adjust("15 seconds");
        assert.include((yield* updates.getState).message, "GitHub CLI");
        harness.feed.latest = () => Promise.resolve(release);
        yield* TestClock.adjust("2 minutes");
        assert.equal((yield* updates.getState).status, "downloaded");
      }),
    ).pipe(Effect.provide(harness.layer));
  });

  it.effect("honors existing feeds, managed policy, and the explicit opt-out", () =>
    Effect.gen(function* () {
      for (const options of [
        { policy: { ...unmanagedUpdatePolicy, mode: "off" as const, message: "Managed" } },
        { policy: { ...unmanagedUpdatePolicy, feedUrl: "https://updates.example.org" } },
        { env: { PATCHY_DESKTOP_DISABLE_AUTO_UPDATE: "true" } },
        { env: { PATCHY_DESKTOP_DESKTOP_MOCK_UPDATES: "true" } },
      ]) {
        const harness = macHarness(options);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates;
            yield* updates.configure;
            yield* TestClock.adjust("15 seconds");
            assert.isUndefined((yield* updates.getState).githubMacUpdate);
            assert.isEmpty(harness.events);
          }),
        ).pipe(Effect.provide(harness.layer));
      }
    }),
  );
});
