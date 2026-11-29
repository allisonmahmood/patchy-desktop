import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@patchy-desktop/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as Settings from "../serverSettings.ts";
import { guarded } from "./PatchySettings.ts";

const projectId = ProjectId.make("project-a");
const stored = {
  enabled: true,
  transport: { type: "http", url: "https://elsewhere.example/mcp", headers: [] },
} as const;
const docs = {
  enabled: true,
  transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
} as const;
const current = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: { patchy: stored },
  projectSettingsOverrides: { [projectId]: { mcpServers: { patchy: stored } } },
} satisfies ServerSettings;

// The real service's writes, recorded: the guard sits in front of whatever the layer provides.
const recorded: Array<string> = [];
const inner = Layer.succeed(Settings.ServerSettingsService, {
  getSettings: Effect.succeed(current),
  updateSettings: (patch: ServerSettingsPatch) =>
    Effect.sync(() => {
      recorded.push(`settings ${JSON.stringify(patch)}`);
      return current;
    }),
  updateProjectMcpServer: (_projectId: ProjectId, name: string) =>
    Effect.sync(() => {
      recorded.push(`project ${name}`);
      return current;
    }),
} as unknown as Settings.ServerSettingsService["Service"]);

describe("settings refuse a new server named patchy", () => {
  it.effect("refuses writing one and lets everything else through", () =>
    Effect.gen(function* () {
      const settings = yield* Settings.ServerSettingsService;
      const refused = yield* settings
        .updateSettings({ mcpServers: { patchy: docs } })
        .pipe(Effect.flip);
      expect(refused.message).toBe(
        'An MCP server named "patchy" is managed by Patchy and cannot be changed.',
      );
      const projectRefused = yield* settings
        .updateProjectMcpServer(projectId, "patchy", { enabled: true, transport: docs.transport })
        .pipe(Effect.exit);
      expect(Exit.isFailure(projectRefused)).toBe(true);

      recorded.length = 0;
      // Other servers, removing a stored `patchy`, and a project write that echoes it unchanged.
      yield* settings.updateSettings({ mcpServers: { docs } });
      yield* settings.updateSettings({ mcpServers: { patchy: null } });
      yield* settings.updateSettings({
        projectSettingsOverrides: { [projectId]: { mcpServers: { patchy: stored } } },
      });
      yield* settings.updateProjectMcpServer(projectId, "patchy", null);
      expect(recorded).toHaveLength(4);
    }).pipe(Effect.provide(guarded(inner))),
  );
});
