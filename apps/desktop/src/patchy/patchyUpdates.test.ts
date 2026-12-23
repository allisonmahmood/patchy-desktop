import { assert, describe, it } from "@effect/vitest";
import { DesktopUpdateStateSchema } from "@patchy-desktop/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import { unmanagedUpdatePolicy } from "../updates/DesktopUpdatePolicy.ts";
import { makeHarness, type UpdatesHarnessOptions } from "../updates/updatesTestHarness.ts";

const encodeUpdateState = Schema.encodeEffect(DesktopUpdateStateSchema);

const packagedState = (options: UpdatesHarnessOptions) => {
  const harness = makeHarness({
    ...options,
    env: { PATCHY_DESKTOP_DESKTOP_MOCK_UPDATES: "false", ...options.env },
  });
  return Effect.gen(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    yield* updates.configure;
    const state = yield* encodeUpdateState(yield* updates.getState);
    if (state.manualReleasePage) {
      assert.isFalse(state.enabled);
      assert.isFalse((yield* updates.check("remote-update")).checked);
      assert.equal(harness.checkCount(), 0);
    }
    return state;
  }).pipe(Effect.scoped, Effect.provide(harness.layer));
};

describe("Patchy releases", () => {
  it.effect("offers GitHub for standalone builds without enabling remote installs", () =>
    Effect.gen(function* () {
      assert.isTrue((yield* packagedState({ platform: "darwin" })).manualReleasePage);
      assert.isTrue(
        (yield* packagedState({ platform: "linux", env: { APPIMAGE: "/Patchy" } }))
          .manualReleasePage,
      );
    }),
  );
  it.effect("respects managed updates, opt-outs and existing feeds", () =>
    Effect.gen(function* () {
      const managed = yield* packagedState({
        policy: { ...unmanagedUpdatePolicy, mode: "off", message: "Managed" },
      });
      assert.isUndefined(managed.manualReleasePage);
      const disabled = yield* packagedState({
        env: { PATCHY_DESKTOP_DISABLE_AUTO_UPDATE: "true" },
      });
      assert.isUndefined(disabled.manualReleasePage);
      const configured = yield* packagedState({
        env: { PATCHY_DESKTOP_DESKTOP_MOCK_UPDATES: "true" },
      });
      assert.isTrue(configured.enabled);
      assert.isUndefined(configured.manualReleasePage);
    }),
  );
});
