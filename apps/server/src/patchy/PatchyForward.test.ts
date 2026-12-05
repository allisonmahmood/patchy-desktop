import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@patchy-desktop/contracts";
import { it as effectIt } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";
import { describe, expect, it } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { forwardThrough } from "./PatchyAccount.ts";
import { makeCredentials, type StoredPair } from "./PatchyCredentials.ts";
import { type ForwardDeps, MAX_BODY_BYTES, REFUSALS, routeFor } from "./PatchyForward.ts";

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
  (request) =>
    Effect.succeed({
      kind: "answer",
      response: HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
      ),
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
  authorityOf: () => Effect.succeed(AUTHORITY),
});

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
      forward: (request) =>
        Effect.succeed({
          kind: "answer",
          response: HttpClientResponse.fromWeb(
            request,
            new Response("{}", { status: 429, headers: { "retry-after": "7" } }),
          ),
        }),
    });
    const broken = deps({
      forward: (request) =>
        Effect.succeed({
          kind: "answer",
          response: HttpClientResponse.fromWeb(
            request,
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new Error("connection reset"));
                },
              }),
            ),
          ),
        }),
    });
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
          pairId: `pair-${who}`,
        });
        let saved: StoredPair | undefined = pair("jordan");
        const credentials = yield* makeCredentials({
          endpoint: { refresh: () => Effect.die("a refresh across sign-ins must not happen") },
          store: {
            load: Effect.sync(() => Option.fromNullishOr(saved)),
            save: (next) => Effect.sync(() => void (saved = next)),
            forget: () => Effect.sync(() => ((saved = undefined), true)),
          },
          accepts: () => true,
        });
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
});
