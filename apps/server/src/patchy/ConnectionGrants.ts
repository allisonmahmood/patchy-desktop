import { McpServerName } from "@patchy-desktop/contracts/agentTools";
import type { ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import {
  AssistantCheckRead,
  AssistantProposalId,
  type ConnectionAccessCard,
  type ConnectionGrantRow,
  PatchyAssistantError,
  relayConnection,
  relayToolsOff,
} from "@patchy-desktop/contracts/patchy";
import { isOwnPatchyName } from "@patchy-desktop/provider-core/server/patchy";
import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import { stableStringify } from "@patchy-desktop/shared/relaySigning";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Equal from "effect/Equal";
import * as Semaphore from "effect/Semaphore";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { ServerConfig } from "../config.ts";
import { McpClientOAuth } from "../mcp/McpClientOAuth.ts";
import { McpGateway, type McpGatewayRoute } from "../mcp/McpGateway.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "../mcp/mcpEnvironmentReferences.ts";
import { parseCredentialDestination } from "../mcp/mcpUpstreamDestination.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { gatewayDenied } from "./gatewayPolicy.ts";
import { canSuggestPrompt, overridesWithReach } from "./AssistantRegistry.ts";
import { AssistantsDatabase } from "./AssistantsDatabase.ts";
import { connectionBinding, GRANT_PREFIX } from "./ConnectionBinding.ts";
import { listSignedInTools } from "./ConnectionTools.ts";

const isGrantId = Schema.is(AssistantProposalId);
const visible = AssistantCheckRead.fields.tool;
export const ConnectionAccessInput = Schema.Struct({
  label: visible.check(Schema.isMaxLength(80)),
  connections: Schema.NonEmptyArray(
    Schema.Struct({
      server: McpServerName,
      tools: Schema.NonEmptyArray(visible),
      answers: Schema.optionalKey(Schema.Array(visible)).annotate({
        description:
          "Tools from this list whose confirmation questions the app shows the person, passing on the answer they choose. Leave out unless the app has a screen for it.",
      }),
    }),
  ),
});
const destinations = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      server: McpServerName,
      address: Schema.String,
      binding: Schema.String,
      tools: Schema.Array(
        Schema.Struct({
          name: visible,
          changes: Schema.Boolean,
          answers: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    }),
  ),
);
type Destination = (typeof destinations.Type)[number];
const encode = Schema.encodeSync(destinations);
const decode = Schema.decodeUnknownEffect(destinations);
interface Row {
  id: string;
  label: string;
  connections: string;
  revoked_at: string | null;
}
const denied = (message: string) => new PatchyAssistantError({ reason: "invalid", message });
const unavailable = () => denied("Couldn’t read or save connection access.");
const changed = (server: string) =>
  denied(`Check the connection and sign-in for ${server} and propose access again.`);
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const make = Effect.gen(function* () {
  const { sql } = yield* AssistantsDatabase;
  const service = yield* ServerSettingsService;
  const settings = service.getSettings.pipe(Effect.mapError(unavailable));
  const gatewayOff = gatewayDenied(service);
  const projections = yield* ProjectionStoreV2;
  const oauth = yield* McpClientOAuth;
  const gateway = yield* McpGateway;
  const env = yield* HostProcess.Environment;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const directory = path.join((yield* ServerConfig).secretsDir, "connection-grants");
  const file = (id: string) => path.join(directory, id);
  const hash = (text: string) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(text)).pipe(Effect.orDie);

  // Only proposals depend on a conversation. A running program uses environment settings alone.
  const inspect = Effect.fn("ConnectionGrants.inspect")(function* (
    server: string,
    threadId?: ThreadId,
  ) {
    const current = yield* settings;
    const configured = current.mcpServers[server];
    if (configured?.transport?.type !== "http" || isOwnPatchyName(server))
      return { state: "removed" } as const;
    if (!configured.enabled || gatewayOff) return { state: "paused" } as const;
    const connection = { server };
    if (threadId) {
      const thread = yield* projections.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
      if (
        !thread ||
        !canSuggestPrompt(thread) ||
        relayConnection(current, thread.projectId, server).projectId !== undefined ||
        thread.toolOverrides?.mcpServers?.[server] === false ||
        overridesWithReach(thread, thread.toolOverrides, [server])?.mcpServers?.[server] ===
          false ||
        !resolveAgentTools(current, thread.projectId).servers.some((s) => s.name === server)
      )
        return yield* denied(`This conversation can’t grant access to ${server}.`);
    }
    const servers = [{ name: server, transport: configured.transport }];
    // A login shell can supply a different value even when the reference has a fallback.
    if (environmentReferenceNames(servers).some((key) => env[key] === undefined)) {
      if (threadId)
        return yield* denied(
          `Can’t grant access to ${server}. Its settings need a variable missing from Desktop’s environment.`,
        );
      return { state: "changed" } as const;
    }
    const [expanded] = expandEnvironmentReferences(servers, (key) => env[key]).servers;
    if (expanded?.transport.type !== "http") return { state: "changed" } as const;
    const target = { name: server, transport: expanded.transport };
    const url = parseCredentialDestination(target.transport.url);
    if (!url) return { state: "changed" } as const;
    // Keep a separate digest without the sign-in for Allow again. Never save a URL or client secret.
    const address = yield* hash(stableStringify([configured.transport, target]));
    const grant = yield* oauth.grantId(target);
    if (!grant) return { state: "signed-out", address } as const;
    const binding = yield* connectionBinding(hash, connection, target, grant);
    return {
      state: "active",
      address,
      binding,
      target,
      configured,
      origin: url.origin,
      disabled: relayToolsOff(current, null, server),
    } as const;
  });

  const discover = Effect.fn("ConnectionGrants.discover")(function* (
    server: string,
    names: readonly string[],
    threadId?: ThreadId,
    answers: readonly string[] = [],
  ) {
    const before = yield* inspect(server, threadId);
    if (before.state !== "active") return yield* changed(server);
    const listing = yield* listSignedInTools(before.target, oauth).pipe(
      Effect.mapError(() => changed(server)),
    );
    const after = yield* inspect(server, threadId);
    if (
      after.state !== "active" ||
      before.binding !== after.binding ||
      before.address !== after.address
    )
      return yield* changed(server);
    const tools = [];
    for (const name of new Set(names)) {
      const matches = listing.filter((t) => t.name === name);
      const tool = matches[0];
      if (
        !tool ||
        matches.length !== 1 ||
        (threadId !== undefined && after.disabled.includes(name))
      )
        return yield* denied(`${server}/${name} is unavailable or turned off.`);
      tools.push({
        name,
        changes: tool.annotations?.readOnlyHint !== true,
        ...(answers.includes(name) && { answers: true }),
        description: Array.from(tool.description ?? "")
          .slice(0, 180)
          .join(""),
      });
    }
    return { server, origin: after.origin, address: after.address, binding: after.binding, tools };
  });

  const prepare = Effect.fn("ConnectionGrants.prepare")(function* (
    threadId: ThreadId,
    input: typeof ConnectionAccessInput.Type,
  ) {
    if (new Set(input.connections.map((c) => c.server)).size !== input.connections.length)
      return yield* denied("List each connection once.");
    if (input.connections.some((c) => c.answers?.some((name) => !c.tools.includes(name))))
      return yield* denied("List each tool under answers in tools too.");
    const { label } = input;
    const inspectAll = Effect.forEach(input.connections, (c) =>
      discover(c.server, c.tools, threadId, c.answers),
    );
    const connections = yield* inspectAll;
    const card: typeof ConnectionAccessCard.Type = {
      kind: "connection-access",
      label,
      connections: connections.map(({ server, origin, tools }) => ({ server, origin, tools })),
    };
    const approve = Effect.gen(function* () {
      const fresh = yield* inspectAll;
      if (encode(connections) !== encode(fresh))
        return yield* denied("Access changed. Propose it again.");
      const id = yield* random.uuidV4();
      const token =
        GRANT_PREFIX +
        Base64Url.encode(yield* random.randomBytes(32).pipe(Effect.mapError(unavailable)));
      const tokenFile = file(id);
      yield* fs
        .makeDirectory(directory, { recursive: true, mode: 0o700 })
        .pipe(Effect.mapError(unavailable));
      yield* fs
        .writeFileString(tokenFile, token, { flag: "wx", mode: 0o600 })
        .pipe(Effect.mapError(unavailable));
      yield* sql`INSERT INTO connection_grants (id, label, token_hash, connections, created_at)
        VALUES (${id}, ${label}, ${yield* hash(token)}, ${encode(fresh)}, ${yield* now})`.pipe(
        Effect.onError(() => fs.remove(tokenFile).pipe(Effect.ignore)),
        Effect.mapError(unavailable),
      );
      return [{ id, tokenFile }, { assistantId: null }] as const;
    });
    return { card, onCreate: approve };
  });

  const check = Effect.fn("ConnectionGrants.check")(function* (destination: Destination) {
    const live = yield* inspect(destination.server);
    if (live.address !== undefined && live.address !== destination.address)
      return { state: "changed" } as const;
    if (live.state !== "active" || live.binding === destination.binding) return live;
    return { state: "changed", renewal: live.binding } as const;
  });
  const list = Effect.fn("ConnectionGrants.list")(function* () {
    const rows =
      yield* sql<Row>`SELECT * FROM connection_grants WHERE revoked_at IS NULL ORDER BY created_at`.pipe(
        Effect.mapError(unavailable),
      );
    const entries: ConnectionGrantRow[] = [];
    for (const row of rows) {
      const destinations = yield* decode(row.connections).pipe(Effect.orElseSucceed(() => []));
      if (!destinations.length) {
        // The key can still be removed even when its connection names can't be recovered.
        entries.push({
          id: row.id,
          label: row.label,
          server: null,
          tools: [],
          lastUsedAt: null,
          state: "changed",
          renewal: null,
        });
      }
      const usage = yield* sql<{ server: string; last_used_at: string }>`
        SELECT server, last_used_at FROM connection_grant_usage WHERE grant_id = ${row.id}
      `.pipe(Effect.mapError(unavailable));
      for (const destination of destinations) {
        const { server, tools } = destination;
        const live = yield* check(destination);
        entries.push({
          id: row.id,
          label: row.label,
          server,
          tools: tools.map((t) => t.name),
          answers: tools.filter((t) => t.answers).map((t) => t.name),
          lastUsedAt: usage.find((entry) => entry.server === server)?.last_used_at ?? null,
          state: live.state,
          renewal: "renewal" in live ? live.renewal : null,
        });
      }
    }
    return entries;
  });

  const sessions = new Map<
    string,
    { revoked: Deferred.Deferred<void>; servers: Map<string, Set<string>> }
  >();
  // Registering a session and tombstoning its grant must agree on which happened first.
  const gate = yield* Semaphore.make(1);
  const remove = Effect.fn("ConnectionGrants.remove")(function* (id: string) {
    if (!isGrantId(id)) return yield* denied("Invalid connection grant id.");
    yield* gate.withPermit(
      Effect.gen(function* () {
        yield* sql`UPDATE connection_grants SET revoked_at = ${yield* now} WHERE id = ${id} AND revoked_at IS NULL`.pipe(
          Effect.mapError(unavailable),
        );
        const held = sessions.get(id);
        sessions.delete(id);
        if (held) yield* Deferred.succeed(held.revoked, undefined);
      }),
    );
    yield* fs.remove(file(id), { force: true }).pipe(Effect.mapError(unavailable));
  }, Effect.uninterruptible);

  const renew = Effect.fn("ConnectionGrants.renew")(function* ({
    id,
    server,
    binding,
  }: {
    id: string;
    server: string;
    binding: string;
  }) {
    const [row] =
      yield* sql<Row>`SELECT * FROM connection_grants WHERE id = ${id} AND revoked_at IS NULL`.pipe(
        Effect.mapError(unavailable),
      );
    if (!row) return yield* changed(server);
    const entries = yield* decode(row.connections).pipe(Effect.mapError(unavailable));
    const previous = entries.find((c) => c.server === server);
    if (!previous) return yield* changed(server);
    const fresh = yield* discover(
      server,
      previous.tools.map((t) => t.name),
    );
    if (
      fresh.binding !== binding ||
      fresh.address !== previous.address ||
      fresh.tools.some((tool, i) => tool.changes !== previous.tools[i]?.changes)
    )
      return yield* changed(server);
    const next = entries.map((c) => (c === previous ? { ...c, binding } : c));
    yield* gate.withPermit(
      Effect.gen(function* () {
        const updated = yield* sql`UPDATE connection_grants SET connections = ${encode(next)}
      WHERE id = ${id} AND revoked_at IS NULL AND connections = ${row.connections} RETURNING id`.pipe(
          Effect.mapError(unavailable),
        );
        if (!updated.length) return yield* changed(server);
        sessions.get(id)?.servers.delete(server);
      }).pipe(Effect.uninterruptible),
    );
  });

  const resolve = Effect.fn("ConnectionGrants.resolve")(function* (
    token: string,
    server: string,
    local: boolean,
  ) {
    const key = yield* hash(token);
    const found = yield* gate.withPermit(
      Effect.gen(function* () {
        const [row] =
          yield* sql<Row>`SELECT * FROM connection_grants WHERE token_hash = ${key}`.pipe(
            Effect.mapError(unavailable),
          );
        if (!row) return;
        if (!local) return "remote" as const;
        if (row.revoked_at) return "revoked" as const;
        const destination = (yield* decode(row.connections).pipe(
          Effect.mapError(unavailable),
        )).find((c) => c.server === server);
        if (!destination) return "denied" as const;
        const held = sessions.get(row.id) ?? {
          revoked: yield* Deferred.make<void>(),
          servers: new Map<string, Set<string>>(),
        };
        sessions.set(row.id, held);
        const owned = held.servers.get(server) ?? new Set<string>();
        held.servers.set(server, owned);
        return { id: row.id, held, owned, destination };
      }),
    );
    if (!found || typeof found === "string") return found;
    const { id, held, owned, destination } = found;
    const first = yield* gateway.revocation(server);
    const live = yield* check(destination);
    if (live.state !== "active") return live.state;
    const status = Effect.gen(function* () {
      const [row] = yield* sql<
        Pick<Row, "connections">
      >`SELECT connections FROM connection_grants WHERE id = ${id} AND revoked_at IS NULL`.pipe(
        Effect.mapError(unavailable),
      );
      if (!row) return "revoked" as const;
      const current = (yield* decode(row.connections).pipe(Effect.mapError(unavailable))).find(
        (c) => c.server === server,
      );
      if (!Equal.equals(current, destination)) return "changed" as const;
      return (yield* check(destination)).state;
    });
    const active = status.pipe(Effect.map((state) => state === "active"));
    // Broad policy signals also cover unrelated settings. Arm the next one before inspecting.
    const lostAccess = Effect.gen(function* () {
      let signal = first;
      for (;;) {
        yield* signal.ended;
        signal = yield* gateway.revocation(server);
        // A failed read can hide a sign-out. Retry briefly without waiting for another signal.
        const confirmed = yield* active.pipe(
          Effect.retry({ times: 2, schedule: Schedule.spaced("50 millis") }),
          Effect.orElseSucceed(() => false),
        );
        if (!confirmed) return;
      }
    });
    const route = {
      upstream: live.target,
      ended: Effect.raceFirst(Deferred.await(held.revoked), lostAccess),
      active: active.pipe(Effect.orElseSucceed(() => false)),
      ownsSession: (session) => owned.has(session),
      claimSession: (session) => {
        owned.add(session);
      },
      dropSession: (session) => {
        owned.delete(session);
      },
      setSignInRequired: () => {},
    } satisfies McpGatewayRoute;
    const allowed = (off: readonly string[]) =>
      destination.tools.filter((t) => !off.includes(t.name));
    const authorize = Effect.gen(function* () {
      for (let attempt = 0; attempt < 3; attempt++) {
        const signal = yield* gateway.revocation(server);
        const state = yield* status;
        if (state !== "active") return state;

        // Hashing, sign-in lookup and SQL can all yield. Read the switches last, for every send.
        const current = yield* settings;
        const configured = current.mcpServers[server];
        if (!configured) return "removed" as const;
        if (gatewayOff || !configured.enabled) return "paused" as const;
        if (!Equal.equals(configured.transport, live.configured.transport))
          return "changed" as const;
        if (Deferred.isDoneUnsafe(held.revoked)) return "revoked" as const;
        if (!signal.changed()) return allowed(relayToolsOff(current, null, server));
      }
      return yield* unavailable();
    });
    // The timestamp must not put another database round trip between authorization and dispatch.
    const dispatched = Effect.gen(function* () {
      const at = yield* now;
      yield* sql`
        INSERT INTO connection_grant_usage (grant_id, server, last_used_at)
        SELECT id, ${server}, ${at} FROM connection_grants WHERE id = ${id} AND revoked_at IS NULL
        ON CONFLICT (grant_id, server) DO UPDATE SET last_used_at = excluded.last_used_at
        WHERE last_used_at < excluded.last_used_at
      `;
    }).pipe(Effect.ignore, Effect.forkIn(scope), Effect.asVoid);
    return { id, route, tools: allowed(live.disabled), authorize, dispatched };
  });
  return { prepare, list, remove, renew, resolve };
});

export class ConnectionGrants extends Context.Service<
  ConnectionGrants,
  Effect.Success<typeof make>
>()("patchy-desktop/patchy/ConnectionGrants") {}
export const layer = Layer.effect(ConnectionGrants, make);
