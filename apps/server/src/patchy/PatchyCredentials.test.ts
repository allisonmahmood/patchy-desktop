import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  makeCredentials,
  RefreshRefused,
  type StoredPair,
  type TokenEndpoint,
  type TokenSet,
} from "./PatchyCredentials.ts";

const HOUR = 60 * 60_000;

/** Patchy's token endpoint as it behaves: each use rotates; a retry within a minute gets the same successor; a later reuse ends the chain. */
const fakePatchy = (
  options: {
    readonly gate?: Deferred.Deferred<void>;
    readonly entered?: Deferred.Deferred<void>;
  } = {},
) => {
  const state = { current: "refresh-0", rotations: 0, ended: false, calls: 0 };
  const rotated = new Map<string, { readonly successor: TokenSet; readonly at: number }>();
  const endpoint: TokenEndpoint = {
    refresh: (_grant, token) =>
      Effect.gen(function* () {
        state.calls++;
        if (options.entered !== undefined) yield* Deferred.succeed(options.entered, undefined);
        if (options.gate !== undefined) yield* Deferred.await(options.gate);
        const now = yield* Clock.currentTimeMillis;
        if (state.ended) return yield* new RefreshRefused({});
        if (token === state.current) {
          state.rotations++;
          const successor = {
            accessToken: `access-${state.rotations}`,
            refreshToken: `refresh-${state.rotations}`,
            expiresAt: now + HOUR,
          };
          rotated.set(token, { successor, at: now });
          state.current = successor.refreshToken;
          return successor;
        }
        const replay = rotated.get(token);
        if (replay !== undefined && now - replay.at <= 60_000) return replay.successor;
        state.ended = true;
        return yield* new RefreshRefused({});
      }),
  };
  return { endpoint, state };
};

/** The store as a single slot; `crashes` saves die first, as a process killed mid-write. */
const memoryStore = (initial: StoredPair | undefined, crashes = 0) => {
  const slot = { saved: initial, crashes };
  return {
    slot,
    store: {
      load: Effect.sync(() => Option.fromNullishOr(slot.saved)),
      save: (pair: StoredPair) =>
        Effect.suspend(() => {
          if (slot.crashes > 0) {
            slot.crashes--;
            return Effect.die("the app stopped");
          }
          slot.saved = pair;
          return Effect.void;
        }),
      remove: Effect.sync(() => {
        slot.saved = undefined;
      }),
    },
  };
};

const pair0 = (expiresAt: number): StoredPair => ({
  instanceUrl: "http://brightline.localhost:4100",
  clientId: "https://desktop.example/client.json",
  issuer: "http://brightline.localhost:4100",
  tokenEndpoint: "http://127.0.0.1:4100/oauth/token",
  resource: "http://brightline.localhost:4100/mcp",
  accessToken: "access-0",
  refreshToken: "refresh-0",
  expiresAt,
  person: "Jordan Lee",
  company: "Brightline",
});

const owner = (patchy: ReturnType<typeof fakePatchy>, store: ReturnType<typeof memoryStore>) =>
  makeCredentials({ endpoint: patchy.endpoint, store: store.store, accepts: () => true });

describe("the one owner of the pair", () => {
  it.effect("two callers refused at once cause one rotation, and both get its token", () =>
    Effect.gen(function* () {
      const patchy = fakePatchy();
      const store = memoryStore(pair0(HOUR));
      const credentials = yield* owner(patchy, store);
      const refused = yield* credentials.access;
      const [a, b] = yield* Effect.all(
        [credentials.refreshAfter(refused), credentials.refreshAfter(refused)],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(patchy.state.calls, 1);
      assert.strictEqual(a.accessToken, "access-1");
      assert.strictEqual(b.accessToken, "access-1");
      assert.strictEqual(store.slot.saved?.refreshToken, "refresh-1");
    }),
  );

  it.effect("refreshes before Patchy would refuse the access token, not after", () =>
    Effect.gen(function* () {
      const patchy = fakePatchy();
      const store = memoryStore(pair0(HOUR));
      const credentials = yield* owner(patchy, store);
      yield* TestClock.adjust("58 minutes");
      assert.strictEqual((yield* credentials.access).accessToken, "access-0");
      yield* TestClock.adjust("90 seconds");
      assert.strictEqual((yield* credentials.access).accessToken, "access-1");
      assert.strictEqual(patchy.state.calls, 1);
    }),
  );

  it.effect(
    "a crash between Patchy rotating and the store finishing recovers within the minute",
    () =>
      Effect.gen(function* () {
        const patchy = fakePatchy();
        const store = memoryStore(pair0(HOUR), 1);
        const before = yield* owner(patchy, store);
        const exit = yield* before.refreshAfter(yield* before.access).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(exit));
        // Patchy rotated; the store still holds the spent refresh token.
        assert.strictEqual(patchy.state.rotations, 1);
        assert.strictEqual(store.slot.saved?.refreshToken, "refresh-0");

        yield* TestClock.adjust("50 seconds");
        const after = yield* owner(patchy, store);
        const access = yield* after.refreshAfter(yield* after.access);
        assert.strictEqual(access.accessToken, "access-1");
        assert.strictEqual(store.slot.saved?.refreshToken, "refresh-1");
        assert.isFalse(patchy.state.ended);
      }),
  );

  it.effect("past the minute, the reuse ends the connection and the person sees Reconnect", () =>
    Effect.gen(function* () {
      const patchy = fakePatchy();
      const store = memoryStore(pair0(HOUR), 1);
      const before = yield* owner(patchy, store);
      yield* before.refreshAfter(yield* before.access).pipe(Effect.exit);

      yield* TestClock.adjust("61 seconds");
      const after = yield* owner(patchy, store);
      const exit = yield* after.refreshAfter(yield* after.access).pipe(Effect.exit);
      assert.deepStrictEqual(
        Exit.isFailure(exit)
          ? exit.cause.reasons.map((reason) =>
              reason._tag === "Fail" ? reason.error._tag : reason._tag,
            )
          : [],
        ["ConnectionEnded"],
      );
      assert.strictEqual((yield* after.held).kind, "ended");
      assert.isUndefined(store.slot.saved);
    }),
  );

  it.effect(
    "a sign-out while Patchy answers a refresh wins: the late reply is never stored or handed out",
    () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const entered = yield* Deferred.make<void>();
        const patchy = fakePatchy({ gate, entered });
        const store = memoryStore(pair0(HOUR));
        const credentials = yield* owner(patchy, store);
        const refreshing = yield* Effect.forkChild(
          credentials.refreshAfter(yield* credentials.access),
        );
        yield* Deferred.await(entered);
        yield* credentials.signOut;
        yield* Deferred.succeed(gate, undefined);
        const exit = yield* Fiber.await(refreshing);
        assert.isTrue(Exit.isFailure(exit));
        assert.strictEqual((yield* credentials.held).kind, "none");
        assert.isUndefined(store.slot.saved);
        assert.isTrue(Exit.isFailure(yield* credentials.access.pipe(Effect.exit)));
      }),
  );

  it.effect(
    "a reply for a connection signed out and replaced since never overwrites the new one",
    () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const entered = yield* Deferred.make<void>();
        const patchy = fakePatchy({ gate, entered });
        const store = memoryStore(pair0(HOUR));
        const credentials = yield* owner(patchy, store);
        const refreshing = yield* Effect.forkChild(
          credentials.refreshAfter(yield* credentials.access),
        );
        yield* Deferred.await(entered);
        yield* credentials.signOut;
        const fresh = { ...pair0(HOUR), accessToken: "access-new", refreshToken: "refresh-new" };
        yield* credentials.connect(fresh);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.await(refreshing);
        assert.strictEqual(store.slot.saved?.refreshToken, "refresh-new");
        assert.strictEqual((yield* credentials.access).accessToken, "access-new");
      }),
  );

  it.effect("a test file's bearer has nothing to refresh with: Patchy's refusal ends it", () =>
    Effect.gen(function* () {
      const patchy = fakePatchy();
      const store = memoryStore(undefined);
      const credentials = yield* owner(patchy, store);
      yield* credentials.connect({ kind: "file", accessToken: "file-token" });
      const exit = yield* credentials.refreshAfter(yield* credentials.access).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      assert.strictEqual(patchy.state.calls, 0);
      assert.strictEqual((yield* credentials.held).kind, "ended");
    }),
  );

  it.effect("a pair stored for another instance or client is left alone, not used", () =>
    Effect.gen(function* () {
      const store = memoryStore(pair0(HOUR));
      const credentials = yield* makeCredentials({
        endpoint: fakePatchy().endpoint,
        store: store.store,
        accepts: (pair) => pair.instanceUrl === "https://cloud.patchyhq.com",
      });
      assert.strictEqual((yield* credentials.held).kind, "none");
      assert.strictEqual(store.slot.saved?.refreshToken, "refresh-0");
    }),
  );
});
