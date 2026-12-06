import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import {
  adminsOf,
  forwardThrough,
  layer as accountLayer,
  makeAttempts,
  makeCatalogue,
  makePatchyDoor,
  PatchyAccount,
} from "./PatchyAccount.ts";
import { makeCredentials, type StoredPair } from "./PatchyCredentials.ts";

describe("one sign-in attempt at a time", () => {
  it.effect("a newer start ends the older one, which can then neither commit nor clear it", () =>
    Effect.gen(function* () {
      const attempts = yield* makeAttempts;
      const first = yield* attempts.reserve;
      const waiting = yield* Effect.forkChild(Effect.never);
      assert.isTrue(yield* attempts.attach(first, waiting));
      const second = yield* attempts.reserve;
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
      const id = yield* attempts.reserve;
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
      const older = yield* attempts.reserve;
      const newer = yield* attempts.reserve;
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
      const id = yield* attempts.reserve;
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
  const page = (person: string, patch: string, next?: string) => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          actingFor: { person, company: "Brightline" },
          patches: [{ name: patch, owner: person, address: `http://x/${patch}` }],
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
        const switching = { pending: true };
        const patchy = HttpClient.make((request) =>
          Effect.gen(function* () {
            const body =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            const message = JSON.parse(body || "{}") as {
              id?: number;
              method?: string;
              params?: { arguments?: { cursor?: string } };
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
            if (message.method === "tools/list") return answer({ tools: [findPatches] });
            if (message.params?.arguments?.cursor === undefined) {
              return answer(page("Jordan Lee", "spend", "page-2"));
            }
            if (switching.pending) {
              switching.pending = false;
              yield* credentials.signOut("http://brightline.localhost:4100");
              yield* credentials.connect(pair("Priya Shah"));
            }
            return answer(page("Jordan Lee", "kudos"));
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
        assert.deepStrictEqual(
          hers.patches.map((patch) => patch.name),
          ["spend", "kudos"],
        );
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
