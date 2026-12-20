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
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as WorkspaceFiles from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { KnownWorkspaces } from "../workspace/KnownWorkspaces.ts";
import { routeFor } from "./PatchyForward.ts";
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
  const core = yield* Layer.build(shared);
  const oauth = Context.get(core, OAuth.McpClientOAuth);
  const hook = { onIdentity: (): Effect.Effect<void> => Effect.void };
  const makeGrants = Grants.layer.pipe(
    Layer.provide(
      Layer.succeedContext(
        Context.add(core, OAuth.McpClientOAuth, {
          ...oauth,
          grantId: (server) => oauth.grantId(server).pipe(Effect.tap(() => hook.onIdentity())),
        }),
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
        Layer.mergeAll(
          GatewayHttp.layer,
          McpHttpServer.layerMcpTransport(Layer.empty),
          forward,
        ).pipe(Layer.provide(Registry.layer), Layer.provide(Layer.succeedContext(services))),
        { disableLogger: true, disableListenLog: true },
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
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
  const settings = Context.get(services, Settings.ServerSettingsService);
  const prepare = (server: string, ...tools: string[]) =>
    grants.prepare(threadId, prepareInput({ label: "Inbox", connections: [{ server, tools }] }));
  const toggle = (tool: string, enabled: boolean) =>
    settings.updateSettings({ setConnectionTool: { server: "mail", tool, enabled } });
  const cli = (file: string, tool?: string, json?: string) =>
    useConnection(runtime, file, "mail", tool, json).pipe(Effect.provide(services));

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
    restart,
    hook,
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
    const pending = yield* grants.resolve(token, "calendar", true);
    if (!pending || typeof pending === "string") return assert.fail("Expected calendar access");
    const renew = grants.renew({ id, server: "mail", binding: changed!.renewal! });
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

it.live("a lost response after any dispatched call is unknown", () =>
  Effect.gen(function* () {
    const { prepare, cli, state, calls } = yield* setup;
    const [{ tokenFile }] = yield* (yield* prepare("mail", "send_message", "search_threads"))
      .onCreate;
    state.disconnect = true;
    const lost = yield* cli(tokenFile, "send_message");
    assert.equal(lost.code, 3);
    assert.include(JSON.stringify(lost.output), "outcome_unknown");
    assert.equal((yield* cli(tokenFile, "search_threads")).code, 3);
    assert.deepEqual(
      calls.map((c) => c.name),
      ["send_message", "search_threads"],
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
    const { prepare, send, fs, sql } = yield* setup;
    const [{ tokenFile }] = yield* (yield* prepare("mail", "search_threads")).onCreate;
    const token = yield* fs.readFileString(tokenFile);
    yield* sql`UPDATE connection_grants SET connections = 'bad'`;
    const response = yield* send(token, rpc("initialize"));
    assert.equal(response.status, 503);
    assert.include(response.text, "connection_access_unavailable");
    assert.isUndefined(response.challenge);
  }).pipe(Effect.scoped),
);

it.live("keeps a dispatched change alive across an unrelated policy signal", () =>
  Effect.gen(function* () {
    const { prepare, state, cli, hook, settings } = yield* setup;
    const [{ tokenFile }] = yield* (yield* prepare("mail", "send_message")).onCreate;
    const arrived = Promise.withResolvers<void>();
    const checked = Promise.withResolvers<void>();
    state.pending = true;
    state.onCall = () => arrived.resolve();
    const response = yield* Effect.forkChild(cli(tokenFile, "send_message"));
    yield* Effect.promise(() => arrived.promise).pipe(Effect.timeout("3 seconds"));
    hook.onIdentity = () => Effect.sync(() => checked.resolve());
    yield* settings.updateSettings({ threadGroupsEnabled: true });
    yield* Effect.promise(() => checked.promise).pipe(Effect.timeout("3 seconds"));
    state.finish();
    assert.equal((yield* Fiber.join(response)).code, 0);
  }).pipe(Effect.scoped),
);

it.live(
  "negotiates stateless discovery, rejects imprecise numbers and preserves gateway refusals",
  () =>
    Effect.gen(function* () {
      const { state, prepare, cli, calls, grants, settings, mail, fs, send } = yield* setup;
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
      yield* settings.updateSettings({ mcpGatewayEnabled: false });
      assert.include(JSON.stringify((yield* cli(tokenFile)).output), "connection_access_paused");
      yield* settings.updateSettings({
        mcpGatewayEnabled: true,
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
