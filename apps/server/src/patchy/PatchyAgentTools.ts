// Patchy prototype: while connected, Patchy MCP is the built-in `patchy` server in every session's
// tools, whatever the adapter, and a `builtin` entry in tools.list. On by default; a conversation
// turns it off with the base app's tool overrides (`mcpServers: { patchy: false }`), which also takes
// away the CLI and the instructions. Hooks: ProviderSessionManager, ws.ts (tools.list, terminals).
import {
  type AgentToolsList,
  type McpServerConfig,
  PATCHY_MCP_SERVER_NAME,
  type ProjectId,
  type ServerSettings,
  ThreadId,
  type ThreadToolOverrides,
} from "@patchy-desktop/contracts";
import type { McpProviderSessionTools } from "@patchy-desktop/provider-core/server/mcpSession";
import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import * as Effect from "effect/Effect";

import * as Shared from "../mcp/resolveAgentTools.ts";
import {
  type PatchyConnection,
  patchyCliVariables,
  readPatchyConnection,
} from "./PatchyConnection.ts";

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
  return connection === undefined
    ? settings
    : {
        ...settings,
        mcpServers: { ...settings.mcpServers, [PATCHY_MCP_SERVER_NAME]: patchyServer(connection) },
      };
}

/**
 * A session's tools: the shared resolution, with Patchy MCP while connected and on for the thread.
 * `connection` defaults to the app's own; tests pass one.
 */
export function resolveAgentTools(
  settings: ServerSettings,
  projectId: ProjectId | null,
  overrides: ThreadToolOverrides | undefined,
  connection: PatchyConnection | undefined = readPatchyConnection(),
): McpProviderSessionTools {
  return Shared.resolveAgentTools(withPatchyServer(settings, connection), projectId, overrides);
}

/** What `tools.list` shows: the shared listing, with Patchy MCP as a built-in entry. */
export function listAgentTools(
  input: Parameters<typeof Shared.listAgentTools>[0],
  connection: PatchyConnection | undefined = readPatchyConnection(),
): AgentToolsList {
  const settings = withPatchyServer(input.settings, connection);
  const listed = Shared.listAgentTools({ ...input, settings });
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
export const patchyTerminalLaunch = Effect.fn("PatchyAgentTools.patchyTerminalLaunch")(function* <
  Launch extends {
    readonly input: {
      readonly threadId: string;
      readonly env?: Record<string, string> | undefined;
    };
  },
  LookupError,
>(
  launch: Launch,
  threadRecords: (
    threadId: ThreadId,
    records: [],
  ) => Effect.Effect<
    { readonly thread: { readonly toolOverrides?: ThreadToolOverrides | undefined } },
    LookupError
  >,
  connection: PatchyConnection | undefined = readPatchyConnection(),
) {
  if (connection === undefined) return launch;
  const overrides = yield* threadRecords(ThreadId.make(launch.input.threadId), []).pipe(
    Effect.map(({ thread }) => thread.toolOverrides),
    Effect.orElseSucceed(() => undefined),
  );
  if (patchyOnForThread(connection, overrides)) return launch;
  const off = patchyCliVariables(connection, false, yield* HostProcess.Environment);
  return { ...launch, input: { ...launch.input, env: { ...launch.input.env, ...off } } };
});
