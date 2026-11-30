// The apps door and the one decision behind it: which conversation is calling, how far it reaches
// Patchy, and whether a tool only reads. Each case resolves a thread's session tools first, as the
// server does before it hands the session the app server's credential.
import {
  type AssistantReachLevel,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
  ThreadId,
  type ThreadToolOverrides,
} from "@patchy-desktop/contracts";
import * as Patchy from "@patchy-desktop/provider-core/server/patchy";
import { afterEach, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { McpSchema } from "effect/ai";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { buildCodexTurnStartParams } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import {
  clearAssistants,
  clearRunThreads,
  setAssistants,
  setRunThreads,
  type ThreadInFamily,
} from "./AssistantRegistry.ts";
import { testConnection } from "./Patchy.testkit.ts";
import { resolveAgentTools } from "./PatchyAgentTools.ts";
import * as PatchyApps from "./PatchyApps.ts";
import { handleCall, handleDescribe, handleSearch, RESULT_MAX_BYTES } from "./PatchyAppsTools.ts";
import { patchySession } from "./PatchyConnection.ts";
import { clearResolvedThreads, doorDecision, reachLevel, routeForThread } from "./PatchyReach.ts";

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [ProviderInstanceId.make("opencode-remote")]: {
      driver: ProviderDriverKind.make("opencode"),
      config: { serverUrl: "https://opencode.example" },
    },
  },
} satisfies ServerSettings;

const LEVELS: ReadonlyArray<AssistantReachLevel> = ["off", "read", "all"];
let version = 0;

/** Scout, not the default, with its conversation and one schedule's run thread. */
const publishScout = (level: AssistantReachLevel | undefined) => {
  version += 1;
  setAssistants(version, [
    {
      id: "scout",
      isDefault: false,
      threadId: "scout-conversation",
      scopes: [],
      connections: level === undefined ? {} : { patchy: level },
      context: "",
    },
  ]);
  setRunThreads(version, [
    { threadId: "scout-run", assistantId: "scout", scheduleId: "daily", instructions: "" },
  ]);
};

const conversation: ThreadInFamily = { id: "scout-conversation" };
const worker: ThreadInFamily = {
  id: "scout-worker",
  lineage: { parentThreadId: "scout-conversation", rootThreadId: "scout-conversation" },
};
const run: ThreadInFamily = { id: "scout-run" };
const runWorker: ThreadInFamily = {
  id: "scout-run-worker",
  lineage: { parentThreadId: "scout-run", rootThreadId: "scout-run" },
};
const chat: ThreadInFamily = { id: "plain-chat" };

/** Resolves a thread's session tools on an agent, as a session prepare does; returns server names. */
const resolve = (
  thread: ThreadInFamily,
  instance: string,
  overrides?: ThreadToolOverrides,
  connected = true,
) =>
  resolveAgentTools(
    settings,
    {
      ...thread,
      projectId: null,
      toolOverrides: overrides,
      providerInstanceId: ProviderInstanceId.make(instance),
    },
    connected ? testConnection : undefined,
  ).servers.map((server) => server.name);

afterEach(() => {
  clearAssistants();
  clearRunThreads();
  clearResolvedThreads();
  Patchy.setPatchySession(undefined);
});

describe("the one decision", () => {
  it("an assistant's conversation, its workers and its run threads follow its record; a chat its switch", () => {
    for (const level of LEVELS) {
      publishScout(level);
      for (const thread of [conversation, worker, run, runWorker]) {
        assert.equal(reachLevel(thread), level, `${thread.id} at ${level}`);
      }
      // A chat beside it is nobody's: everything unless its own switch is off, in any spelling.
      assert.equal(reachLevel(chat), "all");
      assert.equal(
        reachLevel({ ...chat, toolOverrides: { mcpServers: { patchy: false } } }),
        "off",
      );
      assert.equal(
        reachLevel({ ...chat, toolOverrides: { mcpServers: { Patchy: false } } }),
        "off",
      );
    }
    // The record wins over a thread's own switch, either way round.
    publishScout("read");
    assert.equal(
      reachLevel({ ...worker, toolOverrides: { mcpServers: { patchy: true } } }),
      "read",
    );
    // An assistant that isn't the default and has no row doesn't reach Patchy.
    publishScout(undefined);
    assert.equal(reachLevel(conversation), "off");
  });

  it("hands Patchy natively exactly at everything on an agent that takes outside servers", () => {
    for (const level of LEVELS) {
      publishScout(level);
      for (const agent of ["claudeAgent", "codex", "grok", "opencode"]) {
        for (const thread of [conversation, worker, run]) {
          assert.equal(
            resolve(thread, agent).includes("patchy"),
            level === "all",
            `${agent} ${level}`,
          );
          assert.equal(
            routeForThread(thread.id),
            { off: "off", read: "door-read", all: "native" }[level],
          );
        }
      }
      // Pi and Muse take only the app's own server: Patchy goes through the door at any level but off.
      for (const agent of ["pi", "muse"]) {
        assert.deepEqual(resolve(conversation, agent), []);
        assert.equal(
          routeForThread(conversation.id),
          { off: "off", read: "door-read", all: "door-all" }[level],
        );
      }
    }
    // A chat: native on an agent that takes it, the door on one that doesn't, nothing when off.
    assert.deepEqual(resolve(chat, "claudeAgent"), ["patchy"]);
    assert.equal(routeForThread(chat.id), "native");
    assert.deepEqual(resolve(chat, "pi"), []);
    assert.equal(routeForThread(chat.id), "door-all");
    assert.deepEqual(resolve(chat, "pi", { mcpServers: { patchy: false } }), []);
    assert.equal(routeForThread(chat.id), "off");
  });

  it("gives an agent server the person runs, and an app not connected, nothing", () => {
    publishScout("read");
    for (const thread of [conversation, chat]) {
      assert.deepEqual(resolve(thread, "opencode-remote"), []);
      assert.equal(routeForThread(thread.id), "none");
      assert.equal(doorDecision(thread.id, "patchy").kind, "hidden");
      assert.deepEqual(resolve(thread, "claudeAgent", undefined, false), []);
      assert.equal(routeForThread(thread.id), "none");
    }
    // A thread never resolved has no door either.
    assert.equal(doorDecision("never-seen", "patchy").kind, "hidden");
  });

  it("moves a door session's fingerprint with its level, and leaves a native one's alone", () => {
    publishScout("all");
    const tools = (instance: string) =>
      resolveAgentTools(
        settings,
        { ...conversation, projectId: null, providerInstanceId: ProviderInstanceId.make(instance) },
        testConnection,
      ).fingerprint;
    const piAll = tools("pi");
    const claudeAll = tools("claudeAgent");
    publishScout("read");
    assert.notEqual(tools("pi"), piAll);
    assert.notEqual(tools("claudeAgent"), claudeAll);
    // A chat on Claude resolves as before: no route marker on a native session.
    assert.notInclude(
      resolveAgentTools(
        settings,
        { ...chat, projectId: null, providerInstanceId: ProviderInstanceId.make("claudeAgent") },
        testConnection,
      ).fingerprint,
      "native",
    );
  });
});

// Patchy's own tools as its server lists them: three reads, two changes.
const PATCHY_TOOLS = [
  "find_patches",
  "open_patch",
  "read_patch",
  "change_patch",
  "tell_patchy",
].map(
  (name, index) =>
    new McpSchema.Tool({
      name,
      description: `${name} does its part.`,
      inputSchema: {
        type: "object",
        properties: { patch: { type: "string" }, args: { type: "object" } },
        required: ["patch"],
      },
      annotations: {
        readOnlyHint: index < 3,
        destructiveHint: index >= 3,
        idempotentHint: false,
        openWorldHint: true,
      },
    }),
);

const scopeFor = (threadId: string): McpInvocationContext.McpInvocationContext["Service"] => ({
  environmentId: EnvironmentId.make("environment-door"),
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: "door",
  thread: {
    threadId: ThreadId.make(threadId),
    providerSessionId: `session-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
  client: undefined,
});

/** A Patchy that records what it was asked to run and answers with `text`. */
const fakePatchy = (text = '{"ok":true}') => {
  const calls: Array<string> = [];
  const service = PatchyApps.fromApps([
    {
      app: PatchyApps.PATCHY_APP,
      tools: Effect.succeed(PATCHY_TOOLS),
      call: (tool, input) =>
        Effect.sync(() => {
          calls.push(`${tool.name} ${JSON.stringify(input)}`);
          return new McpSchema.CallToolResult({ content: [{ type: "text", text }] });
        }),
    },
  ]);
  return { calls, service };
};

const asCaller = <A, E>(
  threadId: string,
  service: PatchyApps.PatchyApps["Service"],
  effect: Effect.Effect<A, E, McpInvocationContext.McpInvocationContext | PatchyApps.PatchyApps>,
) =>
  effect.pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(threadId)),
    Effect.provideService(PatchyApps.PatchyApps, service),
  );

describe("the door", () => {
  it.effect("lists only reads to a read-only assistant and refuses a change called by name", () =>
    Effect.gen(function* () {
      publishScout("read");
      resolve(conversation, "claudeAgent");
      const { calls, service } = fakePatchy();
      const search = yield* asCaller(conversation.id!, service, handleSearch({}));
      assert.deepEqual(search.apps, [
        { app: "patchy", name: PatchyApps.PATCHY_APP.name, access: "read only" },
      ]);
      assert.deepEqual(
        search.tools.map((tool) => tool.tool),
        ["find_patches", "open_patch", "read_patch"],
      );
      assert.equal(search.tools[0]!.takes, "patch, args?");
      const described = yield* asCaller(
        conversation.id!,
        service,
        handleDescribe({ tools: [{ app: "patchy", tool: "change_patch" }] }),
      );
      assert.deepEqual(described.tools, []);
      assert.include(
        described.missing[0]!.why,
        "can read your company's tools in Patchy but not change",
      );

      const refused = yield* Effect.flip(
        asCaller(
          conversation.id!,
          service,
          handleCall({ app: "patchy", tool: "change_patch", input: { patch: "new-business" } }),
        ),
      );
      assert.include(refused.message, "change_patch was not run and nothing changed");
      assert.include(refused.message, "give it full access to Patchy");
      // A run thread and a worker of the same assistant are held the same way.
      for (const thread of [run, worker]) {
        resolve(thread, "codex");
        const again = yield* Effect.flip(
          asCaller(
            thread.id!,
            service,
            handleCall({ app: "patchy", tool: "tell_patchy", input: {} }),
          ),
        );
        assert.include(again.message, "nothing changed");
      }
      assert.deepEqual(calls, []);

      // A read runs, and hands back Patchy's own words.
      const read = yield* asCaller(
        conversation.id!,
        service,
        handleCall({ app: "patchy", tool: "read_patch", input: { patch: "new-business" } }),
      );
      assert.equal(read, '{"ok":true}');
      assert.deepEqual(calls, ['read_patch {"patch":"new-business"}']);
    }),
  );

  it.effect(
    "runs a change at everything, through the door, on an agent without outside servers",
    () =>
      Effect.gen(function* () {
        publishScout("all");
        resolve(conversation, "pi");
        const { calls, service } = fakePatchy();
        const search = yield* asCaller(
          conversation.id!,
          service,
          handleSearch({ query: "change" }),
        );
        assert.equal(search.tools[0]!.tool, "change_patch");
        assert.isTrue(search.tools[0]!.changes);
        assert.equal(search.apps[0]!.access, "read and change");
        yield* asCaller(
          conversation.id!,
          service,
          handleCall({ app: "patchy", tool: "change_patch", input: { patch: "kudos" } }),
        );
        assert.deepEqual(calls, ['change_patch {"patch":"kudos"}']);
      }),
  );

  it.effect("isn't offered with Patchy off, nor where Patchy is the agent's own server", () =>
    Effect.gen(function* () {
      const { calls, service } = fakePatchy();
      publishScout("off");
      resolve(conversation, "pi");
      publishScout("off");
      resolve(chat, "claudeAgent");
      for (const thread of [conversation, chat]) {
        assert.equal(doorDecision(thread.id, "patchy").kind, "hidden");
        const search = yield* asCaller(thread.id!, service, handleSearch({}));
        assert.deepEqual(search, { apps: [], tools: [] });
        const refused = yield* Effect.flip(
          asCaller(
            thread.id!,
            service,
            handleCall({ app: "patchy", tool: "find_patches", input: {} }),
          ),
        );
        assert.include(refused.message, 'no app called "patchy" you can use here');
      }
      assert.deepEqual(calls, []);
    }),
  );

  it.effect("refuses a result too large to hand over, in plain words", () =>
    Effect.gen(function* () {
      publishScout("read");
      resolve(conversation, "claudeAgent");
      const { service } = fakePatchy("x".repeat(RESULT_MAX_BYTES + 1));
      const refused = yield* Effect.flip(
        asCaller(
          conversation.id!,
          service,
          handleCall({ app: "patchy", tool: "read_patch", input: { patch: "spend" } }),
        ),
      );
      assert.include(refused.message, "Ask for less");
    }),
  );
});

describe("the token", () => {
  const TOKEN = "door-secret-token-123";

  /** Patchy over HTTP, answering as `answer` says; every request is kept. */
  const httpPatchy = (
    answer: (method: string) => { readonly status: number; readonly body: unknown },
  ) => {
    const requests: Array<{ readonly headers: Record<string, string>; readonly body: string }> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        requests.push({ headers: { ...request.headers }, body });
        const message = body === "" ? {} : (JSON.parse(body) as { id?: number; method?: string });
        if (request.method !== "POST") {
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 405 }));
        }
        if (message.id === undefined) {
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
        }
        const reply = answer(message.method ?? "");
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify(
              reply.status === 200
                ? { jsonrpc: "2.0", id: message.id, result: reply.body }
                : {
                    jsonrpc: "2.0",
                    id: message.id,
                    error: { code: -32000, message: `echo ${body}` },
                  },
            ),
            { status: reply.status, headers: { "content-type": "application/json" } },
          ),
        );
      }),
    );
    return { requests, client };
  };

  const answers = (call: { readonly status: number; readonly body: unknown }) => (method: string) =>
    method === "initialize"
      ? {
          status: 200,
          body: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "patchy", version: "0" },
          },
        }
      : method === "tools/list"
        ? { status: 200, body: { tools: PATCHY_TOOLS.map((tool) => ({ ...tool })) } }
        : call;

  it.effect("goes to Patchy only as a header, and comes back in no answer, refusal or log", () =>
    Effect.gen(function* () {
      publishScout("read");
      resolve(conversation, "claudeAgent");
      const logs: Array<string> = [];
      const logger = Logger.make(({ message }) => {
        logs.push(JSON.stringify(message));
      });
      for (const call of [
        { status: 200, body: { content: [{ type: "text", text: "rows" }] } },
        { status: 401, body: undefined },
        { status: 500, body: undefined },
      ]) {
        const patchy = httpPatchy(answers(call));
        const outputs = yield* Effect.scoped(
          Effect.gen(function* () {
            const app = yield* PatchyApps.makeMcpApp(PatchyApps.PATCHY_APP, {
              url: "http://brightline.localhost:4100/mcp",
              token: TOKEN,
            });
            const service = PatchyApps.fromApps([
              { app: app.app, tools: app.tools, call: app.call },
            ]);
            return yield* Effect.all([
              asCaller(conversation.id!, service, handleSearch({})),
              asCaller(
                conversation.id!,
                service,
                handleDescribe({ tools: [{ app: "patchy", tool: "read_patch" }] }),
              ),
              asCaller(
                conversation.id!,
                service,
                handleCall({ app: "patchy", tool: "read_patch", input: { patch: "spend" } }),
              ).pipe(
                Effect.flip,
                Effect.map((error) => error.message),
                Effect.orElseSucceed((ok) => ok),
              ),
            ]);
          }),
        ).pipe(
          Effect.provideService(HttpClient.HttpClient, patchy.client),
          Effect.provide(Logger.layer([logger])),
        );
        assert.notInclude(JSON.stringify(outputs), TOKEN, `status ${call.status}`);
        assert.isTrue(
          patchy.requests.every((request) => request.headers.authorization === `Bearer ${TOKEN}`),
        );
        assert.isTrue(patchy.requests.every((request) => !request.body.includes(TOKEN)));
        if (call.status !== 200) assert.include(outputs[2], "Try again in a moment");
        else assert.equal(outputs[2], "rows");
      }
      assert.notInclude(logs.join("\n"), TOKEN);
      assert.isAbove(logs.length, 0);
    }),
  );
});

describe("what a session is told", () => {
  const told = (
    thread: ThreadInFamily,
    instance: string,
    patchy?: Patchy.PatchyInstructionsMode,
  ) => {
    const servers = resolveAgentTools(
      settings,
      { ...thread, projectId: null, providerInstanceId: ProviderInstanceId.make(instance) },
      testConnection,
    ).servers;
    return Patchy.instructions({
      threadId: thread.id,
      cwd: null,
      patchy: patchy ?? Patchy.mode(servers),
    });
  };

  it("names the door where Patchy goes through it, says read-only plainly, and nothing when off", () => {
    Patchy.setPatchySession(patchySession(testConnection));
    publishScout("all");
    const native = told(conversation, "claudeAgent");
    assert.include(native, "the `patchy` MCP server acts as Jordan Lee");
    assert.notInclude(native, "apps_call");

    const piAll = told(conversation, "muse", "cli");
    assert.include(piAll, "apps_search finds a tool");
    assert.include(piAll, "change_patch (run a change)");
    assert.include(piAll, "Building tools");

    publishScout("read");
    for (const agent of ["claudeAgent", "codex", "muse"]) {
      const read = told(conversation, agent, agent === "muse" ? "cli" : undefined);
      assert.include(read, "apps_call runs one");
      assert.include(read, "You can read Brightline's tools but not change anything");
      assert.notInclude(read, "change_patch");
      assert.notInclude(read, "Building tools");
      assert.notInclude(read, "`patchy` MCP server");
    }

    publishScout("off");
    assert.equal(told(conversation, "claudeAgent"), "");
    assert.equal(told(conversation, "muse", "cli"), "");
    // An agent server the person runs is told nothing about Patchy, whatever the reach.
    publishScout("all");
    assert.equal(told(chat, "opencode-remote", "off"), "");
  });

  it.effect("reaches Codex's turn, which carries the thread to the wording", () =>
    Effect.gen(function* () {
      Patchy.setPatchySession(patchySession(testConnection));
      publishScout("read");
      const servers = resolveAgentTools(
        settings,
        { ...conversation, projectId: null, providerInstanceId: ProviderInstanceId.make("codex") },
        testConnection,
      ).servers;
      const turn = yield* buildCodexTurnStartParams({
        nativeThreadId: "native-door",
        codexInput: [{ type: "text", text: "How are sales doing?" }],
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        hasPatchyDesktopMcp: true,
        patchy: Patchy.mode(servers),
        threadId: conversation.id!,
      });
      const runtime = turn.additionalContext?.["patchy_desktop_runtime"]?.value ?? "";
      assert.include(runtime, "apps_call runs one");
      assert.include(runtime, "You can read Brightline's tools but not change anything");
    }),
  );
});
