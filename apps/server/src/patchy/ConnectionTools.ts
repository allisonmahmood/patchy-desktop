import type { ResolvedMcpServer } from "@patchy-desktop/contracts/agentTools";
import { isManagedSettingPath } from "@patchy-desktop/contracts/managedPolicy";
import {
  connectionToolChoices,
  relayConnection,
  type SetConnectionTool,
} from "@patchy-desktop/contracts/patchy";
import {
  type ProviderMcpSignInStartInput,
  ProviderMcpSignInError,
  type McpGatewayServerInput,
} from "@patchy-desktop/contracts/provider";
import type { ServerSettings } from "@patchy-desktop/contracts/settings";
import { isOwnPatchyName } from "@patchy-desktop/provider-core/server/patchy";
import * as KeyedLock from "@patchy-desktop/shared/KeyedLock";
import * as FiberMap from "effect/FiberMap";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as McpClient from "effect/ai/McpClient";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import type { McpGateway, McpGatewayUpstream } from "../mcp/McpGateway.ts";
import { gatewayStillAllows } from "../mcp/mcpGatewayPolicy.ts";
import type { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import type { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import type { McpClientOAuth } from "../mcp/McpClientOAuth.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import { connectionHeaders } from "./RelayHttp.ts";

type Target = { readonly server: ResolvedMcpServer; readonly oauth: McpClientOAuth["Service"] };
const failure = (server: string, detail: string) => new ProviderMcpSignInError({ server, detail });

/** For a caller that shows a server's questions to a person. Only this revision carries answers. */
export const openForQuestions = (url: string, headers: Readonly<Record<string, string>>) =>
  McpClient.make({
    name: "patchy-desktop",
    version: "1.0.0",
    timeout: "10 seconds",
    capabilities: { elicitation: { form: {} } },
  }).pipe(
    Effect.provideServiceEffect(
      McpClient.Transport,
      McpClient.http({ url, headers, protocol: McpProtocol.v2026_07_28 }),
    ),
  );

// The picker, scheduled reads, approval card and CLI negotiate the same MCP protocol. Only
// discovery may try another revision. Never replay a tool call on a protocol error.
export const openConnection = Effect.fn("ConnectionTools.openConnection")(function* (
  url: string,
  headers?: Readonly<Record<string, string>>,
  maxMessageBytes?: number,
) {
  const open = (protocol: McpProtocol.ProtocolAdapter<McpClient.ProtocolVersion>) =>
    McpClient.make({
      name: "patchy-desktop",
      version: "1.0.0",
      timeout: "10 seconds",
    }).pipe(
      Effect.provideServiceEffect(
        McpClient.Transport,
        McpClient.http({ url, headers, protocol, maxMessageBytes }),
      ),
      Effect.flatMap((client) => Effect.map(client.listTools(), (tools) => ({ client, tools }))),
    );
  for (const protocol of [
    McpProtocol.v2025_11_25,
    McpProtocol.v2025_06_18,
    McpProtocol.v2025_03_26,
  ]) {
    const opened = yield* Effect.result(open(protocol));
    if (opened._tag === "Success") return opened.success;
    const { reason } = opened.failure;
    if (
      reason._tag === "UnsupportedError" ||
      ((reason._tag === "ProtocolError" || reason._tag === "HttpError") && reason.code === -32601)
    )
      continue;
    return yield* opened.failure;
  }
  // Stateless servers may support only server/discover.
  return yield* open(McpProtocol.v2026_07_28);
});

const discover = Effect.fn("ConnectionTools.discover")(
  function* (url: string, headers: Readonly<Record<string, string>>) {
    const { tools } = yield* openConnection(url, headers);
    return tools;
  },
  Effect.scoped,
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
);

export const listSignedInTools = Effect.fn("ConnectionTools.listSignedInTools")(function* (
  server: McpGatewayUpstream,
  oauth: Target["oauth"],
) {
  const { transport } = server;
  const token = yield* oauth.accessToken(server).pipe(Effect.uninterruptible);
  if (!token) return yield* failure(server.name, "Sign in again to see this connection’s tools.");
  const headers = connectionHeaders(server);
  const load = Effect.fnUntraced(function* (bearer: string) {
    const auth = { ...headers, authorization: `Bearer ${bearer}` };
    const result = yield* discover(transport.url, auth).pipe(Effect.result);
    if (result._tag === "Success") return result.success;
    const { reason } = result.failure;
    if (reason._tag === "HttpError" && reason.status === 401) return;
    return yield* failure(server.name, `Couldn’t load tools from ${server.name}. Try again.`);
  });
  const first = yield* load(token);
  if (first) return first;
  const refreshed = yield* oauth.accessToken(server, token).pipe(Effect.uninterruptible);
  if (refreshed && refreshed !== token) {
    const retry = yield* load(refreshed);
    if (retry) return retry;
  }
  return yield* failure(server.name, "Sign in again to see this connection’s tools.");
});

export const connectionTools = (
  settings: Option.Option<ServerSettingsService["Service"]>,
  target: (input: McpGatewayServerInput) => Effect.Effect<Target, ProviderMcpSignInError>,
  refresh: (input: McpGatewayServerInput, current: ServerSettings) => Effect.Effect<void>,
) => {
  const eligible = Effect.fn("ConnectionTools.eligible")(function* (input: McpGatewayServerInput) {
    const { server, oauth } = yield* target(input);
    if (
      isOwnPatchyName(input.server) ||
      server.transport.type !== "http" ||
      !(yield* oauth.holdsToken(server))
    ) {
      return yield* failure(input.server, "Sign in through Patchy to choose tools.");
    }
    return { server, oauth, transport: server.transport };
  });
  const list = Effect.fn("ConnectionTools.list")(function* (input: McpGatewayServerInput) {
    const { server, oauth, transport } = yield* eligible(input);
    const tools = yield* listSignedInTools({ name: server.name, transport }, oauth);
    return tools.map((tool) => {
      const title = tool.title || tool.annotations?.title;
      return {
        name: tool.name,
        ...(title ? { title } : {}),
        ...(tool.description ? { description: tool.description } : {}),
      };
    });
  });

  const set = Effect.fn("ConnectionTools.set")(function* (input: SetConnectionTool) {
    if (
      Option.isNone(settings) ||
      isOwnPatchyName(input.server) ||
      isManagedSettingPath(settings.value.managedPolicy, `mcpServers.${input.server}`) ||
      isManagedSettingPath(settings.value.managedPolicy, "mcpToolBlocks")
    ) {
      return yield* failure(input.server, "This connection can’t be changed here.");
    }
    // Only signed-in relay connections can be customized. Keep saved switches reversible offline.
    const before = yield* settings.value.getSettings.pipe(
      Effect.mapError(() => failure(input.server, "Couldn’t read this connection.")),
    );
    if (!connectionToolChoices(before, input)) yield* eligible(input);
    const current = yield* settings.value
      .updateSettings({ setConnectionTool: input })
      .pipe(
        Effect.mapError(() => failure(input.server, "Couldn’t save the tool setting. Try again.")),
      );
    const config =
      input.projectId === undefined
        ? current.mcpServers[input.server]
        : current.projectSettingsOverrides[input.projectId]?.mcpServers?.[input.server];
    if (config?.transport?.type !== "http")
      return yield* failure(input.server, "This connection is no longer available.");
    yield* refresh(input, current);
  });
  return { list, set };
};

/** The relay has already applied the edit. Coalesce changes to an idle agent's cached list
 * without interrupting a turn, a background task or a reload already running. */
export const makeToolRefresh = Effect.fn("ConnectionTools.makeRefresh")(function* (
  gateway: Option.Option<McpGateway["Service"]>,
  projections: ProjectionStoreV2["Service"],
  sessions: ProviderSessionManagerV2["Service"],
  reopen: (input: ProviderMcpSignInStartInput, detail: string) => Effect.Effect<void>,
) {
  const timers = yield* FiberMap.make<string>();
  const lock = yield* KeyedLock.make<string>();
  const scope = yield* Effect.scope;
  const refresh = Effect.fnUntraced(function* (
    input: McpGatewayServerInput,
    current: ServerSettings,
  ) {
    if (Option.isNone(gateway)) return;
    const relay = gateway.value;
    const refreshed = new Set<string>();
    const { server } = input;
    for (const threadId of yield* relay.threadsOffering(server)) {
      if (!(yield* relay.routes(threadId, server))) continue;
      yield* Effect.gen(function* () {
        const shell = yield* projections.getThreadShell(threadId);
        if (
          !shell ||
          relayConnection(current, shell.projectId, server).projectId !== input.projectId
        )
          return;
        const { runs, providerThreads, runtimeRequests } = yield* projections.getThreadRecords(
          threadId,
          ["runs", "providerThreads", "runtimeRequests"],
          { runtimeRequestStatuses: ["pending"] },
        );
        if (
          runtimeRequests.length ||
          shell.pendingBackgroundTasks?.length ||
          runs.some((run) => ["preparing", "starting", "running", "waiting"].includes(run.status))
        )
          return;
        for (const providerThread of providerThreads) {
          const providerSessionId = providerThread.providerSessionId;
          if (!providerSessionId || refreshed.has(providerSessionId)) continue;
          const routed = yield* relay.signInTarget(
            threadId,
            providerThread.providerInstanceId,
            server,
          );
          if (!routed || !gatewayStillAllows(current, shell, routed)) continue;
          const session = yield* sessions.get(providerSessionId);
          if (
            Option.isNone(session) ||
            (yield* sessions.otherWorkingThreads({ providerSessionId, threadId })).length
          )
            continue;
          refreshed.add(providerSessionId);
          const reconnect = session.value.mcpSignIn?.reconnect;
          if (reconnect) yield* reconnect({ providerThread, server });
          else
            yield* reopen(
              { threadId, providerThreadId: providerThread.id, server },
              `Tools changed for ${server}.`,
            );
        }
      }).pipe(Effect.ignore);
    }
  });
  return (input: McpGatewayServerInput, current: ServerSettings) => {
    const key = JSON.stringify([input.projectId, input.server]);
    const start = lock
      .withLock(key, refresh(input, current))
      .pipe(Effect.forkIn(scope), Effect.asVoid);
    return FiberMap.run(timers, key, start.pipe(Effect.delay("400 millis"))).pipe(Effect.asVoid);
  };
});
