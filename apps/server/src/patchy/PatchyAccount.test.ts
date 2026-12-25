import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { beforeEach, vi } from "vite-plus/test";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { PATCHY_KNOWLEDGE_TOOLS } from "@patchy-desktop/contracts/patchy";
import {
  adminsOf,
  forwardThrough,
  layer as accountLayer,
  makeAttempts,
  makeCatalogue,
  makePatchyDoor,
  PatchyAccount,
} from "./PatchyAccount.ts";
import {
  makeCredentials,
  secretPairStore,
  setPatchyCredentialKey,
  type StoredPair,
} from "./PatchyCredentials.ts";
import { clearResolvedThreads, knowledgeOn } from "./PatchyReach.ts";

describe("one sign-in attempt at a time", () => {
  it.effect("a newer start ends the older one, which can then neither commit nor clear it", () =>
    Effect.gen(function* () {
      const attempts = yield* makeAttempts;
      const first = yield* attempts.reserve();
      const waiting = yield* Effect.forkChild(Effect.never);
      assert.isTrue(yield* attempts.attach(first, waiting));
      const second = yield* attempts.reserve();
      // Starting again stopped the first one's listener fiber.
      assert.isTrue((yield* Fiber.await(waiting))._tag === "Failure");
      assert.isTrue(Option.isNone(yield* attempts.whileCurrent(first, Effect.succeed("first"))));
      yield* attempts.finish(first);
      assert.isTrue(yield* attempts.isCurrent(second));
      assert.deepStrictEqual(
        yield* attempts.whileCurrent(second, Effect.succeed("second")),
        Option.some("second"),
      );
    }),
  );

  it.effect("a cancel during discovery leaves the start nothing to attach to", () =>
    Effect.gen(function* () {
      const attempts = yield* makeAttempts;
      const id = yield* attempts.reserve();
      // A sign-out (or Close) lands while discovery is still running.
      yield* attempts.cancel;
      const listener = yield* Effect.forkChild(Effect.never);
      assert.isFalse(yield* attempts.attach(id, listener));
      assert.isTrue((yield* Fiber.await(listener))._tag === "Failure");
      assert.isFalse(yield* attempts.active);
    }),
  );

  it.effect("closing an older attempt's view leaves the newer attempt running", () =>
    Effect.gen(function* () {
      const attempts = yield* makeAttempts;
      const older = yield* attempts.reserve();
      const newer = yield* attempts.reserve();
      const listener = yield* Effect.forkChild(Effect.never);
      assert.isTrue(yield* attempts.attach(newer, listener));
      yield* attempts.cancelIf(older);
      assert.isTrue(yield* attempts.isCurrent(newer));
      assert.isUndefined(listener.pollUnsafe());
      yield* attempts.cancelIf(newer);
      assert.isFalse(yield* attempts.active);
    }),
  );

  it.effect("a commit in progress finishes before a cancel takes effect, never half-way", () =>
    Effect.gen(function* () {
      const attempts = yield* makeAttempts;
      const id = yield* attempts.reserve();
      const order: Array<string> = [];
      const commit = yield* Effect.forkChild(
        attempts.whileCurrent(
          id,
          Effect.sync(() => order.push("commit start")).pipe(
            Effect.andThen(Effect.yieldNow),
            Effect.andThen(Effect.sync(() => order.push("commit end"))),
          ),
        ),
      );
      yield* Effect.yieldNow;
      yield* attempts.cancel.pipe(Effect.tap(() => Effect.sync(() => order.push("cancelled"))));
      yield* Fiber.join(commit);
      assert.deepStrictEqual(order, ["commit start", "commit end", "cancelled"]);
    }),
  );
});

describe("Patchy's agent access refusal", () => {
  it("keeps the admins it names", () => {
    assert.strictEqual(
      adminsOf(
        "Agent access is off at Brightline Studio, so Patchy refuses every agent until an admin turns it on at http://x/settings/agent-access. Brightline Studio's admins are Allison Mahmood and Robin Chen; tell the person to ask one of them.",
      ),
      "Allison Mahmood and Robin Chen",
    );
    assert.strictEqual(
      adminsOf(
        "Agent access is off at Kit Room. Kit Room's admin is Ada Lovelace; tell the person to ask them.",
      ),
      "Ada Lovelace",
    );
    assert.isNull(adminsOf("Agent access is off at Kit Room. Tell the person."));
  });
});

describe("the catalogue", () => {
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
  const findPatches = {
    name: "find_patches",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  };
  const icon = { background: "#A0BBfF", path: "M0 0H20V20Z", cutout: "M8 8L10 10" };
  const page = (person: string, patch: string, icons: boolean, next?: string) => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          actingFor: { person, company: "Brightline" },
          patches: [
            {
              name: patch,
              owner: person,
              address: `http://x/${patch}`,
              ...(icons ? { icon, canEditIcon: true } : {}),
            },
          ],
          ...(next === undefined ? {} : { next }),
        }),
      },
    ],
  });

  it.effect("a walk overtaken by a sign-in is dropped, never shown as either person's", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let saved: StoredPair | undefined = pair("Jordan Lee");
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
        });
        // Patchy pages Jordan's list; Priya signs in while it answers his second page.
        const switching = { pending: true, rolledBack: false };
        const requests: Array<unknown> = [];
        const patchy = HttpClient.make((request) =>
          Effect.gen(function* () {
            const body =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            const message = JSON.parse(body || "{}") as {
              id?: number;
              method?: string;
              params?: { arguments?: { cursor?: string; detail?: string } };
            };
            const answer = (result: unknown) =>
              HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }), {
                  headers: { "content-type": "application/json" },
                }),
              );
            if (message.id === undefined) {
              return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
            }
            if (message.method === "initialize") {
              return answer({
                protocolVersion: "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: "patchy", version: "0" },
              });
            }
            if (message.method === "tools/list") {
              // Only Priya's new connection advertises the icons detail mode.
              const inputSchema = {
                type: "object",
                properties: { detail: { type: "string", enum: ["tools", "icons"] } },
              };
              return answer({
                tools: [switching.pending ? findPatches : { ...findPatches, inputSchema }],
              });
            }
            requests.push(message.params?.arguments);
            if (switching.rolledBack && message.params?.arguments?.detail === "icons") {
              return answer({
                isError: true,
                content: [],
                structuredContent: { error: { code: "invalid_args", message: "Unknown detail" } },
              });
            }
            const icons = !switching.pending && !switching.rolledBack;
            const person = switching.pending ? "Jordan Lee" : "Priya Shah";
            if (message.params?.arguments?.cursor === undefined) {
              return answer(page(person, "spend", icons, "page-2"));
            }
            if (switching.pending) {
              switching.pending = false;
              yield* credentials.signOut("http://brightline.localhost:4100");
              yield* credentials.connect(pair("Priya Shah"));
            }
            return answer(page(person, "kudos", icons));
          }),
        );
        const forward = forwardThrough({
          credentials,
          http: patchy,
          offline: () => Effect.void,
          answered: () => Effect.void,
        });
        const app = yield* makePatchyDoor({
          credentials,
          forward,
          url: "http://brightline.localhost:4100/mcp",
          secrets: () => [],
        });
        const { listPatches } = makeCatalogue({
          credentials,
          app,
          noteToolResult: () => Effect.void,
        });
        const overtaken = yield* listPatches(true);
        assert.deepStrictEqual(overtaken, { patches: [], error: null, generation: 3 });
        // Asked again, it is Priya's alone.
        const hers = yield* listPatches(true);
        assert.strictEqual(hers.generation, 3);
        assert.deepStrictEqual(requests, [
          {},
          { cursor: "page-2" },
          { detail: "icons" },
          { cursor: "page-2" },
        ]);
        assert.deepStrictEqual(
          hers.patches.map((patch) => patch.icon),
          [icon, icon],
        );
        assert.isTrue(hers.patches[0]?.canEditIcon);
        assert.deepStrictEqual(
          hers.patches.map((patch) => patch.name),
          ["spend", "kudos"],
        );
        // A rollback after tools/list: retry the plain catalogue for the same person.
        switching.rolledBack = true;
        const older = yield* listPatches(true);
        assert.isNull(older.error);
        assert.deepStrictEqual(requests.slice(-3), [{ detail: "icons" }, {}, { cursor: "page-2" }]);
        assert.deepStrictEqual(
          older.patches.map((patch) => patch.name),
          ["spend", "kudos"],
        );
        assert.isUndefined(older.patches[0]?.icon);
      }),
    ),
  );
});

describe("the status, pushed", () => {
  const services = Layer.mergeAll(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
      ),
    ),
    NodeCrypto.layer,
    NodeServices.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "patchy-status-push-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  );

  it.effect("comes once at first and again on each change, and nothing ticks in between", () =>
    Effect.gen(function* () {
      const account = yield* PatchyAccount;
      const seen: Array<number> = [];
      const watching = yield* account.statusChanges.pipe(
        Stream.runForEach((status) => Effect.sync(() => void seen.push(status.generation))),
        Effect.forkChild,
      );
      const until = (count: number) =>
        Effect.yieldNow.pipe(Effect.repeat({ until: () => seen.length >= count }));
      yield* until(1);
      // Idle: an answer that changes nothing, and time passing, push nothing.
      yield* account.noteToolResult({ isError: false }, seen[0]!);
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual(seen.length, 1);
      yield* account.signOut;
      yield* until(2);
      assert.deepStrictEqual(seen, [seen[0], seen[0]! + 1]);
      yield* Fiber.interrupt(watching);
    }).pipe(Effect.provide(accountLayer.pipe(Layer.provide(services)))),
  );
});

describe("signing in a standalone host from another computer", () => {
  const instance = "https://office.example";
  const client = "https://app.example/client.json";
  const handoff = instance + "/window";
  beforeEach(() => {
    vi.stubEnv("PATCHY_DESKTOP_INSTANCE", instance);
    vi.stubEnv("PATCHY_DESKTOP_CLIENT_ID", client);
    vi.stubEnv("PATCHY_DESKTOP_CONNECTION", "");
    clearResolvedThreads();
    return () => vi.unstubAllEnvs();
  });

  const fakeCloud = HttpClient.make((request) =>
    Effect.sync(() => {
      const reply = (value: unknown) => HttpClientResponse.fromWeb(request, Response.json(value));
      switch (request.url) {
        case instance + "/.well-known/oauth-protected-resource/mcp":
          return reply({ resource: instance + "/mcp", authorization_servers: [instance] });
        case instance + "/.well-known/oauth-authorization-server":
          return reply({
            issuer: instance,
            authorization_endpoint: instance + "/oauth/authorize",
            token_endpoint: instance + "/oauth/token",
            patchy_browser_sign_in_client_id: client,
          });
        case instance + "/oauth/token":
          return reply({
            access_token: "test-access",
            refresh_token: "test-refresh",
            expires_in: 3600,
            patchy_browser_sign_in: handoff,
          });
        default:
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
      }
    }),
  );
  const services = Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, fakeCloud),
    NodeCrypto.layer,
    NodeServices.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "patchy-remote-account-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  );

  it.effect("cannot replace or erase the desktop app's sealed login while running standalone", () =>
    Effect.gen(function* () {
      const store = yield* secretPairStore.pipe(Effect.provide(ServerSecretStore.layer));
      const key = Buffer.alloc(32, 7).toString("base64");
      const saved = {
        instanceUrl: instance,
        clientId: client,
        issuer: instance,
        tokenEndpoint: instance + "/oauth/token",
        resource: instance + "/mcp",
        accessToken: "test-access",
        refreshToken: "test-refresh",
        expiresAt: 3600000,
        person: "Jordan Lee",
        company: "Brightline",
      };
      setPatchyCredentialKey(key);
      assert.isTrue(yield* store.save(saved));
      setPatchyCredentialKey(undefined);
      yield* Effect.gen(function* () {
        const account = yield* PatchyAccount;
        const status = yield* account.status;
        assert.strictEqual(status.state, "unavailable");
        assert.isTrue(status.requiresDesktop);
        assert.strictEqual((yield* Effect.flip(account.signIn(true))).reason, "unavailable");
        assert.isFalse(yield* account.signOut);
      }).pipe(Effect.provide(accountLayer));
      setPatchyCredentialKey(key);
      assert.deepStrictEqual((yield* store.load).pair, Option.some(saved));
    }).pipe(
      Effect.ensuring(Effect.sync(() => setPatchyCredentialKey(undefined))),
      Effect.provide(services),
    ),
  );

  it.effect("a host with no window hears of the company's Brain by itself, and follows it", () => {
    let brain = false;
    let listings = 0;
    const patchy = HttpClient.make((request) =>
      Effect.sync(() => {
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const message = JSON.parse(body || "{}") as { id?: number; method?: string };
        if (request.url !== instance + "/mcp" || message.id === undefined)
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
        if (message.method === "tools/list") listings++;
        const names = ["find_patches", ...(brain ? PATCHY_KNOWLEDGE_TOOLS : [])];
        const result =
          message.method === "initialize"
            ? {
                protocolVersion: "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: "patchy", version: "0" },
              }
            : { tools: names.map((name) => ({ name, inputSchema: { type: "object" } })) };
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ jsonrpc: "2.0", id: message.id, result }),
        );
      }),
    );
    const until = (settled: () => boolean) =>
      Effect.yieldNow.pipe(Effect.repeat({ until: settled, times: 1_000 }));
    return Effect.gen(function* () {
      const store = yield* secretPairStore.pipe(Effect.provide(ServerSecretStore.layer));
      assert.isTrue(
        yield* store.save({
          instanceUrl: instance,
          clientId: client,
          issuer: instance,
          tokenEndpoint: instance + "/oauth/token",
          resource: instance + "/mcp",
          accessToken: "test-access",
          refreshToken: "test-refresh",
          expiresAt: Number.MAX_SAFE_INTEGER,
          person: "Jordan Lee",
          company: "Brightline",
        }),
      );
      yield* Effect.gen(function* () {
        assert.isTrue((yield* (yield* PatchyAccount).status).connected);
        yield* until(() => listings === 1);
        assert.strictEqual(listings, 1);
        assert.isFalse(knowledgeOn());
        brain = true;
        for (let minute = 0; minute < 6; minute++) yield* TestClock.adjust("1 minute");
        yield* until(knowledgeOn);
        assert.strictEqual(listings, 2);
        assert.isTrue(knowledgeOn());
      }).pipe(Effect.provide(accountLayer));
    }).pipe(Effect.provide(Layer.merge(services, Layer.succeed(HttpClient.HttpClient, patchy))));
  });

  it.live(
    "keeps the window hand-off local and lets a headless host sign in again after logout",
    () =>
      Effect.gen(function* () {
        const account = yield* PatchyAccount;
        for (const remote of [true, false]) {
          const started = yield* account.signIn(remote);
          const authorizing = new URL(started.authorizeUrl);
          const callback = new URL(started.callbackUrl);
          assert.strictEqual(callback.hostname, "127.0.0.1");
          assert.strictEqual(authorizing.searchParams.get("redirect_uri"), started.callbackUrl);
          assert.strictEqual((yield* account.status).signInAttempt, started.attempt);
          callback.searchParams.set("state", authorizing.searchParams.get("state")!);
          callback.searchParams.set("iss", instance);
          callback.searchParams.set("code", "test-code");
          const response = yield* HttpClient.get(callback.href).pipe(
            Effect.flatMap((answer) => answer.text),
            Effect.provide(FetchHttpClient.layer),
          );
          assert.include(response, "Signed in.");
          const settled = yield* account.statusChanges.pipe(
            Stream.filter((status) => !status.signingIn),
            Stream.runHead,
          );
          assert.isTrue(Option.getOrThrow(settled).connected);
          assert.strictEqual((yield* Effect.flip(account.signIn(true))).reason, "cancelled");
          assert.strictEqual((yield* account.status).signInAttempt, started.attempt);
          assert.strictEqual(
            yield* account.takeWindowSignIn(started.attempt),
            remote ? null : handoff,
          );
          assert.isNull(yield* account.takeWindowSignIn(started.attempt));
          assert.isTrue(yield* account.signOut);
          assert.isNull((yield* account.status).windowLogout);
        }
      }).pipe(Effect.provide(accountLayer.pipe(Layer.provide(services)))),
  );
});
