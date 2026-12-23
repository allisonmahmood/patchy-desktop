import { McpServerName } from "@patchy-desktop/contracts/agentTools";
import type { OrchestrationV2AppThread } from "@patchy-desktop/contracts/orchestrationV2";
import {
  type ApprovedAssistantCheck,
  type AssistantCheck,
  AssistantCheckRead,
  relayConnection,
  relayToolsOff,
} from "@patchy-desktop/contracts/patchy";
import { isOwnPatchyName } from "@patchy-desktop/provider-core/server/patchy";
import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import { stableStringify } from "@patchy-desktop/shared/relaySigning";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as McpSchema from "effect/ai/McpSchema";

import { gatewayDenied } from "./gatewayPolicy.ts";
import { connectionBinding } from "./ConnectionBinding.ts";
import { McpGateway } from "../mcp/McpGateway.ts";
import { expandEnvironmentReferences } from "../mcp/mcpEnvironmentReferences.ts";
import { parseCredentialDestination } from "../mcp/mcpUpstreamDestination.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { assistantForThread, overridesWithReach } from "./AssistantRegistry.ts";
import { type CheckFailed, hold, type ReadInput } from "./WatchmanSandbox.ts";

export const ToolQuery = Schema.Struct({
  server: Schema.optionalKey(
    McpServerName.annotate({
      description: "Exact signed-in connection name. Omit to list connections.",
    }),
  ),
  tool: Schema.optionalKey(
    AssistantCheckRead.fields.tool.annotate({
      description: "Exact tool name on this server. Omit to list its enabled reads.",
    }),
  ),
});
export const ScheduleTools = Schema.Struct({
  servers: Schema.Array(Schema.String),
  tools: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: Schema.optionalKey(Schema.String),
      inputSchema: Schema.optionalKey(Schema.Unknown),
      outputSchema: Schema.optionalKey(Schema.Unknown),
    }),
  ),
});
const encodeListing = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const listing = (result: typeof ScheduleTools.Type) =>
  Effect.try({
    try: () => new TextEncoder().encode(encodeListing(result)).byteLength,
    catch: () => hold("Couldn’t read this tool listing."),
  }).pipe(
    Effect.flatMap((size) =>
      size <= 100_000
        ? Effect.succeed(result)
        : Effect.fail(hold("This listing is too large. Request a specific server and tool.")),
    ),
  );
type Thread = Pick<OrchestrationV2AppThread, "id" | "projectId" | "toolOverrides">;
type Binding = NonNullable<ApprovedAssistantCheck["connections"]>[number];
type Hash = (text: string) => Effect.Effect<string>;
const inaccessible = (server: string) =>
  hold(`Can’t access ${server}. Check its sign-in and the assistant’s connections.`);
const changed = (server: string) =>
  hold(`${server} or its sign-in changed. Propose this check again.`);
const unavailable = (server: string, tool: string) =>
  hold(`${server}/${tool} must be enabled and marked read-only.`);

const grouped = (check: AssistantCheck) => {
  const reads = new Map<string, Set<string>>();
  for (const { server, tool } of check.reads ?? []) {
    if (!server) continue;
    const names = reads.get(server) ?? new Set();
    names.add(tool);
    reads.set(server, names);
  }
  return reads;
};

export const makeConnections = Effect.fn("WatchmanConnections.makeConnections")(function* (
  hash: Hash,
) {
  const relay = Option.getOrUndefined(yield* Effect.serviceOption(McpGateway))?.scheduleRelay;
  const service = yield* ServerSettingsService;
  const gatewayOff = gatewayDenied(service);
  const settings = service.getSettings.pipe(
    Effect.mapError(() => hold("Couldn’t read connection settings.")),
  );
  const env = yield* HostProcess.Environment;
  const schemaFingerprint = ({ inputSchema, outputSchema }: McpSchema.Tool) =>
    Effect.try({
      try: () => stableStringify([inputSchema, outputSchema]),
      catch: () => hold("Couldn’t read this tool’s schema."),
    }).pipe(Effect.flatMap(hash));

  // The assistant record limits its thread even while switches are being mirrored. A
  // schedule can't turn a disabled project connection back on with a thread override.
  // Like the foreground gateway, honor an explicit thread block until reach sync completes.
  const routes = Effect.fn("WatchmanConnections.routes")(function* (thread: Thread, only?: string) {
    const current = yield* settings;
    if (!relay || gatewayOff || assistantForThread(thread.id)?.threadId !== thread.id) return [];
    const servers = resolveAgentTools(current, thread.projectId).servers;
    const toolOverrides = overridesWithReach(
      thread,
      thread.toolOverrides,
      servers.map((s) => s.name),
    );
    return servers.flatMap((candidate) => {
      const { name } = candidate;
      if (
        (only && name !== only) ||
        candidate.transport.type !== "http" ||
        isOwnPatchyName(name) ||
        thread.toolOverrides?.mcpServers?.[name] === false ||
        toolOverrides?.mcpServers?.[name] === false
      )
        return [];
      const [server] = expandEnvironmentReferences([candidate], (key) => env[key]).servers;
      if (server?.transport.type !== "http") return [];
      const url = parseCredentialDestination(server.transport.url);
      if (!url) return [];
      return [
        {
          target: { name, transport: server.transport },
          origin: url.origin,
          connection: relayConnection(current, thread.projectId, name),
          disabled: relayToolsOff(current, thread.projectId, name),
        },
      ];
    });
  });
  const bindConnection = Effect.fn("WatchmanConnections.bindConnection")(function* (
    thread: Thread,
    name: string,
  ) {
    const [route] = yield* routes(thread, name);
    if (!route || !relay) return yield* inaccessible(name);
    const grant = yield* relay.grantId(route.target);
    if (!grant) return yield* inaccessible(name);
    const binding = yield* connectionBinding(hash, route.connection, route.target, grant);
    return { ...route, binding, relay };
  });

  // Re-run this locally after any wait, including a token refresh. No tool discovery
  // or other remote work takes place under the scheduler's approval lock.
  const verify = Effect.fn("WatchmanConnections.verify")(function* (
    check: ApprovedAssistantCheck,
    thread: Thread,
    reading?: string,
  ) {
    let disabled: readonly string[] = [];
    for (const [server, names] of grouped(check)) {
      const expected = check.connections?.find((c) => c.server === server);
      const current = yield* bindConnection(thread, server);
      if (current.binding !== expected?.binding) return yield* changed(server);
      if (server === reading) disabled = current.disabled;
      for (const tool of names) {
        if (
          current.disabled.includes(tool) ||
          !expected.tools ||
          !Object.hasOwn(expected.tools, tool)
        )
          return yield* unavailable(server, tool);
      }
    }
    return disabled;
  });

  const authorize = (thread: Thread, server: string, binding: string) =>
    bindConnection(thread, server).pipe(
      Effect.flatMap((current) =>
        current.binding === binding
          ? Effect.succeed(current.disabled)
          : Effect.fail(changed(server)),
      ),
    );

  const list = Effect.fn("WatchmanConnections.list")(function* (
    thread: Thread,
    query: typeof ToolQuery.Type,
  ): Effect.fn.Return<typeof ScheduleTools.Type, CheckFailed> {
    const { server, tool } = query;
    if (!server) {
      if (tool) return yield* hold("Give the server name to inspect a tool.");
      const servers: string[] = [];
      for (const { target } of yield* routes(thread)) {
        if (relay && (yield* relay.grantId(target))) servers.push(target.name);
      }
      return yield* listing({ servers, tools: [] });
    }
    const current = yield* bindConnection(thread, server);
    return yield* current.relay.withTools(
      current.target,
      authorize(thread, server, current.binding),
      Effect.fnUntraced(function* (tools) {
        const matches = tools.filter((t) => !tool || t.name === tool);
        if (tool && !matches.length) return yield* unavailable(server, tool);
        return yield* listing({
          servers: [server],
          tools: matches.map((t) => ({
            name: t.name,
            ...(t.description
              ? {
                  description: tool
                    ? t.description
                    : Array.from(t.description).slice(0, 180).join(""),
                }
              : {}),
            ...(tool ? { inputSchema: t.inputSchema } : {}),
            ...(tool && t.outputSchema !== undefined ? { outputSchema: t.outputSchema } : {}),
          })),
        });
      }),
    );
  });

  const prepare = Effect.fn("WatchmanConnections.prepare")(function* (
    check: AssistantCheck,
    thread: Thread,
  ) {
    const approved: Binding[] = [];
    for (const [server, names] of grouped(check)) {
      const { target, binding, origin, disabled, relay } = yield* bindConnection(thread, server);
      for (const name of names)
        if (disabled.includes(name)) return yield* unavailable(server, name);
      const tools = yield* relay.withTools(target, authorize(thread, server, binding), (listing) =>
        Effect.forEach(
          names,
          Effect.fnUntraced(function* (name) {
            const tool = listing.find((t) => t.name === name);
            if (!tool) return yield* unavailable(server, name);
            return [name, yield* schemaFingerprint(tool)] as const;
          }),
        ),
      );
      approved.push({ server, binding, origin, tools: Object.fromEntries(tools) });
    }
    return approved;
  });

  const read = Effect.fn("WatchmanConnections.read")(function* (
    check: ApprovedAssistantCheck,
    live: Effect.Effect<Thread, CheckFailed>,
    request: ReadInput,
  ) {
    const { server, tool, args } = request;
    const approved = check.connections?.find((c) => c.server === server);
    if (!server || !approved?.binding) return yield* hold("This read wasn’t approved.");
    const current = yield* bindConnection(yield* live, server);
    if (current.binding !== approved.binding) return yield* changed(server);
    const permitted = Effect.flatMap(live, (thread) => verify(check, thread, server));
    return yield* current.relay.withTools(
      current.target,
      permitted,
      Effect.fnUntraced(function* (tools, call) {
        const entry = tools.find((t) => t.name === tool);
        if (!entry) return yield* unavailable(server, tool);
        if ((yield* schemaFingerprint(entry)) !== approved.tools?.[tool])
          return yield* hold(`${server}/${tool} changed its schema. Propose this check again.`);
        return yield* call(entry, args);
      }),
    );
  });
  return { prepare, verify, list, read };
});
