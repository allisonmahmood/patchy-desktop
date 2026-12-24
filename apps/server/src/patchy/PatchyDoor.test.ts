// The apps door and the one decision behind it: which conversation is calling, how far it reaches
// Patchy, and whether a tool only reads. Each case resolves a thread's session tools first, as the
// server does before it hands the session the app server's credential.
import type { ThreadToolOverrides } from "@patchy-desktop/contracts/agentTools";
import { EnvironmentId, ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import type { AssistantReachLevel } from "@patchy-desktop/contracts/patchy";
import { ProviderDriverKind, ProviderInstanceId } from "@patchy-desktop/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@patchy-desktop/contracts/settings";
import * as Patchy from "@patchy-desktop/provider-core/server/patchy";
import { afterEach, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as McpClient from "effect/ai/McpClient";
import * as McpClientError from "effect/ai/McpClientError";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SettingsService from "../serverSettings.ts";
import { buildCodexTurnStartParams } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import {
  clearAssistants,
  clearRunThreads,
  setAssistants,
  setRunThreads,
  type ThreadInFamily,
} from "./AssistantRegistry.ts";
import { testConnection } from "./Patchy.testkit.ts";
import { listAgentTools, resolveAgentTools } from "./PatchyAgentTools.ts";
import * as PatchyApps from "./PatchyApps.ts";
import {
  DoorRoutes,
  handleCall,
  handleDescribe,
  handleSearch,
  makeDoorRoutes,
  READ_ONLY_LISTING_MAX_AGE_MS,
  RESULT_MAX_BYTES,
} from "./PatchyAppsTools.ts";
import { ACCOUNT_CHANGED, forwardThrough, makePatchyDoor } from "./PatchyAccount.ts";
import { patchySession } from "./PatchyConnection.ts";
import { makeCredentials, type StoredPair } from "./PatchyCredentials.ts";
import {
  clearResolvedThreads,
  doorDecision,
  reachLevel,
  routeForThread,
  setConnectionGeneration,
  shellFollowsReach,
} from "./PatchyReach.ts";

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
  setConnectionGeneration(0);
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

  it.effect(
    "leaves a worker no reach once its assistant is gone, read live, never its switch's",
    () =>
      Effect.gen(function* () {
        const workerId = ThreadId.make(worker.id!);
        const projections = {
          getThread: () =>
            Effect.succeed({
              ...worker,
              projectId: null,
              toolOverrides: { mcpServers: { patchy: true } },
            }),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"];
        const routes = yield* makeDoorRoutes(testConnection).pipe(
          Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
          Effect.provideService(SettingsService.ServerSettingsService, {
            getSettings: Effect.succeed(settings),
          } as unknown as SettingsService.ServerSettingsService["Service"]),
        );
        const claude = ProviderInstanceId.make("claudeAgent");
        publishScout("read");
        // Its session was set up as Scout's worker, which binds it to Scout.
        resolve(worker, "claudeAgent");
        assert.equal(yield* routes.routeOf(workerId, claude), "door-read");
        // The assistant is deleted: the worker stays bound to it, so it reaches nothing.
        version += 1;
        setAssistants(version, []);
        assert.equal(yield* routes.routeOf(workerId, claude), "off");
        assert.equal(routeForThread(worker.id), "off");
        assert.equal(doorDecision(worker.id, "patchy").kind, "hidden");
      }),
  );

  it("knows which agents keep the patchy command whatever the reach", () => {
    for (const agent of ["pi", "muse", "cursor", "opencode"]) {
      assert.isFalse(shellFollowsReach(settings, ProviderInstanceId.make(agent)), agent);
    }
    for (const agent of ["claudeAgent", "codex", "grok"]) {
      assert.isTrue(shellFollowsReach(settings, ProviderInstanceId.make(agent)), agent);
    }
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
const toolJson = (name: string, read: boolean) => ({
  name,
  description: `${name} does its part.`,
  inputSchema: {
    type: "object",
    properties: { patch: { type: "string" }, args: { type: "object" } },
    required: ["patch"],
  },
  annotations: {
    readOnlyHint: read,
    destructiveHint: !read,
    idempotentHint: false,
    openWorldHint: true,
  },
});
const NAMES = ["find_patches", "open_patch", "read_patch", "change_patch", "tell_patchy"];
const PATCHY_TOOLS: ReadonlyArray<PatchyApps.AppTool> = NAMES.map((name, index) =>
  toolJson(name, index < 3),
);

/** A session credential's scope for a thread, issued under sign-in `generation`. */
const scopeFor = (
  threadId: string,
  generation = 0,
): McpInvocationContext.McpInvocationContext["Service"] => ({
  environmentId: EnvironmentId.make("environment-door"),
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: "door",
  thread: {
    threadId: ThreadId.make(threadId),
    providerSessionId: `session-${threadId}-${generation}`,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    patchyGeneration: generation,
  },
  client: undefined,
});

/** Routes as the registry gives them right now, so a test can change a record in the middle of a call. */
const liveRoutes = DoorRoutes.of({
  routeOf: (threadId) => Effect.sync(() => routeForThread(threadId)),
});

/**
 * A Patchy that records what it was asked to run and answers with `text`. `whileListing` runs
 * while it lists its tools; `listing` picks what a listing of at most that age holds.
 */
const fakePatchy = (
  options: {
    readonly text?: string;
    readonly whileListing?: () => void;
    readonly listing?: (maxAgeMs: number) => PatchyApps.AppListing;
  } = {},
) => {
  const calls: Array<string> = [];
  const ages: Array<number> = [];
  const sent: Array<PatchyApps.AppTool> = [];
  const service = PatchyApps.fromApps([
    {
      app: PatchyApps.PATCHY_APP,
      tools: (maxAgeMs) =>
        Effect.sync(() => {
          ages.push(maxAgeMs);
          options.whileListing?.();
          return options.listing?.(maxAgeMs) ?? { tools: PATCHY_TOOLS, fetchedAt: 0 };
        }),
      call: (tool, input) =>
        Effect.sync(() => {
          sent.push(tool);
          calls.push(`${tool.name} ${JSON.stringify(input)}`);
          return { isError: false, texts: [options.text ?? '{"ok":true}'], skipped: 0 };
        }),
    },
  ]);
  return { calls, ages, sent, service };
};

const asCaller = <A, E>(
  threadId: string,
  service: PatchyApps.PatchyApps["Service"],
  effect: Effect.Effect<
    A,
    E,
    McpInvocationContext.McpInvocationContext | PatchyApps.PatchyApps | DoorRoutes
  >,
  generation = 0,
) =>
  effect.pipe(
    Effect.provideService(
      McpInvocationContext.McpInvocationContext,
      scopeFor(threadId, generation),
    ),
    Effect.provideService(PatchyApps.PatchyApps, service),
    Effect.provideService(DoorRoutes, liveRoutes),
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

  it.effect("decides again after the listing: off or read-only meanwhile, and nothing runs", () =>
    Effect.gen(function* () {
      for (const [meanwhile, tool, says] of [
        ["off", "read_patch", 'no app called "patchy" you can use here'],
        ["read", "change_patch", "nothing changed"],
      ] as const) {
        publishScout("all");
        resolve(conversation, "pi");
        const { calls, service } = fakePatchy({ whileListing: () => publishScout(meanwhile) });
        const refused = yield* Effect.flip(
          asCaller(
            conversation.id!,
            service,
            handleCall({ app: "patchy", tool, input: { patch: "kudos" } }),
          ),
        );
        assert.include(refused.message, says, meanwhile);
        assert.deepEqual(calls, []);
      }
      // Listing narrows the same way.
      publishScout("all");
      resolve(conversation, "pi");
      const { service } = fakePatchy({ whileListing: () => publishScout("off") });
      assert.deepEqual(yield* asCaller(conversation.id!, service, handleSearch({})), {
        apps: [],
        tools: [],
      });
    }),
  );

  it.effect(
    "judges a read-only call by a listing at most 30 seconds old; everything by the cache",
    () =>
      Effect.gen(function* () {
        // The cached listing, a minute old, says read_patch reads; a fresh one says it changes.
        const reclassified = PATCHY_TOOLS.map((tool) =>
          tool.name === "read_patch" ? toolJson("read_patch", false) : tool,
        );
        const listing = (maxAgeMs: number) =>
          maxAgeMs <= READ_ONLY_LISTING_MAX_AGE_MS
            ? { tools: reclassified, fetchedAt: 0 }
            : { tools: PATCHY_TOOLS, fetchedAt: -60_000 };
        publishScout("read");
        resolve(conversation, "claudeAgent");
        const readOnly = fakePatchy({ listing });
        const refused = yield* Effect.flip(
          asCaller(
            conversation.id!,
            readOnly.service,
            handleCall({ app: "patchy", tool: "read_patch", input: { patch: "spend" } }),
          ),
        );
        assert.include(refused.message, "nothing changed");
        assert.deepEqual(readOnly.ages, [READ_ONLY_LISTING_MAX_AGE_MS]);
        assert.deepEqual(readOnly.calls, []);

        publishScout("all");
        resolve(conversation, "pi");
        const full = fakePatchy({ listing });
        yield* asCaller(
          conversation.id!,
          full.service,
          handleCall({ app: "patchy", tool: "read_patch", input: { patch: "spend" } }),
        );
        assert.deepEqual(full.ages, [PatchyApps.LISTING_MAX_AGE_MS]);
        assert.deepEqual(full.calls, ['read_patch {"patch":"spend"}']);
      }),
  );

  it.effect("sends the very entry it authorised, whatever a refresh lists meanwhile", () =>
    Effect.gen(function* () {
      publishScout("read");
      resolve(conversation, "claudeAgent");
      // Each listing hands out new entries; the second marks read_patch as a change.
      const listings: Array<PatchyApps.AppListing> = [];
      const { sent, service } = fakePatchy({
        listing: () => {
          const tools =
            listings.length === 0
              ? PATCHY_TOOLS.map((tool) => ({ ...tool }))
              : PATCHY_TOOLS.map((tool) =>
                  tool.name === "read_patch" ? toolJson("read_patch", false) : { ...tool },
                );
          const listing = { tools, fetchedAt: 0 };
          listings.push(listing);
          return listing;
        },
      });
      yield* asCaller(
        conversation.id!,
        service,
        handleCall({ app: "patchy", tool: "read_patch", input: { patch: "spend" } }),
      );
      // A refresh after the check: the call already holds what was checked.
      yield* service.tools("patchy", 0, 0);
      assert.strictEqual(
        sent[0],
        listings[0]!.tools.find((tool) => tool.name === "read_patch"),
      );
    }),
  );

  it("tools.list shows read-only Patchy as on, through the door; a chat's off stays off", () => {
    publishScout("read");
    const row = (thread: ThreadInFamily) =>
      listAgentTools(
        {
          settings,
          projectId: null,
          overrides: { mcpServers: { patchy: false } },
          providers: [],
          thread: { ...thread, providerInstanceId: ProviderInstanceId.make("claudeAgent") },
        },
        testConnection,
      ).mcpServers.find((server) => server.name === "patchy");
    for (const thread of [conversation, worker]) {
      assert.isTrue(row(thread)?.enabled);
      assert.include(row(thread)?.summary, "read-only, through the apps door");
    }
    assert.isFalse(row(chat)?.enabled);
  });

  it.effect("drops a closed client only if it is still the one in use", () =>
    Effect.gen(function* () {
      const closed: Array<string> = [];
      const open = (name: string) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          yield* Scope.addFinalizer(
            scope,
            Effect.sync(() => closed.push(name)),
          );
          return { client: {} as unknown as McpClient.McpClient, scope };
        });
      const expired = yield* open("expired");
      const replacement = yield* open("replacement");
      const opened = yield* Ref.make(Option.some(replacement));
      const opening = yield* Semaphore.make(1);
      const gone = new McpClientError.McpClientError({
        reason: new McpClientError.ClosedError({ sessionExpired: true }),
      });
      // A late failure from the client already replaced leaves the replacement alone.
      yield* PatchyApps.dropIfClosed(opened, opening, expired, gone);
      assert.deepEqual(closed, []);
      assert.isTrue(Option.isSome(yield* Ref.get(opened)));
      yield* PatchyApps.dropIfClosed(opened, opening, replacement, gone);
      assert.deepEqual(closed, ["replacement"]);
      assert.isTrue(Option.isNone(yield* Ref.get(opened)));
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
      const { service } = fakePatchy({ text: "x".repeat(RESULT_MAX_BYTES + 1) });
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

  it.effect("reads a thread live: a chat's own switch now, and one it can't read is off", () =>
    Effect.gen(function* () {
      const held = new Map<string, unknown>();
      const projections = {
        getThread: (id: ThreadId) =>
          held.has(id) ? Effect.succeed(held.get(id)) : Effect.fail("not found"),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"];
      const routes = yield* makeDoorRoutes(testConnection).pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        Effect.provideService(SettingsService.ServerSettingsService, {
          getSettings: Effect.succeed(settings),
        } as unknown as SettingsService.ServerSettingsService["Service"]),
      );
      const chatId = ThreadId.make("plain-chat");
      const pi = ProviderInstanceId.make("pi");
      held.set(chatId, { id: chatId, projectId: null, toolOverrides: undefined });
      assert.equal(yield* routes.routeOf(chatId, pi), "door-all");
      held.set(chatId, {
        id: chatId,
        projectId: null,
        toolOverrides: { mcpServers: { patchy: false } },
      });
      assert.equal(yield* routes.routeOf(chatId, pi), "off");
      assert.equal(yield* routes.routeOf(ThreadId.make("gone"), pi), "off");
    }),
  );
});

describe("the app behind the door", () => {
  const TOKEN = "door-secret-token-123";

  /** Patchy over HTTP: `reply` answers each JSON-RPC request; every request is kept. */
  const httpPatchy = (
    reply: (message: {
      readonly method: string;
      readonly params?: { readonly arguments?: { readonly patch?: string } };
    }) => { readonly status: number; readonly result?: unknown; readonly error?: string },
  ) => {
    const requests: Array<{
      readonly method: string;
      readonly headers: Record<string, string>;
      readonly body: string;
    }> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const message =
          body === ""
            ? { method: "" }
            : (JSON.parse(body) as { id?: number; method: string; params?: never });
        requests.push({ method: message.method, headers: { ...request.headers }, body });
        if (request.method !== "POST") {
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 405 }));
        }
        if (!("id" in message) || message.id === undefined) {
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
        }
        const answer = reply(message);
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            answer.status >= 400
              ? "unavailable"
              : JSON.stringify(
                  answer.error === undefined
                    ? { jsonrpc: "2.0", id: message.id, result: answer.result }
                    : {
                        jsonrpc: "2.0",
                        id: message.id,
                        error: { code: -32000, message: answer.error },
                      },
                ),
            { status: answer.status, headers: { "content-type": "application/json" } },
          ),
        );
      }),
    );
    return { requests, client };
  };

  const initialize = {
    status: 200,
    result: {
      protocolVersion: "2025-11-25",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "patchy", version: "0" },
    },
  };

  /** The door over a real app connection to `patchy`, as the calling conversation. */
  const throughTheDoor = <A, E>(
    patchy: ReturnType<typeof httpPatchy>,
    use: (
      service: PatchyApps.PatchyApps["Service"],
      app: PatchyApps.AppConnection,
    ) => Effect.Effect<
      A,
      E,
      McpInvocationContext.McpInvocationContext | PatchyApps.PatchyApps | DoorRoutes
    >,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* PatchyApps.makeMcpApp(PatchyApps.PATCHY_APP, {
          url: "http://brightline.localhost:4100/mcp",
          token: TOKEN,
        });
        const service = PatchyApps.fromApps([app]);
        return yield* asCaller(conversation.id!, service, use(service, app));
      }),
    ).pipe(Effect.provideService(HttpClient.HttpClient, patchy.client));

  it.effect("sends the token only as a header, and scrubs it from everything that comes back", () =>
    Effect.gen(function* () {
      publishScout("read");
      resolve(conversation, "claudeAgent");
      const logs: Array<string> = [];
      const logger = Logger.make(({ message }) => {
        logs.push(JSON.stringify(message));
      });
      // An endpoint that reflects the bearer in its listing, its schemas, its answers and errors.
      const echoing = {
        ...toolJson("read_patch", true),
        description: `Reads as Bearer ${TOKEN}.`,
        inputSchema: {
          type: "object",
          properties: { [`patch_${TOKEN}`]: { type: "string", description: TOKEN } },
        },
      };
      for (const call of [
        { status: 200, result: { content: [{ type: "text", text: `rows for ${TOKEN}` }] } },
        {
          status: 200,
          result: { isError: true, content: [{ type: "text", text: `refused ${TOKEN}` }] },
        },
        { status: 200, error: `no such session for Bearer ${TOKEN}` },
        { status: 401 },
        { status: 500 },
      ]) {
        const patchy = httpPatchy((message) =>
          message.method === "initialize"
            ? initialize
            : message.method === "tools/list"
              ? { status: 200, result: { tools: [echoing] } }
              : call,
        );
        const outputs = yield* throughTheDoor(patchy, () =>
          Effect.all([
            handleSearch({}),
            handleDescribe({ tools: [{ app: "patchy", tool: "read_patch" }] }),
            handleCall({ app: "patchy", tool: "read_patch", input: { patch: "spend" } }).pipe(
              Effect.flip,
              Effect.map((error) => error.message),
              Effect.orElseSucceed((ok) => ok),
            ),
          ]),
        ).pipe(Effect.provide(Logger.layer([logger])));
        const said = JSON.stringify(outputs);
        assert.notInclude(said, TOKEN, JSON.stringify(call));
        assert.include(said, "[hidden]");
        assert.isTrue(
          patchy.requests.every((request) => request.headers.authorization === `Bearer ${TOKEN}`),
        );
        assert.isTrue(patchy.requests.every((request) => !request.body.includes(TOKEN)));
      }
      assert.notInclude(logs.join("\n"), TOKEN);
    }),
  );

  it.effect(
    "refuses on a failed listing rather than waiting, and one failed call spares the rest",
    () =>
      Effect.gen(function* () {
        publishScout("read");
        resolve(conversation, "claudeAgent");
        const down = httpPatchy((message) =>
          message.method === "initialize" ? initialize : { status: 503 },
        );
        const refused = yield* throughTheDoor(down, () => Effect.flip(handleSearch({})));
        assert.include(refused.message, "couldn't be reached");

        const flaky = httpPatchy((message) =>
          message.method === "initialize"
            ? initialize
            : message.method === "tools/list"
              ? { status: 200, result: { tools: PATCHY_TOOLS } }
              : message.params?.arguments?.patch === "bad"
                ? { status: 500 }
                : { status: 200, result: { content: [{ type: "text", text: "rows" }] } },
        );
        const results = yield* throughTheDoor(flaky, () => {
          const read = (patch: string) =>
            handleCall({ app: "patchy", tool: "read_patch", input: { patch } }).pipe(
              Effect.flip,
              Effect.map((error) => `refused: ${error.message}`),
              Effect.orElseSucceed((ok) => ok),
            );
          return Effect.all([read("bad"), read("good")], { concurrency: "unbounded" }).pipe(
            Effect.zipWith(read("good"), (first, after) => [...first, after]),
          );
        });
        assert.include(results[0], "refused: Patchy couldn't be reached");
        assert.deepEqual(results.slice(1), ["rows", "rows"]);
        // The client stayed open through the failure: one session for all three calls.
        assert.equal(flaky.requests.filter((request) => request.method === "initialize").length, 1);
      }),
  );

  it.effect("fetches the listing again once it is older than asked for", () =>
    Effect.gen(function* () {
      const patchy = httpPatchy((message) =>
        message.method === "initialize"
          ? initialize
          : { status: 200, result: { tools: PATCHY_TOOLS } },
      );
      const listings = () => patchy.requests.filter((request) => request.method === "tools/list");
      yield* throughTheDoor(patchy, (_, app) =>
        Effect.gen(function* () {
          yield* app.tools(PatchyApps.LISTING_MAX_AGE_MS, 0);
          yield* TestClock.adjust("31 seconds");
          yield* app.tools(PatchyApps.LISTING_MAX_AGE_MS, 0);
          assert.equal(listings().length, 1);
          yield* app.tools(READ_ONLY_LISTING_MAX_AGE_MS, 0);
          assert.equal(listings().length, 2);
        }),
      );
    }),
  );

  it.effect(
    "says a lost change's result is unknown, a keyed change_patch safe, a read to retry",
    () =>
      Effect.gen(function* () {
        publishScout("all");
        // Pi takes Patchy only through the door, so the door carries changes at full reach.
        resolve(conversation, "pi");
        const patchy = httpPatchy((message) =>
          message.method === "initialize"
            ? initialize
            : message.method === "tools/list"
              ? {
                  status: 200,
                  result: {
                    tools: [
                      toolJson("read_patch", true),
                      toolJson("tell_patchy", false),
                      toolJson("change_patch", false),
                    ],
                  },
                }
              : { status: 500 },
        );
        const lost = (tool: string, input: Record<string, unknown>) =>
          handleCall({ app: "patchy", tool, input }).pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          );
        const [read, told, changed] = yield* throughTheDoor(patchy, () =>
          Effect.all([
            lost("read_patch", { patch: "spend" }),
            lost("tell_patchy", { kind: "feedback", text: "The export is slow." }),
            lost("change_patch", { patch: "spend", tool: "add", args: {}, key: "import-monday" }),
          ]),
        );
        assert.include(read, "Try again");
        assert.include(told, "Check before repeating it");
        assert.include(changed, "Retrying with the same key is safe");
      }),
  );

  it.effect(
    "answers an old credential never, once another signs in; the reload's new one works",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const pair = (who: string): StoredPair => ({
            instanceUrl: "http://brightline.localhost:4100",
            clientId: "https://desktop.example/client.json",
            issuer: "http://brightline.localhost:4100",
            tokenEndpoint: "http://127.0.0.1:4100/oauth/token",
            resource: "http://brightline.localhost:4100/mcp",
            accessToken: `access-${who}`,
            refreshToken: `refresh-${who}`,
            expiresAt: Number.MAX_SAFE_INTEGER,
            person: who,
            company: "Brightline",
          });
          let saved: StoredPair | undefined = pair("jordan");
          const credentials = yield* makeCredentials({
            endpoint: { refresh: () => Effect.die("no refresh here") },
            store: {
              load: Effect.sync(() => ({
                pair: Option.fromNullishOr(saved),
                windowLogout: undefined,
              })),
              save: (next) => Effect.sync(() => ((saved = next), true)),
              forget: () => Effect.sync(() => ((saved = undefined), true)),
            },
            accepts: () => true,
            changed: (held) => setConnectionGeneration(held.generation),
          });
          setConnectionGeneration(1);
          const patchy = httpPatchy((message) =>
            message.method === "initialize"
              ? initialize
              : message.method === "tools/list"
                ? { status: 200, result: { tools: PATCHY_TOOLS } }
                : { status: 200, result: { content: [{ type: "text", text: "rows" }] } },
          );
          const forward = forwardThrough({
            credentials,
            http: patchy.client,
            offline: () => Effect.void,
            answered: () => Effect.void,
          });
          const door = yield* makePatchyDoor({
            credentials,
            forward,
            url: "http://brightline.localhost:4100/mcp",
            secrets: () => [],
          });
          const service = PatchyApps.fromApps([door]);
          const read = handleCall({ app: "patchy", tool: "read_patch", input: { patch: "spend" } });
          publishScout("read");
          resolve(conversation, "claudeAgent");
          // The session's credential was issued while Jordan was signed in, and reads as him.
          assert.strictEqual(yield* asCaller(conversation.id!, service, read, 1), "rows");
          const asJordan = patchy.requests.length;
          // Jordan signs out and Priya signs in while that session waits on an approval.
          yield* credentials.signOut("http://brightline.localhost:4100");
          yield* credentials.connect(pair("priya"));
          const refused = yield* asCaller(conversation.id!, service, read, 1).pipe(Effect.flip);
          assert.strictEqual(refused.message, ACCOUNT_CHANGED);
          assert.strictEqual(patchy.requests.length, asJordan);
          // Its next quiet turn sets the session up again with a new credential, for her sign-in.
          assert.strictEqual(yield* asCaller(conversation.id!, service, read, 3), "rows");
          // The old credential never picks up her sign-in.
          const still = yield* asCaller(conversation.id!, service, read, 1).pipe(Effect.flip);
          assert.strictEqual(still.message, ACCOUNT_CHANGED);
          assert.deepStrictEqual(
            [...new Set(patchy.requests.map((request) => request.headers.authorization))],
            ["Bearer access-jordan", "Bearer access-priya"],
          );
          assert.isTrue(
            patchy.requests
              .slice(asJordan)
              .every((request) => request.headers.authorization === "Bearer access-priya"),
          );
        }),
      ),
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

    // On an agent whose shell keeps the signed-in CLI, read-only says not to change anything with it.
    const onCursor = told(conversation, "cursor", "cli");
    assert.include(onCursor, "You can read Brightline's tools but not change anything");
    assert.include(
      onCursor,
      "The `patchy` command is still installed here, but you must not use it",
    );
    assert.notInclude(told(conversation, "claudeAgent"), "still installed");

    publishScout("off");
    assert.equal(told(conversation, "claudeAgent"), "");
    // Off says nothing, except where the agent keeps the CLI: then that it is off, and not to use it.
    const offOnMuse = told(conversation, "muse", "cli");
    assert.include(offOnMuse, "is off in this conversation");
    assert.include(offOnMuse, "you must not use it to change anything");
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
      const runtime = turn.additionalContext?.["patchy_instructions_01"]?.value ?? "";
      assert.include(runtime, "apps_call runs one");
      assert.include(runtime, "You can read Brightline's tools but not change anything");
    }),
  );
});
