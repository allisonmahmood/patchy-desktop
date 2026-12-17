import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import { McpServerName } from "./agentTools.ts";
import { EnvironmentAuthorizationError } from "./auth.ts";
import { ProjectId } from "./baseSchemas.ts";
import { ProviderMcpSignInError } from "./provider.ts";
import type { ServerSettings } from "./settings.ts";

const Connection = Schema.Struct({
  server: McpServerName,
  projectId: Schema.optionalKey(ProjectId),
});
type Connection = typeof Connection.Type;

export const ConnectionToolBlocks = Schema.Array(
  Schema.Struct({
    ...Connection.fields,
    disabled: Schema.Array(Schema.String),
  }),
);

export const SetConnectionTool = Schema.Struct({
  ...Connection.fields,
  tool: Schema.NonEmptyString,
  enabled: Schema.Boolean,
});
export type SetConnectionTool = typeof SetConnectionTool.Type;

export const ConnectionTool = Schema.Struct({
  name: Schema.String,
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
});
export type ConnectionTool = typeof ConnectionTool.Type;

export const CONNECTION_TOOL_METHODS = {
  listConnectionTools: "patchy.listConnectionTools",
  setConnectionTool: "patchy.setConnectionTool",
} as const;

const error = Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]);
export const CONNECTION_TOOL_RPCS = [
  Rpc.make(CONNECTION_TOOL_METHODS.listConnectionTools, {
    payload: Connection,
    success: Schema.Array(ConnectionTool),
    error,
  }),
  Rpc.make(CONNECTION_TOOL_METHODS.setConnectionTool, {
    payload: SetConnectionTool,
    success: Schema.Void,
    error,
  }),
] as const;

const same = (a: Connection, b: Connection) => a.server === b.server && a.projectId === b.projectId;

export function connectionToolChoices(settings: ServerSettings, connection: Connection) {
  return settings.mcpToolBlocks?.find((entry) => same(entry, connection))?.disabled;
}

/** A project switch inherits the environment connection. A project with its own address does not. */
export function relayConnection(
  settings: ServerSettings,
  projectId: ProjectId | null,
  server: string,
): Connection {
  return projectId !== null &&
    settings.projectSettingsOverrides[projectId]?.mcpServers?.[server]?.transport
    ? { server, projectId }
    : { server };
}

export function relayRouting(settings: ServerSettings, projectId: ProjectId | null) {
  const relayOnly = new Set<string>();
  for (const entry of settings.mcpToolBlocks ?? []) {
    if (entry.disabled.length && same(entry, relayConnection(settings, projectId, entry.server)))
      relayOnly.add(entry.server);
  }
  return { enabled: settings.mcpGatewayEnabled, relayOnly };
}

export function relayToolsOff(
  settings: ServerSettings,
  projectId: ProjectId | null,
  server: string,
) {
  return connectionToolChoices(settings, relayConnection(settings, projectId, server)) ?? [];
}

function address(settings: ServerSettings, { server, projectId }: Connection) {
  const config =
    projectId === undefined
      ? settings.mcpServers[server]
      : settings.projectSettingsOverrides[projectId]?.mcpServers?.[server];
  return config?.transport?.type === "http" ? config.transport.url : undefined;
}

/** Under the settings write lock, change one tool without overwriting another open window's edits.
 * Keep choices across ordinary edits, but discard them with the connection or its address. */
export function withConnectionTools(
  current: ServerSettings,
  next: ServerSettings,
  change?: SetConnectionTool,
): ServerSettings {
  const before = current.mcpToolBlocks ?? [];
  if (!before.length && !change) return next;
  const kept = before.filter((entry) => {
    const url = address(next, entry);
    return url !== undefined && url === address(current, entry) && !(change && same(entry, change));
  });
  if (change && address(next, change) !== undefined) {
    const { tool, enabled, ...connection } = change;
    const previous = connectionToolChoices(current, connection);
    const disabled = new Set(previous);
    if (enabled) disabled.delete(tool);
    else disabled.add(tool);
    // Remember a customized connection so the last switch can still be undone while signed out.
    if (previous || disabled.size) kept.push({ ...connection, disabled: [...disabled].sort() });
  }
  return !change && kept.length === before.length ? next : { ...next, mcpToolBlocks: kept };
}
