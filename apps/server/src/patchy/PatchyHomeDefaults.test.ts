// oxlint-disable effecttsgo/node-builtin-import -- the marks are kept in a real database file.
// The settings Patchy changes once per home: set on a home still at the base's default, and never
// again once marked, so a person's later choice survives restarts.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ContractServerSettings,
} from "@patchy-desktop/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";
import {
  setAutoModeOnce,
  setGatewayOnce,
  setRecentWindowOnce,
  setThreadGroupsOnce,
} from "./PatchyHomeDefaults.ts";

/**
 * Runs `use` on a home with a real database and settings at the base's defaults; `start` opens the
 * home again and sets every default as a server start does.
 */
const withHome = <A, E>(
  use: (home: {
    readonly settings: { current: ContractServerSettings };
    readonly start: Effect.Effect<void>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "patchy-defaults-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
      );
      const settings = { current: DEFAULT_SERVER_SETTINGS };
      const service = {
        getSettings: Effect.sync(() => settings.current),
        updateSettings: (patch: Partial<ContractServerSettings>) =>
          Effect.sync(() => {
            settings.current = { ...settings.current, ...patch };
            return settings.current;
          }),
      } as unknown as ServerSettings.ServerSettingsService["Service"];
      const start = Effect.all([
        setRecentWindowOnce(),
        setAutoModeOnce(),
        setGatewayOnce(),
        setThreadGroupsOnce(),
      ]).pipe(
        Effect.asVoid,
        Effect.provide(
          Layer.merge(
            AssistantsDatabase.layerFromPath(NodePath.join(folder, "assistants.sqlite")).pipe(
              Layer.provide(NodeServices.layer),
            ),
            Layer.succeed(ServerSettings.ServerSettingsService, service),
          ),
        ),
        Effect.orDie,
      );
      return yield* use({ settings, start });
    }),
  );

describe("Recent's window", () => {
  it.effect("starts at a day once per home, and a person's later choice survives restarts", () =>
    withHome(({ settings, start }) =>
      Effect.gen(function* () {
        assert.equal(settings.current.sidebarAutoSettleAfterDays, 7);
        yield* start;
        assert.equal(settings.current.sidebarAutoSettleAfterDays, 1);
        // The base's own "reset to default" gives a week, and it stays a week.
        settings.current = { ...settings.current, sidebarAutoSettleAfterDays: 7 };
        yield* start;
        assert.equal(settings.current.sidebarAutoSettleAfterDays, 7);
        settings.current = { ...settings.current, sidebarAutoSettleAfterDays: null };
        yield* start;
        assert.isNull(settings.current.sidebarAutoSettleAfterDays);
      }),
    ),
  );

  it.effect("leaves a window a home already had", () =>
    withHome(({ settings, start }) =>
      Effect.gen(function* () {
        settings.current = { ...settings.current, sidebarAutoSettleAfterDays: 3 };
        yield* start;
        assert.equal(settings.current.sidebarAutoSettleAfterDays, 3);
        settings.current = { ...settings.current, sidebarAutoSettleAfterDays: 7 };
        yield* start;
        assert.equal(settings.current.sidebarAutoSettleAfterDays, 7);
      }),
    ),
  );
});

describe("Auto by default", () => {
  it.effect("new chats start in Auto once per home, and a person's later choice holds", () =>
    withHome(({ settings, start }) =>
      Effect.gen(function* () {
        assert.equal(settings.current.defaultRuntimeMode, "full-access");
        yield* start;
        assert.equal(settings.current.defaultRuntimeMode, "auto");
        // Back to the base's default by hand: kept, like any later choice.
        settings.current = { ...settings.current, defaultRuntimeMode: "full-access" };
        yield* start;
        assert.equal(settings.current.defaultRuntimeMode, "full-access");
      }),
    ),
  );

  it.effect("leaves a mode a home already had", () =>
    withHome(({ settings, start }) =>
      Effect.gen(function* () {
        settings.current = { ...settings.current, defaultRuntimeMode: "approval-required" };
        yield* start;
        assert.equal(settings.current.defaultRuntimeMode, "approval-required");
      }),
    ),
  );
});

describe("The MCP gateway", () => {
  it.effect("is on once per home, and a person's later off holds", () =>
    withHome(({ settings, start }) =>
      Effect.gen(function* () {
        assert.isFalse(settings.current.mcpGatewayEnabled);
        yield* start;
        assert.isTrue(settings.current.mcpGatewayEnabled);
        settings.current = { ...settings.current, mcpGatewayEnabled: false };
        yield* start;
        assert.isFalse(settings.current.mcpGatewayEnabled);
      }),
    ),
  );
});

it.effect("assistants can group threads until the person turns groups off in Labs", () =>
  withHome(({ settings, start }) =>
    Effect.gen(function* () {
      yield* start;
      assert.isTrue(settings.current.threadGroupsEnabled);
      settings.current = { ...settings.current, threadGroupsEnabled: false };
      yield* start;
      assert.isFalse(settings.current.threadGroupsEnabled);
    }),
  ),
);
