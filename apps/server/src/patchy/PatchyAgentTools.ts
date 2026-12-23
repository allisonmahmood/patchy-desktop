// Patchy prototype: while connected, Patchy is a `builtin` row in tools.list and, where a session takes
// it natively (PatchyReach.ts decides), the `patchy` server in its tools. A thread's overrides or its
// assistant's record turn it, the CLI and the instructions off. Hooks: ProviderSessionManager, ws.ts
// (tools.list, terminals).
import type {
  AgentToolsList,
  McpServerConfig,
  ThreadToolOverrides,
} from "@patchy-desktop/contracts/agentTools";
import { type ProjectId, ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import { PATCHY_MCP_SERVER_NAME } from "@patchy-desktop/contracts/patchy";
import type { ProviderInstanceId } from "@patchy-desktop/contracts/providerInstance";
import type { ServerSettings } from "@patchy-desktop/contracts/settings";
import type { McpProviderSessionTools } from "@patchy-desktop/provider-core/server/mcpSession";
import * as Patchy from "@patchy-desktop/provider-core/server/patchy";
import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import { resolveProjectSettings } from "@patchy-desktop/shared/projectSettings";
import * as Effect from "effect/Effect";

import * as Shared from "../mcp/resolveAgentTools.ts";
import * as SettingsService from "../serverSettings.ts";
import { assistantForTools, overridesWithReach, type ThreadInFamily } from "./AssistantRegistry.ts";
import { type PatchyConnection, readPatchyConnection } from "./PatchyConnection.ts";
import type { ThreadServers } from "@patchy-desktop/provider-core/server/patchy";
import {
  agentReach,
  checkInStep,
  decideRoute,
  type PatchyRoute,
  reachLevel,
  routeFrom,
  shellFollowsReach,
} from "./PatchyReach.ts";

/**
 * Patchy MCP as a settings entry, on unless a thread turns it off. It carries no credential: its
 * address is a marker that McpProviderSessions turns into the app's own endpoint with the session's
 * credential (provider-core's withLocalPatchy), and the app's server forwards to Patchy
 * (PatchyForward.ts).
 */
function patchyServer(): McpServerConfig {
  return {
    enabled: true,
    transport: { type: "http", url: Patchy.LOCAL_PATCHY_URL, headers: [] },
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
    mcpServers: { ...settings.mcpServers, [PATCHY_MCP_SERVER_NAME]: patchyServer() },
    projectSettingsOverrides,
  };
}

/** The server names a thread's sessions could get, before any switch: settings and its project's. */
const knownServers = (settings: ServerSettings, projectId: ProjectId | null) =>
  Object.keys(resolveProjectSettings(settings, projectId).settings.mcpServers);

/** Overrides with Patchy's switch set, every other spelling of its name dropped. */
const withPatchySwitch = (
  overrides: ThreadToolOverrides | undefined,
  on: boolean,
): ThreadToolOverrides => ({
  ...overrides,
  mcpServers: {
    ...Object.fromEntries(
      Object.entries(overrides?.mcpServers ?? {}).filter(
        ([name]) => name.toLowerCase() !== PATCHY_MCP_SERVER_NAME,
      ),
    ),
    [PATCHY_MCP_SERVER_NAME]: on,
  },
});

/** A thread as every route is decided from: its family, project, overrides and agent. */
export type RoutedThread = ThreadInFamily & {
  readonly projectId: ProjectId | null;
  readonly toolOverrides?: ThreadToolOverrides | undefined;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
};

/**
 * A thread's session tools as its session is set up: Patchy MCP only where PatchyReach.ts routes it
 * natively, no more than an assistant's record allows, and never another `patchy`; records the
 * route and the generation its calls are bound to. A route through the door moves the fingerprint,
 * so a live process restarts when it changes. `connection` defaults to the app's own.
 */
export function resolveAgentTools(
  settings: ServerSettings,
  thread: RoutedThread,
  connection: PatchyConnection | undefined = readPatchyConnection(),
): McpProviderSessionTools {
  return routed(settings, thread, connection, true).tools;
}

/**
 * The same tools for a session already running, recording nothing: its credential keeps the sign-in
 * it was issued under, so what the session was set up with must too, or it never follows a change.
 */
export function refreshedAgentTools(
  settings: ServerSettings,
  thread: RoutedThread,
  connection: PatchyConnection | undefined = readPatchyConnection(),
): McpProviderSessionTools {
  return routed(settings, thread, connection, false).tools;
}

/**
 * A thread's route from the same inputs its sessions resolve from, for a seam that reads them live:
 * a door call just before it is sent, a terminal as it opens. Read-only: a live check never moves
 * what a session was set up with.
 */
export function routeNow(
  settings: ServerSettings,
  thread: RoutedThread,
  connection: PatchyConnection | undefined = readPatchyConnection(),
): PatchyRoute {
  return routed(settings, thread, connection, false).route;
}

/**
 * The servers a thread's next session would get, read as its sessions are and recording nothing,
 * and every server the app knows for it (settings and its project's): what decides its sign-ins.
 */
export function serversNow(
  settings: ServerSettings,
  thread: RoutedThread,
  connection: PatchyConnection | undefined = readPatchyConnection(),
): ThreadServers {
  return {
    resolved: routed(settings, thread, connection, false).tools.servers.map(
      (server) => server.name,
    ),
    configured: knownServers(settings, thread.projectId),
  };
}

function routed(
  settings: ServerSettings,
  thread: RoutedThread,
  connection: PatchyConnection | undefined,
  setup: boolean,
): { readonly route: PatchyRoute; readonly tools: McpProviderSessionTools } {
  const agent = connection === undefined ? "none" : agentReach(settings, thread.providerInstanceId);
  // Ours stands in for any stored `patchy` wherever it could reach the agent; the route switches it.
  const effective = withPatchyServer(settings, agent === "none" ? undefined : connection);
  const overrides = overridesWithReach(
    thread,
    thread.toolOverrides,
    knownServers(effective, thread.projectId),
  );
  const tools = Shared.resolveAgentTools(effective, thread.projectId, overrides);
  const switchOn = tools.servers.some((server) => server.name === PATCHY_MCP_SERVER_NAME);
  const shell = shellFollowsReach(settings, thread.providerInstanceId);
  const route = setup
    ? decideRoute(thread, agent, shell, switchOn)
    : routeFrom(thread, agent, switchOn);
  if (setup) checkInStep(thread.id, thread.toolOverrides, route);
  if (route === "native") return { route, tools };
  // Short of native a session gets no `patchy` at all: not ours, and while not connected not one
  // stored in settings either. The adapters then switch off any in the agent's own config.
  const without = switchOn
    ? Shared.resolveAgentTools(effective, thread.projectId, withPatchySwitch(overrides, false))
    : tools;
  // Through the door the fingerprint moves with the route, so a live process follows a change.
  return {
    route,
    tools:
      route === "off" || route === "none"
        ? without
        : { ...without, fingerprint: `${without.fingerprint}|${route}` },
  };
}

/**
 * What `tools.list` shows: while ours reaches the thread's agent, natively or through the door, one
 * built-in `patchy` row, on unless the thread's reach is off; otherwise the base's listing, where a
 * stored `patchy` is the person's own, shown off. An assistant's thread shows its record laid over
 * its overrides (a live session keeps what it had).
 */
export function listAgentTools(
  input: Parameters<typeof Shared.listAgentTools>[0] & {
    readonly thread?:
      | (ThreadInFamily & { readonly providerInstanceId?: ProviderInstanceId | undefined })
      | undefined;
  },
  connection: PatchyConnection | undefined = readPatchyConnection(),
): AgentToolsList {
  const ours =
    connection !== undefined &&
    agentReach(input.settings, input.thread?.providerInstanceId) !== "none"
      ? connection
      : undefined;
  const settings = withPatchyServer(input.settings, ours);
  const overrides = overridesWithReach(
    input.thread,
    input.overrides,
    knownServers(settings, input.projectId),
  );
  const listed = Shared.listAgentTools({ ...input, settings, overrides });
  // Without ours no session gets a stored `patchy` either (routed), so its row shows off.
  if (ours === undefined) {
    return {
      ...listed,
      mcpServers: listed.mcpServers.map((server) =>
        server.name === PATCHY_MCP_SERVER_NAME ? { ...server, enabled: false } : server,
      ),
    };
  }
  // An assistant's family shows what its sessions get from the record, not the mirrored switch,
  // which is off below everything: read-only and full reach through the door are on.
  const family = assistantForTools(input.thread) !== undefined;
  const level = family && input.thread !== undefined ? reachLevel(input.thread) : undefined;
  const door = agentReach(input.settings, input.thread?.providerInstanceId) === "door";
  // Ours is summarised by Patchy's own address, not the local marker its entry carries.
  const address = ours.mcp.url;
  return {
    ...listed,
    mcpServers: listed.mcpServers.map((server) =>
      server.name !== PATCHY_MCP_SERVER_NAME
        ? server
        : level === undefined
          ? { ...server, definedBy: "builtin", summary: address }
          : {
              ...server,
              definedBy: "builtin",
              enabled: level !== "off",
              summary:
                level === "read"
                  ? `${address} (read-only, through the apps door)`
                  : level === "all" && door
                    ? `${address} (through the apps door)`
                    : address,
            },
    ),
  };
}

/**
 * A prepared terminal launch with its thread's route applied, decided as its sessions' is (settings,
 * project and agent included): the CLI can change things, so it stays only at `all`, and a thread that
 * can't be read gets none either. Unchanged when it stays (the server's own environment carries it).
 */
export const patchyTerminalLaunch =
  <LookupError>(
    threadRecords: (
      threadId: ThreadId,
      records: [],
    ) => Effect.Effect<{ readonly thread: RoutedThread }, LookupError>,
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
      const settings = yield* SettingsService.ServerSettingsService;
      const route = yield* Effect.all([
        threadRecords(ThreadId.make(launch.input.threadId), []),
        settings.getSettings,
      ]).pipe(
        Effect.map(([{ thread }, current]) => routeNow(current, thread, connection)),
        Effect.orElseSucceed(() => "off" as const),
      );
      if (route === "native" || route === "door-all") return launch;
      const off = Patchy.sessionVariables(false, yield* HostProcess.Environment);
      return { ...launch, input: { ...launch.input, env: { ...launch.input.env, ...off } } };
    }).pipe(Effect.withSpan("PatchyAgentTools.patchyTerminalLaunch"));
