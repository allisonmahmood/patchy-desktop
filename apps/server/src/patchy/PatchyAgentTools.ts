// Patchy prototype: while connected, Patchy MCP is the built-in `patchy` server in every session's
// tools, whatever the adapter, and a `builtin` entry in tools.list. On by default; a conversation
// turns it off with the base app's tool overrides (`mcpServers: { patchy: false }`), which also takes
// away the CLI and the instructions. An assistant's conversation resolves its tools with the
// assistant's record laid over its overrides. Hooks: ProviderSessionManager, ws.ts (tools.list, terminals).
import {
  type AgentToolsList,
  type McpServerConfig,
  PATCHY_MCP_SERVER_NAME,
  type ProjectId,
  type ProviderInstanceId,
  type ServerSettings,
  ThreadId,
  type ThreadToolOverrides,
} from "@patchy-desktop/contracts";
import type { McpProviderSessionTools } from "@patchy-desktop/provider-core/server/mcpSession";
import * as Patchy from "@patchy-desktop/provider-core/server/patchy";
import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import { resolveProjectSettings } from "@patchy-desktop/shared/projectSettings";
import * as Effect from "effect/Effect";

import * as Shared from "../mcp/resolveAgentTools.ts";
import { overridesWithReach } from "./AssistantRegistry.ts";
import { type PatchyConnection, readPatchyConnection } from "./PatchyConnection.ts";

export { agentTools } from "../mcp/resolveAgentTools.ts";

/** Patchy MCP as a settings entry, on unless a thread turns it off. */
function patchyServer(connection: PatchyConnection): McpServerConfig {
  return {
    enabled: true,
    transport: {
      type: "http",
      url: connection.mcp.url,
      headers: [
        { name: "Authorization", value: `Bearer ${connection.mcp.token}`, sensitive: true },
      ],
    },
  };
}

/**
 * Settings with Patchy MCP among their servers while connected, so the shared resolution treats it
 * like any other. The name is reserved in settings, and ours is written last whatever slipped past;
 * adapters then pass it in the way that outranks a same-named server in the agent's own config.
 */
function withPatchyServer(
  settings: ServerSettings,
  connection: PatchyConnection | undefined,
): ServerSettings {
  if (connection === undefined) return settings;
  // A project's own `patchy` entry that defines a server keeps only its switch, so ours wins there too.
  const projectSettingsOverrides = Object.fromEntries(
    Object.entries(settings.projectSettingsOverrides).map(([projectId, overrides]) => {
      const entry = overrides.mcpServers?.[PATCHY_MCP_SERVER_NAME];
      if (entry?.transport === undefined) return [projectId, overrides];
      const mcpServers = {
        ...overrides.mcpServers,
        [PATCHY_MCP_SERVER_NAME]: { enabled: entry.enabled },
      };
      return [projectId, { ...overrides, mcpServers }];
    }),
  );
  return {
    ...settings,
    mcpServers: { ...settings.mcpServers, [PATCHY_MCP_SERVER_NAME]: patchyServer(connection) },
    projectSettingsOverrides,
  };
}

/**
 * Whether a thread's agent may receive Patchy MCP. Pi and Muse can't: the shared tools layer doesn't
 * reach them. An agent server the person runs themselves must not: an OpenCode instance with a
 * `serverUrl` (either generation) is sent whatever servers the session has, so ours, with its
 * bearer, would leave this machine. A default instance's id is its driver kind.
 */
export function agentTakesPatchyMcp(
  settings: ServerSettings,
  instanceId: ProviderInstanceId | undefined,
): boolean {
  if (instanceId === undefined) return true;
  const instance = settings.providerInstances[instanceId];
  const driver = instance?.driver ?? instanceId;
  if (driver === "pi" || driver === "muse") return false;
  const config = instance?.config;
  const serverUrl =
    typeof config === "object" && config !== null && "serverUrl" in config
      ? config.serverUrl
      : undefined;
  return driver !== "opencode" || typeof serverUrl !== "string" || serverUrl.trim() === "";
}

/** The server names a thread's sessions could get, before any switch: settings and its project's. */
const knownServers = (settings: ServerSettings, projectId: ProjectId | null) =>
  Object.keys(resolveProjectSettings(settings, projectId).settings.mcpServers);

/**
 * A thread's session tools: the shared resolution, with Patchy MCP while connected, on for the
 * thread and receivable by its agent. An assistant's conversation gets no more than its record
 * allows, whatever the thread's own overrides say. `connection` defaults to the app's own.
 */
export function resolveAgentTools(
  settings: ServerSettings,
  thread: {
    readonly id?: ThreadId | undefined;
    readonly projectId: ProjectId | null;
    readonly toolOverrides?: ThreadToolOverrides | undefined;
    readonly providerInstanceId?: ProviderInstanceId | undefined;
  },
  connection: PatchyConnection | undefined = readPatchyConnection(),
): McpProviderSessionTools {
  const ours = agentTakesPatchyMcp(settings, thread.providerInstanceId) ? connection : undefined;
  const effective = withPatchyServer(settings, ours);
  const overrides = overridesWithReach(
    thread.id,
    thread.toolOverrides,
    knownServers(effective, thread.projectId),
  );
  return Shared.resolveAgentTools(effective, thread.projectId, overrides);
}

/**
 * What `tools.list` shows, by the same rule: while Patchy MCP reaches the thread's agent, one
 * built-in `patchy` row (a stored `patchy` of the person's is folded into it); otherwise exactly
 * the base's listing, where a stored `patchy` is the person's own server. An assistant's
 * conversation shows what its sessions resolve: its record laid over the thread's overrides.
 */
export function listAgentTools(
  input: Parameters<typeof Shared.listAgentTools>[0] & {
    readonly thread?:
      | { readonly id: ThreadId; readonly providerInstanceId?: ProviderInstanceId | undefined }
      | undefined;
  },
  connection: PatchyConnection | undefined = readPatchyConnection(),
): AgentToolsList {
  const ours =
    connection !== undefined &&
    agentTakesPatchyMcp(input.settings, input.thread?.providerInstanceId)
      ? connection
      : undefined;
  const settings = withPatchyServer(input.settings, ours);
  const overrides = overridesWithReach(
    input.thread?.id,
    input.overrides,
    knownServers(settings, input.projectId),
  );
  const listed = Shared.listAgentTools({ ...input, settings, overrides });
  if (ours === undefined) return listed;
  return {
    ...listed,
    mcpServers: listed.mcpServers.map((server) =>
      server.name === PATCHY_MCP_SERVER_NAME ? { ...server, definedBy: "builtin" } : server,
    ),
  };
}

/** Whether a thread has Patchy on: the app is connected and the thread's overrides don't turn it off. */
export function patchyOnForThread(
  connection: PatchyConnection | undefined,
  overrides: ThreadToolOverrides | undefined,
): boolean {
  return connection !== undefined && overrides?.mcpServers?.[PATCHY_MCP_SERVER_NAME] !== false;
}

/**
 * A prepared terminal launch with its thread's Patchy switch applied: a thread with Patchy off gets
 * the CLI's off values in the terminal's own variables. Unchanged otherwise (the server's own
 * environment already carries the CLI), so a running terminal of such a thread isn't restarted.
 */
export const patchyTerminalLaunch =
  <LookupError>(
    threadRecords: (
      threadId: ThreadId,
      records: [],
    ) => Effect.Effect<
      { readonly thread: { readonly toolOverrides?: ThreadToolOverrides | undefined } },
      LookupError
    >,
    connection: PatchyConnection | undefined = readPatchyConnection(),
  ) =>
  <
    Launch extends {
      readonly input: {
        readonly threadId: string;
        readonly env?: Record<string, string> | undefined;
      };
    },
  >(
    launch: Launch,
  ) =>
    Effect.gen(function* () {
      if (connection === undefined) return launch;
      const overrides = yield* threadRecords(ThreadId.make(launch.input.threadId), []).pipe(
        Effect.map(({ thread }) => thread.toolOverrides),
        Effect.orElseSucceed(() => undefined),
      );
      if (patchyOnForThread(connection, overrides)) return launch;
      const off = Patchy.sessionVariables(false, yield* HostProcess.Environment);
      return { ...launch, input: { ...launch.input, env: { ...launch.input.env, ...off } } };
    }).pipe(Effect.withSpan("PatchyAgentTools.patchyTerminalLaunch"));
