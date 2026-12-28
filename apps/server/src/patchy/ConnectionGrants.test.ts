import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, EventId, EnvironmentId, ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, ServerSettingsError } from "@patchy-desktop/contracts/settings";
import * as IdAllocator from "@patchy-desktop/provider-core/server/IdAllocator";
import * as McpSchema from "effect/ai/McpSchema";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as Config from "../config.ts";
import * as OAuth from "../mcp/McpClientOAuth.ts";
import * as Gateway from "../mcp/McpGateway.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as WorkspaceFiles from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { KnownWorkspaces } from "../workspace/KnownWorkspaces.ts";
import { routeFor } from "./PatchyForward.ts";
import * as GatewayHttp from "../mcp/McpGatewayHttp.ts";
import { McpInvocationContext, type McpThreadCaller } from "../mcp/McpInvocationContext.ts";
import { agentTools } from "../mcp/resolveAgentTools.ts";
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
import { confirmation, workspaceFixture } from "./ScheduleRelay.fixture.ts";

const threadId = ThreadId.make("chat");
const prepareInput = Schema.decodeUnknownSync(Grants.ConnectionAccessInput);

it.effect(
  "offers access only to a conversation, including an ordinary chat between scheduled turns",
  () =>
    Effect.gen(function* () {
      const enabled = Context.getOrUndefined(
        MakeAssistantToolkit.tools.propose_connection_access.annotations,
        McpSchema.EnabledWhen,
      );
      if (!enabled) return assert.fail("Expected a conversation-only tool");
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
  const { mail, calendar } = fixture;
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
  const core = yield* Layer.build(shared);
  const oauth = Context.get(core, OAuth.McpClientOAuth);
  const settings = Context.get(core, Settings.ServerSettingsService);
  const hook = {
    onIdentity: (): Effect.Effect<void> => Effect.void,
    onSettings: (): Effect.Effect<void, ServerSettingsError> => Effect.void,
  };
  const makeGrants = Grants.layer.pipe(
    Layer.provide(
      Layer.succeedContext(
        core.pipe(
          Context.add(OAuth.McpClientOAuth, {
            ...oauth,
            grantId: (server) => oauth.grantId(server).pipe(Effect.tap(() => hook.onIdentity())),
          }),
          Context.add(Settings.ServerSettingsService, {
            ...settings,
            getSettings: Effect.suspend(() => hook.onSettings()).pipe(
              Effect.andThen(settings.getSettings),
            ),
          }),
        ),
      ),
    ),
  );
  const restart = Effect.gen(function* () {
    const layer = yield* Layer.build(Layer.fresh(makeGrants));
    const grants = Context.get(layer, Grants.ConnectionGrants);
    const services = Context.merge(core, layer);
    const forward = Layer.unwrap(
      Effect.map(Registry.McpSessionRegistry, (registry) =>
        routeFor({
          resolve: registry.resolve,
          routeOf: () => Effect.die("unexpected route"),
          authorityOf: () => Effect.die("unexpected account"),
          account: {
            doorUrl: Effect.undefined,
            forward: () => Effect.die("unexpected call"),
            noteToolResult: () => Effect.void,
          },
        }),
      ),
    );
    const api = yield* Layer.build(
      HttpRouter.serve(
        Layer.mergeAll(GatewayHttp.layer, McpHttpServer.layerMcpTransport(Layer.empty), forward),
        { disableLogger: true, disableListenLog: true },
      ).pipe(
        Layer.provideMerge(Registry.layer),
        Layer.provide(Layer.succeedContext(services)),
        Layer.provideMerge(NodeHttpServer.layerTest),
      ),
    );
    return { grants, api, services, client: Context.get(api, HttpClient.HttpClient) };
  });
  const { services, grants, api, client } = yield* restart;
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
  const address = Context.get(api, HttpServer.HttpServer).address;
  if (address._tag === "UnixPathAddress") return yield* Effect.die("Expected TCP");
  const config = Context.get(services, Config.ServerConfig);
  const runtime = config.serverRuntimeStatePath;
  yield* persistServerRuntimeState({
    path: runtime,
    state: yield* makePersistedServerRuntimeState({ config, port: address.port }),
  }).pipe(Effect.provide(services));
  yield* fixture.signIn(oauth, mail);
  const fs = Context.get(services, FileSystem.FileSystem);
  const prepare = (server: string, ...tools: string[]) =>
    grants.prepare(threadId, prepareInput({ label: "Inbox", connections: [{ server, tools }] }));
  const toggle = (tool: string, enabled: boolean) =>
    settings.updateSettings({ setConnectionTool: { server: "mail", tool, enabled } });
  const cli = (
    file: string,
    tool?: string,
    json?: string,
    timeoutSeconds?: number,
    answer?: string,
  ) =>
    useConnection(runtime, file, "mail", tool, json, timeoutSeconds, answer).pipe(
      Effect.provide(services),
    );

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
      notSent: res.headers["x-patchy-not-sent"],
    };
  });
  return {
    ...fixture,
    restart,
    hook,
    gateway: Context.get(services, Gateway.McpGateway),
    policyChanged: Context.get(services, Gateway.McpGateway)
      .policyChanged(DEFAULT_SERVER_SETTINGS)
      .pipe(Effect.provide(services)),
    registry: Context.get(api, Registry.McpSessionRegistry),
    client,
    config,
    services,
    grants,
    prepare,
    toggle,
    send,
    oauth,
    mail,
    calendar,
    settings,
    disconnect: settings.updateSettings({
      mcpServers: { mail: { enabled: false, transport: mail.transport } },
    }),
    fs,
    cli,
    sql: Context.get(services, Database.AssistantsDatabase).sql,
  };
});

it.live("builds the whole approval from live tools and binds each connection independently", () =>
  Effect.gen(function* () {
    const {
      prepare,
      grants,
      toggle,
      signIn,
      oauth,
      calendar,
      mail,
      settings,
      fs,
      sql,
      base,
      state,
    } = yield* setup;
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
    if (!row) return assert.fail("Missing grant");
    assert.match(row.token_hash, /^[0-9a-f]{64}$/);
    assert.notInclude(JSON.stringify(row), token);
    assert.notInclude(row.connections, base);
    assert.lengthOf(yield* grants.list(), 2);
    yield* oauth.signOut(mail);
    assert.equal((yield* grants.list())[0]?.state, "signed-out");
    yield* signIn(oauth, mail);
    const [changed, other] = yield* grants.list();
    assert.equal(changed?.state, "changed");
    assert.equal(other?.state, "active");
    const pending = yield* grants.resolve(token, "calendar", true);
    if (!pending || typeof pending === "string") return assert.fail("Expected calendar access");
    if (!changed?.renewal) return assert.fail("Expected renewal");
    const renew = grants.renew({ id, server: "mail", binding: changed.renewal });
    assert.isTrue(yield* Effect.isFailure(grants.renew({ id, server: "mail", binding: "old" })));
    state.readOnly = false;
    assert.isTrue(yield* Effect.isFailure(renew));
    state.readOnly = true;
    state.missing = true;
    assert.isTrue(yield* Effect.isFailure(renew));
    state.missing = false;
    yield* toggle("search_threads", false);
    yield* renew;
    assert.deepEqual(yield* pending.authorize, [{ name: "get_event", changes: false }]);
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

it.live("records only tool calls on the connection used in a shared grant", () =>
  Effect.gen(function* () {
    const { grants, cli, signIn, oauth, calendar } = yield* setup;
    yield* signIn(oauth, calendar);
    const input = prepareInput({
      label: "Inbox",
      connections: [
        { server: "mail", tools: ["search_threads"] },
        { server: "calendar", tools: ["get_event"] },
      ],
    });
    const [{ tokenFile }] = yield* (yield* grants.prepare(threadId, input)).onCreate;
    assert.equal((yield* cli(tokenFile)).code, 0);
    assert.deepEqual(
      (yield* grants.list()).map((row) => row.lastUsedAt),
      [null, null],
    );
    assert.equal((yield* cli(tokenFile, "search_threads", '{"query":"offers"}')).code, 0);
    const [mail, events] = yield* grants.list();
    assert.equal(mail?.server, "mail");
    assert.isString(mail?.lastUsedAt);
    assert.equal(events?.server, "calendar");
    assert.isNull(events?.lastUsedAt);
  }).pipe(Effect.scoped),
);

const tasksRequest = (name: string) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "tools/call",
    id: 11,
    params: {
      name,
      _meta: {
        "io.modelcontextprotocol/clientCapabilities": {
          extensions: { "io.modelcontextprotocol/tasks": {} },
        },
      },
    },
  });

const assertUnknown = (response: { status: number; text: string; notSent: string | undefined }) => {
  assert.equal(response.status, 200);
  assert.isUndefined(response.notSent);
  assert.deepInclude(JSON.parse(response.text).result, {
    isError: true,
    structuredContent: { error: "outcome_unknown" },
  });
};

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
    const task = yield* post(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "search_threads", task: {} },
      }),
    );
    assert.include(task.text, "params.task");
    const extension = tasksRequest("search_threads");
    assert.include((yield* post(extension)).text, "tasks extension");
    for (const body of [
      extension.replace("extensions", "Extensions"),
      extension
        .replace("tools/call", "server/discover")
        .replace("clientCapabilities", "ClientCapabilities"),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 12,
        method: "initialize",
        params: { capabilities: { extensions: { "io.modelcontextprotocol/tasks": {} } } },
      }),
    ]) {
      const refusal = yield* post(body);
      assert.equal(refusal.notSent, "1");
      assert.include(refusal.text, "tasks extension");
    }
    for (const body of [
      '{"method":"tools/call","params":{"name":"search_threads","Name":"send_message"}}',
      '{"method":"ping","Method":"tools/call","params":{"name":"send_message"}}',
      '{"method":"tools/call","params":{"name":"search_threads","Task":{}}}',
      '{"method":"tools/call","params":{"name":"search_threads"},"Params":{"name":"send_message"}}',
    ]) {
      const invalid = yield* post('{"jsonrpc":"2.0","id":1,' + body.slice(1));
      assert.equal(invalid.status, 400);
      assert.equal(invalid.notSent, "1");
    }
    assert.equal((yield* post(rpc("initialize"))).status, 200);
    const end = send(token, "", { "mcp-session-id": "fixture-session" }, "DELETE");
    assert.equal((yield* end).status, 200);
    assert.equal((yield* end).status, 404);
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
      const { prepare, send, fs, calls, grants, state } = yield* setup;
      state.stateless = true;
      const [{ id, tokenFile }] = yield* (yield* prepare("mail", "send_message")).onCreate;
      const token = yield* fs.readFileString(tokenFile);
      state.pending = true;
      const arrived = Promise.withResolvers<void>();
      state.onCall = () => arrived.resolve();
      const writing = yield* Effect.forkChild(send(token, rpc("tools/call", "send_message")));
      yield* Effect.promise(() => arrived.promise).pipe(Effect.timeout("3 seconds"));
      yield* grants.remove(id);
      const lost = yield* Fiber.join(writing);
      assertUnknown(lost);
      assert.include(lost.text, "may already have happened");
      assert.lengthOf(calls, 1);
      const revoked = yield* send(token, rpc("initialize"));
      assert.equal(revoked.status, 403);
      assert.isUndefined(revoked.challenge);
      assert.include(revoked.text, "connection_access_revoked");
    }).pipe(Effect.scoped),
);

it.live("a lost response after any dispatched call is unknown", () =>
  Effect.gen(function* () {
    const { prepare, cli, state, calls, fs, send } = yield* setup;
    state.stateless = true;
    const [{ tokenFile }] = yield* (yield* prepare("mail", "send_message", "search_threads"))
      .onCreate;
    state.disconnect = true;
    assertUnknown(
      yield* send(yield* fs.readFileString(tokenFile), rpc("tools/call", "send_message")),
    );
    const lost = yield* cli(tokenFile, "send_message");
    assert.equal(lost.code, 3);
    assert.include(JSON.stringify(lost.output), "outcome_unknown");
    assert.equal((yield* cli(tokenFile, "search_threads")).code, 3);
    assert.deepEqual(
      calls.map((c) => c.name),
      ["send_message", "send_message", "search_threads"],
    );
  }).pipe(Effect.scoped),
);

it.live("protects the real key from file reads and both other MCP endpoints across restarts", () =>
  Effect.gen(function* () {
    const { prepare, fs, config, services, restart, grants, client } = yield* setup;
    const [{ id, tokenFile }] = yield* (yield* prepare("mail", "search_threads")).onCreate;
    const token = yield* fs.readFileString(tokenFile);
    const files = yield* WorkspaceFiles.make.pipe(
      Effect.provide(
        Layer.merge(
          WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer)),
          WorkspacePaths.layer,
        ),
      ),
      Effect.provideService(KnownWorkspaces, {
        contains: () => Effect.succeed(true),
        assertContains: () => Effect.void,
      }),
      Effect.provide(services),
    );
    const rejected = yield* Effect.flip(
      files.readFile({ cwd: config.baseDir, relativePath: tokenFile }),
    );
    assert.instanceOf(rejected, WorkspacePaths.WorkspacePathOutsideRootError);
    assert.isTrue(yield* Effect.isFailure(grants.remove("../not-a-grant")));
    const init = (path: string) =>
      HttpClientRequest.post(path).pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
        HttpClientRequest.bodyText(rpc("initialize"), "application/json"),
      );
    for (const path of ["/mcp", "/patchy/mcp"])
      assert.equal((yield* client.execute(init(path))).status, 401);
    const next = yield* restart;
    assert.equal((yield* next.client.execute(init("/mcp/up/mail"))).status, 200);
    yield* next.grants.remove(id);
    const restarted = yield* restart;
    const response = yield* restarted.client.execute(init("/mcp/up/mail"));
    assert.equal(response.status, 403);
    assert.include(yield* response.text, "connection_access_revoked");
  }).pipe(Effect.scoped),
);

it.live(
  "rechecks switches after a paused identity lookup, including after a single 401 refresh",
  () =>
    Effect.gen(function* () {
      const { state, prepare, send, hook, fs, toggle, grants, calls } = yield* setup;
      state.stateless = true;
      const [{ tokenFile }] = yield* (yield* prepare("mail", "send_message")).onCreate;
      const token = yield* fs.readFileString(tokenFile);
      const call = send(token, rpc("tools/call", "send_message"));
      const switchDuring = Effect.fnUntraced(function* (lookup: number) {
        const paused = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        hook.onIdentity = () =>
          --lookup === 0
            ? Effect.promise(() => {
                paused.resolve();
                return resume.promise;
              })
            : Effect.void;
        const response = yield* Effect.forkChild(call);
        yield* Effect.promise(() => paused.promise).pipe(Effect.timeout("3 seconds"));
        yield* toggle("send_message", false);
        resume.resolve();
        const refused = yield* Fiber.join(response);
        assert.include(refused.text, "does not allow send_message");
        yield* toggle("send_message", true);
      });
      yield* switchDuring(2);
      assert.equal(state.attempts, 0);
      assert.isNull((yield* grants.list())[0]?.lastUsedAt);
      state.rejectOnce = true;
      yield* switchDuring(3);
      assert.equal(state.attempts, 1);
      assert.isEmpty(calls);
      state.rejectOnce = true;
      assert.equal((yield* call).status, 200);
      assert.equal(state.attempts, 3);
      assert.equal(state.refreshes, 2);
      assert.lengthOf(calls, 1);
    }).pipe(Effect.scoped),
);

it.live("reports an unreadable grant as unavailable without challenging the key", () =>
  Effect.gen(function* () {
    const { prepare, send, fs, sql, grants, cli } = yield* setup;
    const [{ id, tokenFile }] = yield* (yield* prepare("mail", "search_threads")).onCreate;
    const token = yield* fs.readFileString(tokenFile);
    yield* (yield* prepare("mail", "send_message")).onCreate;
    yield* sql`UPDATE connection_grants SET connections = 'bad' WHERE id = ${id}`;
    const response = yield* send(token, rpc("initialize"));
    assert.equal(response.status, 503);
    assert.include(response.text, "connection_access_unavailable");
    assert.isUndefined(response.challenge);
    assert.equal(response.notSent, "1");
    assert.equal((yield* cli(tokenFile, "search_threads")).code, 1);
    const rows = yield* grants.list();
    assert.equal(rows.find((r) => r.id === id)?.state, "changed");
    assert.equal(rows.find((r) => r.id !== id)?.state, "active");
    yield* grants.remove(id);
    assert.lengthOf(yield* grants.list(), 1);
    assert.isFalse(yield* fs.exists(tokenFile));
  }).pipe(Effect.scoped),
);

const settingsUnavailable = Effect.fail(
  new ServerSettingsError({
    settingsPath: "<memory>",
    operation: "normalize",
    cause: "unavailable",
  }),
);

it.live("ends a pending change if access stays uncertain after a policy signal", () =>
  Effect.gen(function* () {
    const { prepare, state, fs, send, hook, policyChanged } = yield* setup;
    state.stateless = true;
    const [{ tokenFile }] = yield* (yield* prepare("mail", "send_message")).onCreate;
    const token = yield* fs.readFileString(tokenFile);
    state.pending = true;
    const arrived = Promise.withResolvers<void>();
    state.onCall = () => arrived.resolve();
    const response = yield* Effect.forkChild(send(token, rpc("tools/call", "send_message")));
    yield* Effect.promise(() => arrived.promise).pipe(Effect.timeout("3 seconds"));
    let checks = 0;
    hook.onSettings = () => {
      checks++;
      return settingsUnavailable;
    };
    yield* policyChanged;
    assertUnknown(yield* Fiber.join(response).pipe(Effect.timeout("3 seconds")));
    assert.equal(checks, 3);
  }).pipe(Effect.scoped),
);

it.live("ignores unrelated settings and stays armed for a later disconnect", () =>
  Effect.gen(function* () {
    const { prepare, state, fs, send, hook, settings, disconnect, policyChanged } = yield* setup;
    state.stateless = true;
    const [{ tokenFile }] = yield* (yield* prepare("mail", "send_message")).onCreate;
    const token = yield* fs.readFileString(tokenFile);
    state.pending = true;
    for (const finish of [true, false]) {
      const arrived = Promise.withResolvers<void>();
      const checked = Promise.withResolvers<void>();
      state.onCall = () => arrived.resolve();
      const response = yield* Effect.forkChild(send(token, rpc("tools/call", "send_message")));
      yield* Effect.promise(() => arrived.promise).pipe(Effect.timeout("3 seconds"));
      const failed = Promise.withResolvers<void>();
      hook.onSettings = () => {
        hook.onSettings = () => Effect.void;
        failed.resolve();
        return settingsUnavailable;
      };
      yield* policyChanged;
      yield* Effect.promise(() => failed.promise).pipe(Effect.timeout("3 seconds"));
      hook.onIdentity = () => Effect.sync(() => checked.resolve());
      yield* settings.updateSettings({ threadGroupsEnabled: finish });
      yield* Effect.promise(() => checked.promise).pipe(Effect.timeout("3 seconds"));
      if (finish) {
        state.finish();
        assert.include((yield* Fiber.join(response)).text, "ok");
      } else {
        yield* disconnect;
        assertUnknown(yield* Fiber.join(response).pipe(Effect.timeout("3 seconds")));
      }
    }
  }).pipe(Effect.scoped),
);

it.live(
  "negotiates stateless discovery, rejects imprecise numbers and preserves gateway refusals",
  () =>
    Effect.gen(function* () {
      const { state, prepare, cli, calls, grants, settings, disconnect, mail, fs, send } =
        yield* setup;
      state.stateless = true;
      const [{ tokenFile }] = yield* (yield* prepare("mail", "search_threads")).onCreate;
      const token = yield* fs.readFileString(tokenFile);
      const rounded = yield* cli(tokenFile, "search_threads", '{"id":9007199254740993}');
      assert.equal(rounded.code, 1);
      assert.include(JSON.stringify(rounded.output), "precision");
      assert.isNull((yield* grants.list())[0]?.lastUsedAt);
      assert.equal((yield* cli(tokenFile)).code, 0);
      assert.equal((yield* cli(tokenFile, "search_threads", '{"id":"9007199254740993"}')).code, 0);
      assert.deepEqual(calls, [{ name: "search_threads", args: { id: "9007199254740993" } }]);
      yield* disconnect;
      assert.include(JSON.stringify((yield* cli(tokenFile)).output), "connection_access_paused");
      yield* settings.updateSettings({
        mcpServers: {
          mail: {
            enabled: true,
            transport: {
              ...mail.transport,
              url: "${MISSING_GRANT_TEST_URL:-" + mail.transport.url + "}",
            },
          },
        },
      });
      assert.include((yield* Effect.flip(prepare("mail", "search_threads"))).message, "variable");
      assert.include(
        (yield* send(token, rpc("initialize"))).text,
        "connection_access_needs_approval",
      );
      yield* settings.updateSettings({ mcpServers: { mail: null } });
      assert.include(JSON.stringify((yield* cli(tokenFile)).output), "connection_removed");
    }).pipe(Effect.scoped),
);

it.live(
  "distinguishes streamed results and JSON-RPC errors from incomplete streams and HTTP failures",
  () =>
    Effect.gen(function* () {
      const { state, prepare, cli } = yield* setup;
      const [{ tokenFile }] = yield* (yield* prepare("mail", "send_message")).onCreate;
      const call = cli(tokenFile, "send_message");
      state.stream = true;
      assert.equal((yield* call).code, 0);
      state.truncate = true;
      const ended = yield* call;
      assert.equal(ended.code, 3);
      assert.include(JSON.stringify(ended.output), "outcome_unknown");
      state.rpcError = true;
      const invalid = yield* call;
      assert.equal(invalid.code, 1);
      assert.include(JSON.stringify(invalid.output), "Invalid arguments");
      state.httpStatus = 502;
      assert.equal((yield* call).code, 3);
      assert.equal(state.attempts, 4);
    }).pipe(Effect.scoped),
);

it.live.each([false, true])("blocks sign-out during dispatch (after 401: %s)", (retry) =>
  Effect.gen(function* () {
    const { state, prepare, send, hook, fs, oauth, gateway, mail, calls } = yield* setup;
    state.stateless = true;
    const [{ tokenFile }] = yield* (yield* prepare("mail", "send_message")).onCreate;
    const token = yield* fs.readFileString(tokenFile);
    state.rejectOnce = retry;
    let checks = retry ? 3 : 2;
    hook.onIdentity = () =>
      --checks === 0
        ? oauth.signOut(mail).pipe(Effect.orDie, Effect.andThen(gateway.serverChanged("mail")))
        : Effect.void;
    const response = yield* send(token, rpc("tools/call", "send_message"));
    assert.include(response.text, "mcp_sign_in_required");
    assert.equal(response.notSent, retry ? undefined : "1");
    assert.equal(state.attempts, retry ? 1 : 0);
    assert.isEmpty(calls);
  }).pipe(Effect.scoped),
);

it.live("stops after three unstable authorization checks without dispatching", () =>
  Effect.gen(function* () {
    const { state, prepare, send, hook, fs, policyChanged } = yield* setup;
    state.stateless = true;
    const [{ tokenFile }] = yield* (yield* prepare("mail", "send_message")).onCreate;
    hook.onIdentity = () => policyChanged;
    const response = yield* send(
      yield* fs.readFileString(tokenFile),
      rpc("tools/call", "send_message"),
    ).pipe(Effect.timeout("3 seconds"));
    assert.equal(response.status, 503);
    assert.include(response.text, "connection_access_unavailable");
    assert.equal(response.notSent, "1");
    assert.equal(state.attempts, 0);
  }).pipe(Effect.scoped),
);

it.live.each(["grant", "session"])(
  "keeps caller protocol headers and configured tenant for a %s",
  (caller) =>
    Effect.gen(function* () {
      const { state, mail, settings, signIn, oauth, prepare, send, fs, gateway, registry } =
        yield* setup;
      const perMessage = {
        "mcp-session-id": state.session,
        "mcp-method": "tools/call",
        "mcp-name": "search_threads",
      };
      const protocol = { "mcp-protocol-version": "2025-11-25", ...perMessage };
      const transport = {
        ...mail.transport,
        headers: [
          ...mail.transport.headers,
          { name: "Mcp-Tenant", value: "fixed", sensitive: false },
          ...Object.keys(protocol).map((name) => ({ name, value: "wrong", sensitive: false })),
        ],
      };
      yield* settings.updateSettings({ mcpServers: { mail: { enabled: true, transport } } });
      yield* signIn(oauth, { ...mail, transport });
      let token: string;
      if (caller === "grant") {
        const [{ tokenFile }] = yield* (yield* prepare("mail", "search_threads")).onCreate;
        const expected = { "mcp-protocol-version": "2025-11-25", "mcp-tenant": "fixed" };
        assert.deepEqual(state.initializations, [expected, expected]);
        token = yield* fs.readFileString(tokenFile);
      } else {
        const providerInstanceId = liveThreadShell(threadId).providerInstanceId;
        const { config } = yield* registry.issue({ threadId, providerInstanceId });
        yield* gateway.route({
          ...config,
          enabled: true,
          credentialId: config.providerSessionId,
          tools: agentTools([{ ...mail, transport }], []),
        });
        token = config.authorizationHeader.slice("Bearer ".length);
      }
      assert.equal((yield* send(token, rpc("initialize"))).status, 200);
      const response = yield* send(token, rpc("tools/call", "search_threads"), {
        ...protocol,
        "mcp-tenant": "other",
      });
      assert.equal(response.status, 200);
      assert.deepEqual(state.routing, { ...protocol, "mcp-tenant": "fixed" });
      // A request with no version still gets the configured one, as on main.
      const bare = yield* send(token, rpc("tools/call", "search_threads"), perMessage);
      assert.equal(bare.status, 200);
      assert.equal(state.routing["mcp-protocol-version"], "wrong");
    }).pipe(Effect.scoped),
);

it.live("distinguishes upstream errors after a change from Desktop refusing to send", () =>
  Effect.gen(function* () {
    const { state, prepare, cli, hook, sql, calls } = yield* setup;
    const [{ tokenFile }] = yield* (yield* prepare("mail", "send_message")).onCreate;
    const call = cli(tokenFile, "send_message");
    for (const status of [409, 500]) {
      state.changeStatus = status;
      const response = yield* call;
      assert.equal(response.code, 3);
      assert.include(JSON.stringify(response.output), "outcome_unknown");
    }
    state.changeStatus = 200;
    const large = yield* cli(
      tokenFile,
      "send_message",
      JSON.stringify({ body: "x".repeat(8 * 1024 * 1024) }),
    );
    assert.equal(large.code, 1);
    assert.include(JSON.stringify(large.output), "413");
    // Make the row unreadable between resolving the call and authorizing its first send.
    let listed = false;
    state.onList = () => {
      listed = true;
    };
    hook.onIdentity = () =>
      listed
        ? sql`UPDATE connection_grants SET connections = 'bad'`.pipe(Effect.orDie, Effect.asVoid)
        : Effect.void;
    const failure = yield* call;
    assert.equal(failure.code, 1);
    assert.include(JSON.stringify(failure.output), "connection_access_unavailable");
    assert.lengthOf(calls, 2);
  }).pipe(Effect.scoped),
);

it.live("a turned down sign-in is a definite failure on discovery and on a call", () =>
  Effect.gen(function* () {
    const { state, prepare, cli } = yield* setup;
    const [{ tokenFile }] = yield* (yield* prepare("mail", "send_message")).onCreate;
    const reason = {
      error: "mcp_sign_in_required",
      message: "Sign in to mail in Patchy, then try again.",
    };
    state.rejectMethod = "initialize";
    assert.deepEqual(yield* cli(tokenFile), { code: 1, output: reason });
    state.rejectMethod = "tools/call";
    assert.deepEqual(yield* cli(tokenFile, "send_message"), { code: 1, output: reason });
  }).pipe(Effect.scoped),
);

it.live("reports a completed call with unsafe result numbers separately from a deadline", () =>
  Effect.gen(function* () {
    const { state, prepare, cli, calls } = yield* setup;
    const [{ tokenFile }] = yield* (yield* prepare("mail", "send_message")).onCreate;
    state.largeId = true;
    for (const stream of [false, true]) {
      state.stream = stream;
      const result = yield* cli(tokenFile, "send_message");
      assert.equal(result.code, 4);
      assert.include(JSON.stringify(result.output), "Do not retry");
      assert.notInclude(JSON.stringify(result.output), "9007199254740992");
    }
    state.toolError = true;
    const failed = yield* cli(tokenFile, "send_message");
    assert.equal(failed.code, 1);
    assert.include(JSON.stringify(failed.output), "tool reported an error");
    state.unknownError = true;
    const unknown = yield* cli(tokenFile, "send_message");
    assert.equal(unknown.code, 3);
    assert.include(JSON.stringify(unknown.output), "outcome_unknown");
    state.largeId = false;
    state.stream = false;
    state.pending = true;
    const result = yield* cli(tokenFile, "send_message", "{}", 1);
    assert.equal(result.code, 3);
    assert.lengthOf(calls, 5);
  }).pipe(Effect.scoped),
);

const answersInput = prepareInput({
  label: "Inbox",
  connections: [{ server: "mail", tools: ["send_message"], answers: ["send_message"] }],
});
const Question = Schema.Struct({
  error: Schema.Literal("confirmation_required"),
  inputRequests: Schema.Unknown,
  requestState: Schema.String,
});
const readQuestion = Schema.decodeUnknownSync(Question);
const allowOnce = { action: "accept", content: { approval_choice: "ALLOW_ONCE" } };
const answerWith = (requestState: string, approval_choice: object = allowOnce) =>
  JSON.stringify({ requestState, inputResponses: { approval_choice } });

// Google answers the older handshake too. Its confirmations need the newer protocol either way.
it.live.each([true, false])(
  "returns the server's question and runs once with the person's answer (stateless: %s)",
  (stateless) =>
    Effect.gen(function* () {
      const { grants, cli, state, calls, signIn, oauth, mail } = yield* setup;
      state.stateless = stateless;
      state.confirm = true;
      const proposal = yield* grants.prepare(threadId, answersInput);
      assert.isTrue(proposal.card.connections[0]?.tools[0]?.answers);
      const [{ id, tokenFile }] = yield* proposal.onCreate;
      const args = '{"to":"dana@example.com"}';
      const asked = yield* cli(tokenFile, "send_message", args);
      assert.equal(asked.code, 5);
      const { inputRequests, requestState } = readQuestion(asked.output);
      assert.deepEqual(inputRequests, confirmation);
      assert.isEmpty(calls);
      const answer = answerWith(requestState);
      // Allow again, after a new sign-in, keeps exactly what the person allowed.
      yield* signIn(oauth, mail);
      const [row] = yield* grants.list();
      assert.deepEqual(row?.answers, ["send_message"]);
      yield* grants.renew({ id, server: "mail", binding: row?.renewal ?? "" });
      const sent = yield* cli(tokenFile, "send_message", args, undefined, answer);
      assert.equal(sent.code, 0);
      assert.deepEqual(state.answers, [allowOnce]);
      assert.deepEqual(calls, [{ name: "send_message", args: { to: "dana@example.com" } }]);
    }).pipe(Effect.scoped),
);

it.live("runs nothing when the answer is no, expired or for other arguments", () =>
  Effect.gen(function* () {
    const { grants, cli, state, calls } = yield* setup;
    state.stateless = true;
    state.confirm = true;
    const [{ tokenFile }] = yield* (yield* grants.prepare(threadId, answersInput)).onCreate;
    const call = (to: string, answer?: string) =>
      cli(tokenFile, "send_message", JSON.stringify({ to }), undefined, answer);
    for (const no of [
      { action: "accept", content: { approval_choice: "DENY_ONCE" } },
      { action: "decline" },
    ]) {
      const { requestState } = readQuestion((yield* call("dana")).output);
      const declined = yield* call("dana", answerWith(requestState, no));
      assert.equal(declined.code, 1);
      assert.include(JSON.stringify(declined.output), "Action canceled");
    }
    const { requestState } = readQuestion((yield* call("dana")).output);
    const changed = yield* call("sam", answerWith(requestState));
    assert.equal(changed.code, 5);
    assert.notEqual(readQuestion(changed.output).requestState, requestState);
    state.confirmations.clear();
    const expired = yield* call("dana", answerWith(requestState));
    assert.equal(expired.code, 1);
    assert.include(JSON.stringify(expired.output), "confirmation expired");
    const rounded = '{"inputResponses":{"a":{"action":"accept","content":{"n":9007199254740993}}}}';
    for (const invalid of ['{"requestState":"a"}', rounded])
      assert.include(JSON.stringify((yield* call("dana", invalid)).output), "must be JSON");
    assert.isEmpty(calls);
  }).pipe(Effect.scoped),
);

it.live("a lost reply to an answer is unknown and never sent again", () =>
  Effect.gen(function* () {
    const { grants, cli, state, calls } = yield* setup;
    state.stateless = true;
    state.confirm = true;
    const [{ tokenFile }] = yield* (yield* grants.prepare(threadId, answersInput)).onCreate;
    const { requestState } = readQuestion((yield* cli(tokenFile, "send_message")).output);
    state.disconnect = true;
    const before = state.attempts;
    const lost = yield* cli(tokenFile, "send_message", "{}", undefined, answerWith(requestState));
    assert.equal(lost.code, 3);
    assert.include(JSON.stringify(lost.output), "outcome_unknown");
    assert.equal(state.attempts, before + 1);
    assert.lengthOf(calls, 1);
  }).pipe(Effect.scoped),
);

it.live("refuses answers from a grant without that permission", () =>
  Effect.gen(function* () {
    const { grants, prepare, cli, send, fs, state, calls } = yield* setup;
    state.stateless = true;
    state.confirm = true;
    const proposal = yield* prepare("mail", "send_message");
    assert.isUndefined(proposal.card.connections[0]?.tools[0]?.answers);
    const [{ tokenFile }] = yield* proposal.onCreate;
    const refused = yield* cli(tokenFile, "send_message");
    assert.equal(refused.code, 1);
    assert.propertyVal(refused.output, "error", "confirmation_not_allowed");
    const before = state.attempts;
    const answered = yield* cli(tokenFile, "send_message", "{}", undefined, answerWith("1"));
    assert.equal(answered.code, 1);
    assert.include(JSON.stringify(answered.output), "pass on answers");
    const token = yield* fs.readFileString(tokenFile);
    for (const field of ["inputResponses", "requestState", "InputResponses", "input_responses"]) {
      const response = yield* send(
        token,
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "send_message", arguments: {}, [field]: {} },
        }),
      );
      assert.equal(response.notSent, "1");
      assert.include(response.text, "pass on answers");
    }
    assert.equal(state.attempts, before);
    assert.isEmpty(calls);
    // Only a tool the app asked to use can carry the permission.
    const other = prepareInput({
      label: "Inbox",
      connections: [{ server: "mail", tools: ["search_threads"], answers: ["send_message"] }],
    });
    assert.isTrue(yield* Effect.isFailure(grants.prepare(threadId, other)));
  }).pipe(Effect.scoped),
);
