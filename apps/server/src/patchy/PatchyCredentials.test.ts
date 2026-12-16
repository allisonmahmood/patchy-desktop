import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { SecretStorePersistError, SecretStoreRemoveError } from "../auth/ServerSecretStore.ts";
import {
  type Credentials,
  makeCredentials,
  RefreshRefused,
  type PairStore,
  makeSecretPairStore,
  type StoredPair,
  type TokenEndpoint,
  tokenRequest,
  type TokenSet,
} from "./PatchyCredentials.ts";

const HOUR = 60 * 60_000;

/** A token for the sign-in held now, as a caller bound to it asks. */
const accessNow = (credentials: Credentials) =>
  Effect.flatMap(credentials.held, (held) => credentials.access(held.generation));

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
      load: Effect.sync(() => ({
        pair: Option.fromNullishOr(slot.saved),
        windowLogout: undefined,
      })),
      save: (pair: StoredPair) =>
        Effect.suspend(() => {
          if (slot.crashes > 0) {
            slot.crashes--;
            return Effect.die("the app stopped");
          }
          slot.saved = pair;
          return Effect.succeed(true);
        }),
      forget: () =>
        Effect.sync(() => {
          slot.saved = undefined;
          return true;
        }),
    },
  };
};

/**
 * The server's secret store in memory, for the real pair store over it. `failing` names the
 * operations that fail, each as many times as its count, then work.
 */
const memorySecrets = (failing: { set?: number; remove?: number } = {}) => {
  const files = new Map<string, Uint8Array>();
  const left = { set: failing.set ?? 0, remove: failing.remove ?? 0 };
  const service = makeSecretPairStore({
    get: (name) => Effect.sync(() => Option.fromNullishOr(files.get(name))),
    set: (name, value) =>
      Effect.suspend(() => {
        if (left.set > 0) {
          left.set--;
          return Effect.fail(new SecretStorePersistError({ resource: name, cause: "disk full" }));
        }
        files.set(name, value);
        return Effect.void;
      }),
    remove: (name) =>
      Effect.suspend(() => {
        if (left.remove > 0) {
          left.remove--;
          return Effect.fail(new SecretStoreRemoveError({ resource: name, cause: "busy" }));
        }
        files.delete(name);
        return Effect.void;
      }),
  });
  return {
    files,
    left,
    store: Effect.succeed(service),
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
  it.effect("drops direct grants when replacing or ending a sign-in, never on refresh", () =>
    Effect.gen(function* () {
      const pair = { ...pair0(HOUR), directorySession: "grant-a" };
      const { store, slot } = memoryStore(pair);
      let revoked = 0;
      const credentials = yield* makeCredentials({
        endpoint: fakePatchy().endpoint,
        store,
        accepts: () => true,
        onDisconnect: Effect.sync(() => {
          revoked++;
        }),
      });
      yield* credentials.refreshAfter(yield* accessNow(credentials));
      assert.strictEqual(slot.saved?.directorySession, "grant-a");
      assert.strictEqual(revoked, 0);
      yield* credentials.connect({ ...pair, directorySession: "grant-b" });
      assert.strictEqual(revoked, 1);
      yield* credentials.signOut(pair.instanceUrl);
      assert.strictEqual(revoked, 2);
    }),
  );

  it.effect("two callers refused at once cause one rotation, and both get its token", () =>
    Effect.gen(function* () {
      const patchy = fakePatchy();
      const store = memoryStore(pair0(HOUR));
      const credentials = yield* owner(patchy, store);
      const refused = yield* accessNow(credentials);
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
      assert.strictEqual((yield* accessNow(credentials)).accessToken, "access-0");
      yield* TestClock.adjust("90 seconds");
      assert.strictEqual((yield* accessNow(credentials)).accessToken, "access-1");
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
        const exit = yield* before.refreshAfter(yield* accessNow(before)).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(exit));
        // Patchy rotated; the store still holds the spent refresh token.
        assert.strictEqual(patchy.state.rotations, 1);
        assert.strictEqual(store.slot.saved?.refreshToken, "refresh-0");

        yield* TestClock.adjust("50 seconds");
        const after = yield* owner(patchy, store);
        const access = yield* after.refreshAfter(yield* accessNow(after));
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
      yield* before.refreshAfter(yield* accessNow(before)).pipe(Effect.exit);

      yield* TestClock.adjust("61 seconds");
      const after = yield* owner(patchy, store);
      const exit = yield* after.refreshAfter(yield* accessNow(after)).pipe(Effect.exit);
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
          credentials.refreshAfter(yield* accessNow(credentials)),
        );
        yield* Deferred.await(entered);
        yield* credentials.signOut("http://brightline.localhost:4100");
        yield* Deferred.succeed(gate, undefined);
        const exit = yield* Fiber.await(refreshing);
        assert.isTrue(Exit.isFailure(exit));
        assert.strictEqual((yield* credentials.held).kind, "none");
        assert.isUndefined(store.slot.saved);
        assert.isTrue(Exit.isFailure(yield* accessNow(credentials).pipe(Effect.exit)));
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
          credentials.refreshAfter(yield* accessNow(credentials)),
        );
        yield* Deferred.await(entered);
        yield* credentials.signOut("http://brightline.localhost:4100");
        const fresh = { ...pair0(HOUR), accessToken: "access-new", refreshToken: "refresh-new" };
        yield* credentials.connect(fresh);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.await(refreshing);
        assert.strictEqual(store.slot.saved?.refreshToken, "refresh-new");
        assert.strictEqual((yield* accessNow(credentials)).accessToken, "access-new");
      }),
  );

  it.effect("a call refused under one sign-in is never retried with the next one's token", () =>
    Effect.gen(function* () {
      const patchy = fakePatchy();
      const store = memoryStore(pair0(HOUR));
      const credentials = yield* owner(patchy, store);
      const asJordan = yield* accessNow(credentials);
      yield* credentials.signOut("http://brightline.localhost:4100");
      yield* credentials.connect({
        ...pair0(HOUR),
        accessToken: "access-priya",
        refreshToken: "refresh-priya",
        person: "Priya Shah",
      });
      const exit = yield* credentials.refreshAfter(asJordan).pipe(Effect.exit);
      assert.deepStrictEqual(
        Exit.isFailure(exit)
          ? exit.cause.reasons.map((reason) =>
              reason._tag === "Fail" ? reason.error._tag : reason._tag,
            )
          : [],
        ["AccountChanged"],
      );
      assert.strictEqual(patchy.state.calls, 0);
      // Within one sign-in a refreshed token is still shared.
      assert.strictEqual((yield* accessNow(credentials)).accessToken, "access-priya");
    }),
  );

  it.effect(
    "a caller bound to an earlier sign-in is refused before anything is read or refreshed",
    () =>
      Effect.gen(function* () {
        const patchy = fakePatchy();
        // Both tokens are about to expire: a call as either would refresh first.
        const credentials = yield* owner(patchy, memoryStore(pair0(30_000)));
        const asJordan = (yield* credentials.held).generation;
        yield* credentials.signOut("http://brightline.localhost:4100");
        yield* credentials.connect({
          ...pair0(30_000),
          accessToken: "access-priya",
          refreshToken: "refresh-priya",
          person: "Priya Shah",
        });
        const exit = yield* credentials.access(asJordan).pipe(Effect.exit);
        assert.deepStrictEqual(
          Exit.isFailure(exit)
            ? exit.cause.reasons.map((reason) =>
                reason._tag === "Fail" ? reason.error._tag : reason._tag,
              )
            : [],
          ["AccountChanged"],
        );
        assert.strictEqual(patchy.state.calls, 0);
      }),
  );

  it.effect("a test file's bearer has nothing to refresh with: Patchy's refusal ends it", () =>
    Effect.gen(function* () {
      const patchy = fakePatchy();
      const store = memoryStore(undefined);
      const credentials = yield* owner(patchy, store);
      yield* credentials.connect({ kind: "file", accessToken: "file-token" });
      const exit = yield* credentials.refreshAfter(yield* accessNow(credentials)).pipe(Effect.exit);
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

describe("forgetting the pair", () => {
  const ownerOver = (store: PairStore) =>
    makeCredentials({ endpoint: fakePatchy().endpoint, store, accepts: () => true });
  const heldBy = (store: PairStore) =>
    Effect.map(
      Effect.flatMap(ownerOver(store), (credentials) => credentials.held),
      (held) => (held.kind === "pair" ? (held.pair.person ?? "pair") : held.kind),
    );
  const jordan = pair0(HOUR);
  const priya: StoredPair = { ...pair0(HOUR), accessToken: "access-priya", person: "Priya Shah" };

  it.effect("a run of disk failures across two sign-ins never brings the older one back", () =>
    Effect.gen(function* () {
      const secrets = memorySecrets();
      const store = yield* secrets.store;
      const credentials = yield* ownerOver(store);
      yield* credentials.connect(jordan);
      // "Signed out" can't be written: no record is as good.
      secrets.left.set = 1;
      assert.isTrue(yield* credentials.signOut("http://brightline.localhost:4100"));
      assert.strictEqual(yield* heldBy(store), "none");
      // Priya's pair can't be saved: she is held in memory only.
      secrets.left.set = 1;
      yield* credentials.connect(priya);
      // Her sign-out can neither write nor delete: it says so.
      secrets.left.set = 1;
      secrets.left.remove = 1;
      assert.isFalse(yield* credentials.signOut("http://brightline.localhost:4100"));
      // A restart loads neither of them.
      assert.strictEqual(yield* heldBy(store), "none");
      assert.isTrue(yield* credentials.cleanup);
      assert.strictEqual(yield* heldBy(store), "none");
    }),
  );

  it.effect(
    "a sign-out that could neither write nor delete says so, and its retry finishes it",
    () =>
      Effect.gen(function* () {
        const secrets = memorySecrets();
        const store = yield* secrets.store;
        const credentials = yield* ownerOver(store);
        yield* credentials.connect(jordan);
        secrets.left.set = 1;
        secrets.left.remove = 1;
        assert.isFalse(yield* credentials.signOut("http://brightline.localhost:4100"));
        // Calls stop at once whatever the disk did; a restart now would load the pair, as it says.
        assert.strictEqual((yield* credentials.held).kind, "none");
        assert.isTrue(yield* credentials.cleanupPending);
        assert.strictEqual(yield* heldBy(store), "Jordan Lee");
        assert.isTrue(yield* credentials.cleanup);
        assert.isFalse(yield* credentials.cleanupPending);
        assert.strictEqual(yield* heldBy(store), "none");
        // The one record is "signed out", not a second file beside the pair.
        assert.deepStrictEqual([...secrets.files.keys()], ["patchy-connection"]);
      }),
  );

  it.effect(
    "a sign-out's window logout survives a quit, for its origin, cleared by its own id",
    () =>
      Effect.gen(function* () {
        const secrets = memorySecrets();
        const store = yield* secrets.store;
        const credentials = yield* ownerOver(store);
        yield* credentials.connect(jordan);
        assert.isUndefined(yield* credentials.windowLogout);
        assert.isTrue(yield* credentials.signOut("http://brightline.localhost:4100"));
        const pending = yield* credentials.windowLogout;
        assert.strictEqual(pending?.origin, "http://brightline.localhost:4100");
        // The app quits before the window's logout finishes: the next start still knows, and where.
        const restarted = yield* ownerOver(store);
        assert.strictEqual((yield* restarted.held).kind, "none");
        assert.deepStrictEqual(yield* restarted.windowLogout, pending);
        // An older id (another window's stale one) changes nothing; its own clears it, once or twice.
        yield* restarted.windowLoggedOut("an-older-logout");
        assert.deepStrictEqual(yield* restarted.windowLogout, pending);
        yield* restarted.windowLoggedOut(pending!.id);
        yield* restarted.windowLoggedOut(pending!.id);
        assert.isUndefined(yield* restarted.windowLogout);
        assert.isUndefined(yield* (yield* ownerOver(store)).windowLogout);
        assert.strictEqual(yield* heldBy(store), "none");
      }),
  );

  it.effect("a sign-in after a sign-out replaces the record and loads", () =>
    Effect.gen(function* () {
      const secrets = memorySecrets();
      const store = yield* secrets.store;
      const credentials = yield* ownerOver(store);
      yield* credentials.connect(jordan);
      yield* credentials.signOut("http://brightline.localhost:4100");
      yield* credentials.connect(priya);
      assert.strictEqual(yield* heldBy(store), "Priya Shah");
    }),
  );
});

describe("the token endpoint", () => {
  it.effect("an answer whose body stalls counts as unreachable at the deadline", () =>
    Effect.gen(function* () {
      const stalled = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(new ReadableStream({ pull: () => {} }))),
        ),
      );
      const pending = yield* Effect.forkChild(
        tokenRequest("http://127.0.0.1:4100/oauth/token", { grant_type: "refresh_token" }).pipe(
          Effect.provideService(HttpClient.HttpClient, stalled),
          Effect.flip,
        ),
      );
      yield* TestClock.adjust("20 seconds");
      assert.strictEqual((yield* Fiber.join(pending))._tag, "PatchyUnreachable");
    }),
  );
});
