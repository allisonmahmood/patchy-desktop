import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, EventId, EnvironmentId, ThreadId } from "@patchy-desktop/contracts";
import * as IdAllocator from "@patchy-desktop/provider-core/server/IdAllocator";
import { McpSchema } from "effect/ai";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServer,
} from "effect/http";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as Config from "../config.ts";
import * as OAuth from "../mcp/McpClientOAuth.ts";
import * as Gateway from "../mcp/McpGateway.ts";
import * as GatewayHttp from "../mcp/McpGatewayHttp.ts";
import { McpInvocationContext, type McpThreadCaller } from "../mcp/McpInvocationContext.ts";
import * as Registry from "../mcp/McpSessionRegistry.ts";
import * as Notices from "../mcp/McpSignInNotices.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as Projections from "../orchestration-v2/ProjectionStore.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import * as Settings from "../serverSettings.ts";
import { assistantPrompt, forgetScheduledTurn } from "./AssistantRegistry.ts";
import { MakeAssistantToolkit } from "./PatchyMakeAssistantTool.ts";
import * as Database from "./AssistantsDatabase.ts";
import { useConnection } from "./ConnectionCli.ts";
import * as Grants from "./ConnectionGrants.ts";
import { workspaceFixture } from "./ScheduleRelay.fixture.ts";

const threadId = ThreadId.make("chat");
const prepareInput = Schema.decodeUnknownSync(Grants.ConnectionAccessInput);

it.effect(
  "offers access only to a conversation, including an ordinary chat between scheduled turns",
  () =>
    Effect.gen(function* () {
      const enabled = Context.getOrUndefined(
        MakeAssistantToolkit.tools.propose_connection_access.annotations,
        McpSchema.EnabledWhen,
      )!;
      const chat = {
        threadId,
        providerSessionId: "session",
        providerInstanceId: liveThreadShell(threadId).providerInstanceId,
      };
      const offered = (thread?: McpThreadCaller) =>
        Effect.sync(() =>
          enabled({
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
          }),
        ).pipe(
          Effect.provideService(McpInvocationContext, {
            thread,
            client: undefined,
            issuedAt: 0,
            environmentId: EnvironmentId.make("local"),
            requestNamespace: "test",
            capabilities: new Set(["orchestration"] as const),
          }),
        );
      assert.isFalse(yield* offered());
      assert.isFalse(yield* offered({ ...chat, subagent: true }));
      yield* assistantPrompt(
        { threadId, id: "scheduled" },
        { driver: "test" },
        { createdBy: "user", scheduledTaskId: "task" },
        "",
      );
      assert.isFalse(yield* offered(chat));
      forgetScheduledTurn(threadId, "scheduled");
      assert.isTrue(yield* offered(chat));
    }),
);

const setup = Effect.gen(function* () {
  const fixture = yield* workspaceFixture;
  fixture.state.requireTeam = false;
  const mail = { name: "mail", transport: { ...fixture.mail.transport, headers: [] } };
  const calendar = { name: "calendar", transport: { ...fixture.calendar.transport, headers: [] } };
  const now = yield* DateTime.now;
  const descriptor = descriptorOf(EnvironmentId.make("local"), "Local");
  const blockedId = ThreadId.make("blocked");
  const stores = EventSink.layer.pipe(
    Layer.provideMerge(Layer.merge(EventStore.layer, Projections.layer)),
    Layer.provideMerge(Sqlite.layerMemory),
  );
  const shared = Layer.mergeAll(
    Notices.layer.pipe(Layer.provideMerge(stores), Layer.provide(IdAllocator.layer)),
    Layer.succeed(ServerEnvironment, {
      getDescriptor: Effect.succeed(descriptor),
      getEnvironmentId: Effect.succeed(descriptor.environmentId),
    }),
    Settings.layerTest({
      mcpGatewayEnabled: true,
      mcpServers: {
        mail: { enabled: true, transport: mail.transport },
        calendar: { enabled: true, transport: calendar.transport },
        local: {
          enabled: true,
          transport: { type: "stdio", command: "example", args: [], env: [] },
        },
      },
    }),
    Gateway.layer.pipe(Layer.provideMerge(OAuth.layer), Layer.provide(ServerSecretStore.layer)),
    Database.layer,
  ).pipe(
    Layer.provideMerge(Config.layerTest(".", { prefix: "patchy-grants-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
  );
  const services = yield* Layer.build(Grants.layer.pipe(Layer.provideMerge(shared)));
  yield* Context.get(services, EventSink.EventSinkV2).write({
    commandId: CommandId.make("seed"),
    events: [
      {
        id: EventId.make("create"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: { ...liveThreadShell(threadId), lastVisitedAt: null },
      },
      {
        id: EventId.make("blocked"),
        type: "thread.created",
        threadId: blockedId,
        occurredAt: now,
        payload: {
          ...liveThreadShell(blockedId),
          toolOverrides: { mcpServers: { mail: false } },
          lastVisitedAt: null,
        },
      },
    ],
  });
  const api = yield* Layer.build(
    HttpRouter.serve(
      GatewayHttp.layer.pipe(
        Layer.provide(Registry.layer),
        Layer.provide(Layer.succeedContext(services)),
      ),
      {
        disableLogger: true,
        disableListenLog: true,
      },
    ).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
  );
  const address = Context.get(api, HttpServer.HttpServer).address;
  if (address._tag === "UnixPathAddress") return yield* Effect.die("Expected TCP");
  const config = Context.get(services, Config.ServerConfig);
  const runtime = config.serverRuntimeStatePath;
  yield* persistServerRuntimeState({
    path: runtime,
    state: yield* makePersistedServerRuntimeState({ config, port: address.port }),
  }).pipe(Effect.provide(services));
  const oauth = Context.get(services, OAuth.McpClientOAuth);
  yield* fixture.signIn(oauth, mail);
  const grants = Context.get(services, Grants.ConnectionGrants);
  const fs = Context.get(services, FileSystem.FileSystem);
  const settings = Context.get(services, Settings.ServerSettingsService);
  const prepare = (server: string, ...tools: string[]) =>
    grants.prepare(threadId, prepareInput({ label: "Inbox", connections: [{ server, tools }] }));
  const toggle = (tool: string, enabled: boolean) =>
    settings.updateSettings({ setConnectionTool: { server: "mail", tool, enabled } });
  const cli = (file: string, tool?: string, json?: string) =>
    useConnection(runtime, file, "mail", tool, json).pipe(Effect.provide(services));
  const client = Context.get(api, HttpClient.HttpClient);
  const send = Effect.fnUntraced(function* (
    token: string,
    body: string,
    headers: Record<string, string> = {},
    method: "GET" | "POST" | "DELETE" = "POST",
  ) {
    const req = HttpClientRequest.make(method)("/mcp/up/mail").pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.setHeaders(headers),
    );
    const res = yield* client.execute(
      method === "POST" ? HttpClientRequest.bodyText(req, body, "application/json") : req,
    );
    return {
      status: res.status,
      text: yield* res.text,
      challenge: res.headers["www-authenticate"],
    };
  });
  return {
    ...fixture,
    grants,
    prepare,
    toggle,
    send,
    oauth,
    mail,
    calendar,
    settings,
    fs,
    cli,
    sql: Context.get(services, Database.AssistantsDatabase).sql,
  };
});

it.live("builds the whole approval from live tools and binds each connection independently", () =>
  Effect.gen(function* () {
    const { prepare, grants, toggle, signIn, oauth, calendar, mail, settings, fs, sql, base } =
      yield* setup;
    assert.throws(() =>
      prepareInput({ label: "a\nb", connections: [{ server: "mail", tools: ["a"] }] }),
    );
    for (const [server, tool] of [
      ["local", "read"],
      ["calendar", "get_event"],
      ["mail", "absent"],
    ] as const)
      assert.isTrue(yield* Effect.isFailure(prepare(server, tool)));
    yield* toggle("send_message", false);
    assert.isTrue(yield* Effect.isFailure(prepare("mail", "send_message")));
    yield* signIn(oauth, calendar);
    const input = prepareInput({
      label: "Inbox",
      connections: [
        { server: "mail", tools: ["search_threads", "unknown"] },
        { server: "calendar", tools: ["get_event"] },
      ],
    });
    assert.isTrue(yield* Effect.isFailure(grants.prepare(ThreadId.make("blocked"), input)));
    const proposal = yield* grants.prepare(threadId, input);
    assert.equal(proposal.card.connections[0]?.origin, base);
    assert.deepEqual(
      proposal.card.connections[0]?.tools.map((t) => t.changes),
      [false, true],
    );
    yield* toggle("unknown", false);
    assert.isTrue(yield* Effect.isFailure(proposal.onCreate));
    yield* toggle("unknown", true);
    const [{ id, tokenFile }] = yield* (yield* grants.prepare(threadId, input)).onCreate;
    const token = yield* fs.readFileString(tokenFile);
    assert.equal((yield* fs.stat(tokenFile)).mode & 0o777, 0o600);
    const [row] = yield* sql<{
      token_hash: string;
      connections: string;
    }>`SELECT token_hash, connections FROM connection_grants`;
    assert.match(row!.token_hash, /^[0-9a-f]{64}$/);
    assert.notInclude(JSON.stringify(row), token);
    assert.notInclude(row!.connections, base);
    assert.lengthOf(yield* grants.list(), 2);
    yield* oauth.signOut(mail);
    assert.equal((yield* grants.list())[0]?.state, "signed-out");
    yield* signIn(oauth, mail);
    const [changed, other] = yield* grants.list();
    assert.equal(changed?.state, "changed");
    assert.equal(other?.state, "active");
    yield* grants.renew({ id, server: "mail", binding: changed!.renewal! });
    assert.equal((yield* grants.list())[0]?.state, "active");
    yield* settings.updateSettings({
      mcpServers: { mail: { enabled: true, transport: calendar.transport } },
    });
    const [replaced] = yield* grants.list();
    assert.equal(replaced?.state, "changed");
    assert.isNull(replaced?.renewal);
    yield* settings.updateSettings({ mcpServers: { mail: null } });
    assert.equal((yield* grants.list())[0]?.state, "removed");
    yield* grants.remove(id);
    assert.isFalse(yield* fs.exists(tokenFile));
    assert.deepEqual(yield* grants.list(), []);
    assert.equal(yield* grants.resolve(token, "calendar", true), "revoked");
  }).pipe(Effect.scoped),
);

const rpc = (method: string, name?: string) =>
  JSON.stringify({ jsonrpc: "2.0", id: 10, method, params: { name, arguments: {} } });

it.live("restricts the real gateway and one-shot CLI even after sign-in changes", () =>
  Effect.gen(function* () {
    const { prepare, send, fs, cli, calls, grants, oauth, mail, signIn, toggle } = yield* setup;
    const [{ tokenFile }] = yield* (yield* prepare("mail", "search_threads")).onCreate;
    const token = yield* fs.readFileString(tokenFile);
    assert.equal(yield* grants.resolve(token, "calendar", true), "denied");
    const unknown = yield* send("pd_connection_unknown", rpc("ping"));
    assert.equal(unknown.status, 401);
    assert.equal(unknown.challenge, 'Bearer error="invalid_token"');
    assert.equal(
      (yield* send(token, rpc("initialize"), { forwarded: "for=127.0.0.1" })).status,
      403,
    );
    assert.equal(
      (yield* send(token, rpc("tools/call", "search_threads"), { "mcp-name": "send_message" }))
        .status,
      400,
    );
    assert.isNull((yield* grants.list())[0]?.lastUsedAt);
    const listing = yield* cli(tokenFile);
    assert.equal(listing.code, 0);
    assert.include(JSON.stringify(listing.output), "search_threads");
    assert.notInclude(JSON.stringify(listing.output), "send_message");
    assert.equal((yield* cli(tokenFile, "search_threads", '{"query":"offers"}')).code, 0);
    assert.deepEqual(calls, [{ name: "search_threads", args: { query: "offers" } }]);
    assert.isString((yield* grants.list())[0]?.lastUsedAt);
    const post = (body: string) => send(token, body);
    assert.include((yield* post(rpc("tools/call", "send_message"))).text, "send_message");
    assert.include((yield* post(rpc("resources/read"))).text, "resources/read");
    assert.include((yield* post('{"jsonrpc":"2.0","id":10,"result":{}}')).text, "without a method");
    assert.equal((yield* post("[" + rpc("ping") + "]")).status, 400);
    assert.equal(
      (yield* post('{"jsonrpc":"2.0","id":1,"method":"ping","method":"ping"}')).status,
      400,
    );
    assert.equal((yield* send(token, "", {}, "GET")).status, 405);
    assert.equal((yield* send(token, "", { "mcp-session-id": "foreign" }, "DELETE")).status, 404);
    for (const header of ["origin", "cf-ray", "forwarded", "x-forwarded-host", "x-forwarded-for"]) {
      const result = yield* send(token, rpc("ping"), { [header]: "127.0.0.1" });
      assert.equal(result.status, 403);
      assert.include(result.text, "local process");
    }
    yield* toggle("search_threads", false);
    assert.deepEqual((yield* cli(tokenFile)).output, { tools: [] });
    assert.equal((yield* cli(tokenFile, "search_threads")).code, 1);
    assert.lengthOf(calls, 1);
    yield* oauth.signOut(mail);
    assert.include((yield* post(rpc("initialize"))).text, "mcp_sign_in_required");
    yield* signIn(oauth, mail);
    assert.include((yield* post(rpc("initialize"))).text, "connection_access_needs_approval");
  }).pipe(Effect.scoped),
);

it.live(
  "revoking a dispatched change before headers returns an unknown outcome and never retries",
  () =>
    Effect.gen(function* () {
      const { prepare, send, fs, cli, calls, grants, state } = yield* setup;
      const [{ id, tokenFile }] = yield* (yield* prepare("mail", "send_message")).onCreate;
      const token = yield* fs.readFileString(tokenFile);
      state.pending = true;
      const arrived = Promise.withResolvers<void>();
      state.onCall = () => arrived.resolve();
      const writing = yield* Effect.forkChild(cli(tokenFile, "send_message"));
      yield* Effect.promise(() => arrived.promise).pipe(Effect.timeout("3 seconds"));
      yield* grants.remove(id);
      const lost = yield* Fiber.join(writing);
      assert.equal(lost.code, 3);
      assert.include(JSON.stringify(lost.output), "outcome_unknown");
      assert.include(JSON.stringify(lost.output), "may already have happened");
      assert.lengthOf(calls, 1);
      const revoked = yield* send(token, rpc("initialize"));
      assert.equal(revoked.status, 403);
      assert.isUndefined(revoked.challenge);
      assert.include(revoked.text, "connection_access_revoked");
    }).pipe(Effect.scoped),
);

it.live("a lost response after a change is distinct from a failed read", () =>
  Effect.gen(function* () {
    const { prepare, cli, state, calls } = yield* setup;
    const [{ tokenFile }] = yield* (yield* prepare("mail", "send_message", "search_threads"))
      .onCreate;
    state.disconnect = true;
    const lost = yield* cli(tokenFile, "send_message");
    assert.equal(lost.code, 3);
    assert.include(JSON.stringify(lost.output), "outcome_unknown");
    assert.equal((yield* cli(tokenFile, "search_threads")).code, 1);
    assert.deepEqual(
      calls.map((c) => c.name),
      ["send_message", "search_threads"],
    );
  }).pipe(Effect.scoped),
);
