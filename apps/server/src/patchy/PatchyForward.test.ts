import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@patchy-desktop/contracts";
import { it as effectIt } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import {
  Headers,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
} from "effect/http";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { forwardThrough } from "./PatchyAccount.ts";
import { makeCredentials, type StoredPair } from "./PatchyCredentials.ts";
import { type ForwardDeps, MAX_BODY_BYTES, REFUSALS, routeFor } from "./PatchyForward.ts";
import {
  boundGeneration,
  clearResolvedThreads,
  decideRoute,
  setConnectionGeneration,
} from "./PatchyReach.ts";

afterEach(() => {
  clearResolvedThreads();
  setConnectionGeneration(0);
});

const AUTHORITY = "127.0.0.1:43123";
const LOCAL = `http://${AUTHORITY}/patchy/mcp`;
const CREDENTIAL = "session-credential";
const threadId = ThreadId.make("thread-forward");

const scope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId: EnvironmentId.make("environment-forward"),
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: "forward-test",
  client: undefined,
  thread: {
    threadId,
    providerSessionId: "provider-session",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
};

const answering =
  (body: unknown): ForwardDeps["account"]["forward"] =>
  () =>
    Effect.succeed({
      kind: "answer",
      answer: {
        status: 200,
        headers: Headers.fromInput({ "content-type": "application/json" }),
        text: JSON.stringify(body),
      },
    });

const deps = (account: Partial<ForwardDeps["account"]> = {}): ForwardDeps => ({
  resolve: (token) => Effect.succeed(token === CREDENTIAL ? scope : undefined),
  account: {
    doorUrl: Effect.succeed("http://brightline.localhost:4100/mcp"),
    forward: answering({ jsonrpc: "2.0", id: 1, result: { content: [] } }),
    noteToolResult: () => Effect.void,
    ...account,
  },
  routeOf: () => Effect.succeed("native"),
  generationOf: () => Effect.succeed(1),
  authorityOf: () => Effect.succeed(AUTHORITY),
});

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

/** The real owner over a store in memory, holding `first`, mirroring each change as the app does. */
const ownerHolding = (first: StoredPair) => {
  let saved: StoredPair | undefined = first;
  return makeCredentials({
    endpoint: { refresh: () => Effect.die("no refresh here") },
    store: {
      load: Effect.sync(() => Option.fromNullishOr(saved)),
      save: (next) => Effect.sync(() => ((saved = next), true)),
      forget: Effect.sync(() => ((saved = undefined), true)),
    },
    accepts: () => true,
    changed: (held) => setConnectionGeneration(held.generation),
  });
};

/** The endpoint mounted as the server mounts it, beside the browser API's CORS. */
const mount = (forwardDeps: ForwardDeps) =>
  HttpRouter.toWebHandler(
    Layer.merge(routeFor(forwardDeps), ServerHttp.layerBrowserApiCors).pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "patchy-forward-test-" })),
      Layer.provide(NodeServices.layer),
    ),
    { disableLogger: true },
  );

const call = (headers: Record<string, string> = {}, body?: string | ReadableStream<Uint8Array>) =>
  new Request(LOCAL, {
    method: "POST",
    headers: {
      host: AUTHORITY,
      authorization: `Bearer ${CREDENTIAL}`,
      "content-type": "application/json",
      ...headers,
    },
    body:
      body ??
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "find_patches" },
      }),
    ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
  } as RequestInit);

describe("the local patchy endpoint", () => {
  it("answers only the session's own credential, at the address the app gave it, from no browser", async () => {
    const { handler, dispose } = mount(deps());
    try {
      expect((await handler(call())).status).toBe(200);
      expect((await handler(call({ authorization: "Bearer someone-else" }))).status).toBe(401);
      // A browser's Origin is refused before the credential is even looked at.
      expect((await handler(call({ origin: "https://evil.example" }))).status).toBe(403);
      expect((await handler(call({ host: "localhost:43123" }))).status).toBe(421);
      // The browser API's CORS doesn't answer for it: no preflight allows Authorization here.
      const preflight = await handler(
        new Request(LOCAL, {
          method: "OPTIONS",
          headers: {
            host: AUTHORITY,
            origin: "https://evil.example",
            "access-control-request-method": "POST",
            "access-control-request-headers": "authorization",
          },
        }),
      );
      expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      await dispose();
    }
  });

  it("counts a body without a length as bytes while it arrives, and refuses one too large", async () => {
    const { handler, dispose } = mount(deps());
    try {
      const chunk = new Uint8Array(64 * 1024).fill(0x61);
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent > MAX_BODY_BYTES) return controller.close();
          sent += chunk.byteLength;
          controller.enqueue(chunk);
        },
      });
      expect((await handler(call({}, stream))).status).toBe(413);
    } finally {
      await dispose();
    }
  });

  it("keeps Patchy's Retry-After, and never passes on an answer it couldn't read whole", async () => {
    const limited = deps({
      forward: () =>
        Effect.succeed({
          kind: "answer",
          answer: { status: 429, headers: Headers.fromInput({ "retry-after": "7" }), text: "{}" },
        }),
    });
    const broken = deps({ forward: () => Effect.succeed({ kind: "unreadable" }) });
    for (const [forwardDeps, check] of [
      [limited, (response: Response) => expect(response.headers.get("retry-after")).toBe("7")],
      [
        broken,
        async (response: Response) =>
          expect(JSON.stringify(await response.json())).toContain(REFUSALS.unreadable),
      ],
    ] as const) {
      const { handler, dispose } = mount(forwardDeps);
      try {
        await check(await handler(call()));
      } finally {
        await dispose();
      }
    }
  });

  effectIt.effect(
    "never retries a call refused under one sign-in as the person signed in since",
    () =>
      Effect.gen(function* () {
        const credentials = yield* ownerHolding(pair("jordan"));
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const sentWith: Array<string> = [];
        // Patchy: Jordan's change call is refused, after the person signed in as Priya meanwhile.
        const patchy = HttpClient.make((request) =>
          Effect.gen(function* () {
            sentWith.push(request.headers.authorization ?? "");
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 401 }));
          }),
        );
        const forward = forwardThrough({
          credentials,
          http: patchy,
          offline: Effect.void,
          answered: Effect.void,
        });
        const { handler, dispose } = mount(deps({ forward }));
        const pending = yield* Effect.forkChild(
          Effect.promise(() =>
            handler(
              call(
                {},
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 9,
                  method: "tools/call",
                  params: { name: "change_patch", arguments: { patch: "spend" } },
                }),
              ),
            ),
          ),
        );
        yield* Deferred.await(entered);
        yield* credentials.signOut;
        yield* credentials.connect(pair("priya"));
        yield* Deferred.succeed(release, undefined);
        const answer = yield* Fiber.join(pending);
        const body = yield* Effect.promise(() => answer.json());
        yield* Effect.promise(() => dispose());
        expect(answer.status).toBe(200);
        expect(JSON.stringify(body)).toContain(REFUSALS.accountChanged);
        expect(sentWith).toEqual(["Bearer access-jordan"]);
      }),
  );

  effectIt.effect(
    "a session set up as one person is refused once another signs in, until a quiet reload",
    () =>
      Effect.gen(function* () {
        const credentials = yield* ownerHolding(pair("jordan"));
        // The session is set up while Jordan is signed in: its calls are bound to his sign-in.
        decideRoute({ id: threadId }, "native", true, true);
        const sentWith: Array<string> = [];
        const patchy = HttpClient.make((request) =>
          Effect.sync(() => {
            sentWith.push(request.headers.authorization ?? "");
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [] } })),
            );
          }),
        );
        const forward = forwardThrough({
          credentials,
          http: patchy,
          offline: Effect.void,
          answered: Effect.void,
        });
        const { handler, dispose } = mount({
          ...deps({ forward }),
          generationOf: (id) => Effect.sync(() => boundGeneration(id)),
        });
        // Jordan signs out and Priya signs in while that session waits, on an approval say.
        yield* credentials.signOut;
        yield* credentials.connect(pair("priya"));
        const refused = yield* Effect.promise(() => handler(call()));
        expect(JSON.stringify(yield* Effect.promise(() => refused.json()))).toContain(
          REFUSALS.accountChanged,
        );
        expect(sentWith).toEqual([]);
        // The next quiet turn sets the session up again, now as Priya.
        decideRoute({ id: threadId }, "native", true, true);
        expect((yield* Effect.promise(() => handler(call()))).status).toBe(200);
        yield* Effect.promise(() => dispose());
        expect(sentWith).toEqual(["Bearer access-priya"]);
      }),
  );
});

describe("forwarding to Patchy", () => {
  const forwardOver = (http: HttpClient.HttpClient) =>
    Effect.map(ownerHolding(pair("jordan")), (credentials) =>
      forwardThrough({ credentials, http, offline: Effect.void, answered: Effect.void }),
    );
  const request = HttpClientRequest.post("http://brightline.localhost:4100/mcp");

  effectIt.effect("gives up on an answer whose body stalls, at the deadline", () =>
    Effect.gen(function* () {
      const stalled = HttpClient.make((sent) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(sent, new Response(new ReadableStream({ pull: () => {} }))),
        ),
      );
      const forward = yield* forwardOver(stalled);
      const pending = yield* Effect.forkChild(forward(request, 1));
      yield* TestClock.adjust("3 minutes");
      expect(yield* Fiber.join(pending)).toEqual({ kind: "offline" });
    }),
  );

  effectIt.effect("never passes on part of an answer that broke or ran past the cap", () =>
    Effect.gen(function* () {
      const broken = HttpClient.make((sent) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            sent,
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array([0x7b]));
                  controller.error(new Error("connection reset"));
                },
              }),
            ),
          ),
        ),
      );
      const forward = yield* forwardOver(broken);
      expect(yield* forward(request, 1)).toEqual({ kind: "unreadable" });
    }),
  );
});
