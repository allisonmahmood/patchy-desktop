// Patchy prototype: `patchy` is Patchy MCP's name, so a settings write that sets a server of that
// name is refused with a plain message. A stored one is never rejected or rewritten: it decodes with
// the rest, Patchy MCP outranks it at resolution while connected, and a write that echoes it back
// unchanged goes through. Hook: server.ts wraps the settings layer with `guarded`.
import {
  PATCHY_MCP_SERVER_NAME,
  ProjectId,
  type ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
} from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Settings from "../serverSettings.ts";

const refusal = new ServerSettingsError({
  settingsPath: "settings.json",
  operation: "write-managed-setting",
  managedSetting: `An MCP server named "${PATCHY_MCP_SERVER_NAME}"`,
  managedBy: "Patchy",
});

/** Whether `next` sets a `patchy` server that `stored` doesn't already hold as it is. */
function setsPatchy(
  next: Readonly<Record<string, unknown>> | null | undefined,
  stored: Readonly<Record<string, unknown>> | undefined,
): boolean {
  const entry = next?.[PATCHY_MCP_SERVER_NAME];
  if (entry === undefined || entry === null) return false;
  return JSON.stringify(entry) !== JSON.stringify(stored?.[PATCHY_MCP_SERVER_NAME]);
}

/** Whether a settings patch writes a `patchy` server, globally or in a project's overrides. */
export function patchWritesPatchyServer(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): boolean {
  return (
    setsPatchy(patch.mcpServers, current.mcpServers) ||
    Object.entries(patch.projectSettingsOverrides ?? {}).some(([projectId, overrides]) =>
      setsPatchy(
        overrides?.mcpServers,
        current.projectSettingsOverrides[ProjectId.make(projectId)]?.mcpServers,
      ),
    )
  );
}

/** The settings layer, with writes of a `patchy` server refused. */
export const guarded = <E, R>(
  inner: Layer.Layer<Settings.ServerSettingsService, E, R>,
): Layer.Layer<Settings.ServerSettingsService, E, R> =>
  Layer.effect(
    Settings.ServerSettingsService,
    Effect.gen(function* () {
      const settings = yield* Settings.ServerSettingsService;
      const refuseIfPatchy = (patch: ServerSettingsPatch | undefined) =>
        patch === undefined
          ? Effect.void
          : settings.getSettings.pipe(
              Effect.flatMap((current) =>
                patchWritesPatchyServer(current, patch) ? Effect.fail(refusal) : Effect.void,
              ),
            );
      return {
        ...settings,
        get streamChanges() {
          return settings.streamChanges;
        },
        get subscribeChanges() {
          return settings.subscribeChanges;
        },
        updateSettings: (patch) =>
          refuseIfPatchy(patch).pipe(Effect.andThen(settings.updateSettings(patch))),
        updateProviderInstance: (mutation, patch) =>
          refuseIfPatchy(patch).pipe(
            Effect.andThen(settings.updateProviderInstance(mutation, patch)),
          ),
        updateProjectMcpServer: (projectId, name, server) =>
          name === PATCHY_MCP_SERVER_NAME && server !== null
            ? settings.getSettings.pipe(
                Effect.flatMap((current) =>
                  setsPatchy(
                    { [name]: server },
                    current.projectSettingsOverrides[projectId]?.mcpServers,
                  )
                    ? Effect.fail(refusal)
                    : settings.updateProjectMcpServer(projectId, name, server),
                ),
              )
            : settings.updateProjectMcpServer(projectId, name, server),
      } satisfies Settings.ServerSettingsService["Service"];
    }),
  ).pipe(Layer.provide(inner));
