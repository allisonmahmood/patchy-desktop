// Patchy prototype: the one owner of the app's Patchy credential pair. The server process owns its
// home (ServerOwnership's lock), so this is the only holder: every call to Patchy asks it for the
// access token, and only it refreshes.
//
// - Refresh is one at a time. A waiter re-reads what is held first, so two callers that saw the same
//   expired token cause one rotation, and the second gets the first one's result.
// - Every change is fenced by a generation. A refresh commits only if the generation it started on
//   is still current, so a sign-out (or an ending) that lands while Patchy is answering wins: the
//   late reply is dropped, never stored, never handed out.
// - The new pair is stored (atomically, by the store) before the old one is dropped from memory. If
//   the app dies between Patchy rotating and the store finishing, the old refresh token is presented
//   again at the next start, and Patchy hands back the same successor within a minute of the
//   rotation; past that minute the reuse ends the connection, and the person sees Reconnect.
// - A refresh token Patchy refuses ends the connection here too: the pair is dropped and removed.
// - A token is never handed across sign-ins: a refusal under one generation is never retried with
//   another's token, so a call can't cross accounts.
// - Forgetting a pair (sign-out, an ending) writes a tombstone naming it before deleting it, so a
//   file that couldn't be deleted is still refused at the next start; a cleanup that did neither is
//   reported, and retried.
//
// PatchyAccount.ts builds this with the real token endpoint and store (`layer`); the tests build it
// with fakes and a test clock.
// @effect-diagnostics nodeBuiltinImport:off -- AES-GCM sealing of the stored pair with the desktop's key
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

/** An access token is refreshed this long before Patchy would refuse it. */
export const EARLY_REFRESH_MS = 60_000;

/** Where Patchy's authorization server is, for this app: what refresh and Reconnect need. */
export const Grant = Schema.Struct({
  instanceUrl: Schema.String,
  clientId: Schema.String,
  issuer: Schema.String,
  tokenEndpoint: Schema.String,
  /** Patchy MCP's door, named as `resource` on every token request. */
  resource: Schema.String,
});
export type Grant = typeof Grant.Type;

/** What the token endpoint hands back. `expiresAt` is in epoch milliseconds. */
export const TokenSet = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.String,
  expiresAt: Schema.Number,
});
export type TokenSet = typeof TokenSet.Type;

/** The stored pair, with where it refreshes and who it acts as once the connection said. */
export const StoredPair = Schema.Struct({
  ...Grant.fields,
  ...TokenSet.fields,
  person: Schema.NullOr(Schema.String),
  company: Schema.NullOr(Schema.String),
  /** Names this sign-in, so a tombstone can refuse it if its file outlives a sign-out. */
  pairId: Schema.String,
});
export type StoredPair = typeof StoredPair.Type;

/** The test file's bearer: no refresh token, so a refusal ends it. */
export interface FileBearer {
  readonly kind: "file";
  readonly accessToken: string;
}

/** What is held now. Every change moves `generation` on. */
export type Held =
  | { readonly kind: "none"; readonly generation: number }
  | { readonly kind: "ended"; readonly generation: number }
  | { readonly kind: "pair"; readonly generation: number; readonly pair: StoredPair }
  | { readonly kind: "file"; readonly generation: number; readonly bearer: FileBearer };

/** A token handed out, and the generation it belongs to. */
export interface Access {
  readonly generation: number;
  readonly accessToken: string;
}

/** Nothing is held: never signed in here, or signed out. */
export class NotSignedIn extends Schema.TaggedError<NotSignedIn>()("NotSignedIn", {}) {
  override get message() {
    return "This app isn't signed in to Patchy.";
  }
}

/** Patchy ended the connection: a refresh token it refused, or a token it refused after one refresh. */
export class ConnectionEnded extends Schema.TaggedError<ConnectionEnded>()("ConnectionEnded", {}) {
  override get message() {
    return "Patchy ended this app's connection.";
  }
}

/** The refused token was another sign-in's: the call isn't retried as whoever is signed in now. */
export class AccountChanged extends Schema.TaggedError<AccountChanged>()("AccountChanged", {}) {
  override get message() {
    return "The Patchy account in this app changed while this call was running.";
  }
}

/** Patchy couldn't be reached, or answered with something other than a token or a refusal. */
export class PatchyUnreachable extends Schema.TaggedError<PatchyUnreachable>()(
  "PatchyUnreachable",
  { cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message() {
    return "Patchy couldn't be reached.";
  }
}

/** The token endpoint refused a refresh token (`invalid_grant`): its connection is over. */
export class RefreshRefused extends Schema.TaggedError<RefreshRefused>()("RefreshRefused", {}) {}

/** How the owner reaches the token endpoint. */
export interface TokenEndpoint {
  readonly refresh: (
    grant: Grant,
    refreshToken: string,
  ) => Effect.Effect<TokenSet, RefreshRefused | PatchyUnreachable>;
}

/** Where the pair is kept between runs. `save` replaces it whole or not at all. */
export interface PairStore {
  /** The saved pair, unless a tombstone names it. */
  readonly load: Effect.Effect<Option.Option<StoredPair>>;
  readonly save: (pair: StoredPair) => Effect.Effect<void>;
  /** Makes `pair` unloadable (a tombstone, then deleting it): true once it can no longer load. */
  readonly forget: (pair: StoredPair) => Effect.Effect<boolean>;
}

export interface Credentials {
  readonly held: Effect.Effect<Held>;
  /** A token to call Patchy with now: refreshed first when it is about to expire. */
  readonly access: Effect.Effect<
    Access,
    NotSignedIn | ConnectionEnded | AccountChanged | PatchyUnreachable
  >;
  /**
   * After Patchy refused `rejected`: one refresh, unless another caller already replaced it, in
   * which case its replacement. A file bearer can't refresh, so its refusal ends it.
   */
  readonly refreshAfter: (
    rejected: Access,
  ) => Effect.Effect<Access, NotSignedIn | ConnectionEnded | AccountChanged | PatchyUnreachable>;
  /** Ends the connection `rejected` came from, when Patchy refused even a fresh token. */
  readonly endAfter: (rejected: Access) => Effect.Effect<void>;
  /** A sign-in's pair (stored, then held) or the test file's bearer (held only). */
  readonly connect: (next: StoredPair | FileBearer) => Effect.Effect<number>;
  /** Who the connection acts as, once it reported it; kept only for the generation it came from. */
  readonly identify: (
    generation: number,
    identity: { readonly person: string; readonly company: string },
  ) => Effect.Effect<void>;
  /**
   * Drops the pair here at once, then forgets it in the store; wins over a refresh still waiting on
   * Patchy. True once the saved pair can no longer load; false leaves a cleanup to retry.
   */
  readonly signOut: Effect.Effect<boolean>;
  /** Retries a cleanup a sign-out or an ending couldn't finish: true once nothing is left to load. */
  readonly cleanup: Effect.Effect<boolean>;
}

const failFor = (held: Held): Effect.Effect<never, NotSignedIn | ConnectionEnded> =>
  held.kind === "ended" ? Effect.fail(new ConnectionEnded()) : Effect.fail(new NotSignedIn());

/**
 * The owner over a token endpoint and a store, starting from what the store holds for `grant`
 * (a pair for another instance or client is left alone, not used). `changed` hears every change.
 */
export const makeCredentials = Effect.fn("PatchyCredentials.make")(function* (input: {
  readonly endpoint: TokenEndpoint;
  readonly store: PairStore;
  /** The instance and client this launch signs in to; undefined when sign-in isn't available. */
  readonly accepts: ((pair: StoredPair) => boolean) | undefined;
  readonly changed?: ((held: Held) => void) | undefined;
}) {
  const { endpoint, store } = input;
  const loaded = input.accepts === undefined ? Option.none() : yield* store.load;
  const initial: Held =
    Option.isSome(loaded) && input.accepts?.(loaded.value) === true
      ? { kind: "pair", generation: 1, pair: loaded.value }
      : { kind: "none", generation: 0 };
  const state = yield* Ref.make<Held>(initial);
  // A pair dropped here whose store cleanup failed: it could still load at the next start.
  const unforgotten = yield* Ref.make<Option.Option<StoredPair>>(Option.none());
  // One refresh at a time; a short commit lock orders every change against the store.
  const refreshing = yield* Semaphore.make(1);
  const committing = yield* Semaphore.make(1);
  const set = (next: Held) =>
    Ref.set(state, next).pipe(Effect.tap(() => Effect.sync(() => input.changed?.(next))));

  const tokenOf = (held: Held): string | undefined =>
    held.kind === "pair"
      ? held.pair.accessToken
      : held.kind === "file"
        ? held.bearer.accessToken
        : undefined;

  /** Forgets a dropped pair in the store, keeping it to retry when that fails. */
  const forget = (pair: StoredPair) =>
    Effect.tap(store.forget(pair), (gone) =>
      Ref.set(unforgotten, gone ? Option.none() : Option.some(pair)),
    );

  /** Ends `generation`'s connection, if it is still the one held. */
  const end = (generation: number) =>
    committing.withPermits(1)(
      Effect.gen(function* () {
        const held = yield* Ref.get(state);
        if (held.generation !== generation || (held.kind !== "pair" && held.kind !== "file"))
          return;
        yield* set({ kind: "ended", generation: generation + 1 });
        if (held.kind === "pair") yield* forget(held.pair);
      }),
    );

  const refreshFrom = (rejected: Access) =>
    refreshing.withPermits(1)(
      Effect.gen(function* () {
        const held = yield* Ref.get(state);
        if (held.generation !== rejected.generation) {
          // Signed out (and maybe in as someone else) since the call began: never retry it as them.
          return yield* tokenOf(held) === undefined ? failFor(held) : new AccountChanged();
        }
        if (held.kind === "file") {
          // A file bearer has nothing to refresh with: the refusal was final.
          yield* end(held.generation);
          return yield* new ConnectionEnded();
        }
        if (held.kind !== "pair") return yield* failFor(held);
        const now = yield* Clock.currentTimeMillis;
        if (
          held.pair.accessToken !== rejected.accessToken &&
          held.pair.expiresAt - now > EARLY_REFRESH_MS
        ) {
          // Another caller refreshed while this one waited.
          return {
            generation: held.generation,
            accessToken: held.pair.accessToken,
          } satisfies Access;
        }
        const reply = yield* endpoint.refresh(held.pair, held.pair.refreshToken).pipe(
          Effect.catchTags({
            RefreshRefused: () =>
              end(held.generation).pipe(Effect.andThen(Effect.fail(new ConnectionEnded()))),
          }),
        );
        return yield* committing.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* Ref.get(state);
            // Signed out or ended while Patchy answered: the reply is dropped, never stored.
            if (current.generation !== held.generation || current.kind !== "pair") {
              return yield* failFor(current);
            }
            const next: StoredPair = { ...current.pair, ...reply };
            yield* store.save(next);
            yield* set({ kind: "pair", generation: current.generation, pair: next });
            return {
              generation: current.generation,
              accessToken: next.accessToken,
            } satisfies Access;
          }),
        );
      }),
    );

  const access = Effect.gen(function* () {
    const held = yield* Ref.get(state);
    if (held.kind === "file") {
      return { generation: held.generation, accessToken: held.bearer.accessToken } satisfies Access;
    }
    if (held.kind !== "pair") return yield* failFor(held);
    const now = yield* Clock.currentTimeMillis;
    if (held.pair.expiresAt - now > EARLY_REFRESH_MS) {
      return { generation: held.generation, accessToken: held.pair.accessToken } satisfies Access;
    }
    return yield* refreshFrom({ generation: held.generation, accessToken: held.pair.accessToken });
  });

  return {
    held: Ref.get(state),
    access,
    refreshAfter: refreshFrom,
    endAfter: (rejected) =>
      Effect.flatMap(Ref.get(state), (held) =>
        held.generation === rejected.generation && tokenOf(held) === rejected.accessToken
          ? end(held.generation)
          : Effect.void,
      ),
    connect: (next) =>
      committing.withPermits(1)(
        Effect.gen(function* () {
          const held = yield* Ref.get(state);
          const generation = held.generation + 1;
          if ("kind" in next) {
            yield* set({ kind: "file", generation, bearer: next });
          } else {
            // Saving replaces whatever a failed cleanup left behind.
            yield* store.save(next);
            yield* Ref.set(unforgotten, Option.none());
            yield* set({ kind: "pair", generation, pair: next });
          }
          return generation;
        }),
      ),
    identify: (generation, identity) =>
      committing.withPermits(1)(
        Effect.gen(function* () {
          const held = yield* Ref.get(state);
          if (held.kind !== "pair" || held.generation !== generation) return;
          if (held.pair.person === identity.person && held.pair.company === identity.company)
            return;
          const next: StoredPair = { ...held.pair, ...identity };
          yield* store.save(next);
          yield* set({ kind: "pair", generation, pair: next });
        }),
      ),
    signOut: committing.withPermits(1)(
      Effect.gen(function* () {
        const held = yield* Ref.get(state);
        yield* set({ kind: "none", generation: held.generation + 1 });
        if (held.kind === "pair") return yield* forget(held.pair);
        const pending = yield* Ref.get(unforgotten);
        return Option.isNone(pending) ? true : yield* forget(pending.value);
      }),
    ),
    cleanup: committing.withPermits(1)(
      Effect.flatMap(Ref.get(unforgotten), (pending) =>
        Option.isNone(pending) ? Effect.succeed(true) : forget(pending.value),
      ),
    ),
  } satisfies Credentials;
});

const TokenAnswer = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
  expires_in: Schema.Number,
});
const decodeTokenAnswer = Schema.decodeUnknownOption(TokenAnswer);
const ErrorAnswer = Schema.Struct({ error: Schema.String });
const decodeErrorAnswer = Schema.decodeUnknownOption(ErrorAnswer);

/**
 * Requests that carry a code or a token follow no redirect: a 3xx is an answer like any other, so
 * nothing is sent on to an address Patchy didn't advertise.
 */
export const withoutRedirects = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, FetchHttpClient.RequestInit, { redirect: "manual" });

/** How long a token request may take before it counts as Patchy unreachable. */
const TOKEN_REQUEST_DEADLINE = Duration.seconds(20);

/**
 * One request to Patchy's token endpoint, as form fields. A token set, `invalid_grant` (the code or
 * refresh token is spent, expired or ended), or unreachable for anything else, a 429 or a redirect
 * included.
 */
export const tokenRequest = Effect.fn("PatchyCredentials.tokenRequest")(function* (
  tokenEndpoint: string,
  fields: Readonly<Record<string, string>>,
) {
  const http = yield* HttpClient.HttpClient;
  const sentAt = yield* Clock.currentTimeMillis;
  const response = yield* http
    .execute(
      HttpClientRequest.post(tokenEndpoint).pipe(
        HttpClientRequest.setHeader("accept", "application/json"),
        HttpClientRequest.bodyUrlParams(fields),
      ),
    )
    .pipe(
      withoutRedirects,
      Effect.timeoutOrElse({
        duration: TOKEN_REQUEST_DEADLINE,
        orElse: () => Effect.fail(new PatchyUnreachable({})),
      }),
      Effect.mapError((cause) =>
        cause._tag === "PatchyUnreachable" ? cause : new PatchyUnreachable({ cause }),
      ),
    );
  const body = yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
  if (response.status === 200) {
    const answer = decodeTokenAnswer(body);
    if (Option.isNone(answer)) return yield* new PatchyUnreachable({});
    return {
      accessToken: answer.value.access_token,
      refreshToken: answer.value.refresh_token,
      expiresAt: sentAt + answer.value.expires_in * 1000,
    } satisfies TokenSet;
  }
  const error = decodeErrorAnswer(body);
  if (response.status === 400 && Option.isSome(error) && error.value.error === "invalid_grant") {
    return yield* new RefreshRefused({});
  }
  return yield* new PatchyUnreachable({});
});

/** The real token endpoint: a refresh names the client and the door, as consent did. */
export const httpTokenEndpoint = Effect.map(HttpClient.HttpClient, (http): TokenEndpoint => ({
  refresh: (grant, refreshToken) =>
    tokenRequest(grant.tokenEndpoint, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: grant.clientId,
      resource: grant.resource,
    }).pipe(Effect.provideService(HttpClient.HttpClient, http)),
}));

// The desktop app hands the server a key it keeps in the OS's encrypted storage (Electron's
// safeStorage), over the bootstrap channel, never the environment (apps/desktop/src/patchy).
let sealingKey: Uint8Array | undefined;

/**
 * The desktop's key for the stored pair, from the server's bootstrap. Hook: cli/config.ts. Without
 * one (the browser client, or no OS store), the pair is a permission-protected file only.
 */
export function setPatchyCredentialKey(encoded: string | undefined): void {
  const key = encoded === undefined ? undefined : Buffer.from(encoded, "base64");
  sealingKey = key !== undefined && key.length === 32 ? key : undefined;
}

const SECRET_NAME = "patchy-connection";
/** Names the last pair a sign-out or an ending forgot; a saved pair it names never loads. */
const TOMBSTONE_NAME = "patchy-connection-forgotten";
const Envelope = Schema.Union([
  Schema.Struct({ v: Schema.Literal(1), sealed: Schema.String }),
  Schema.Struct({ v: Schema.Literal(1), plain: StoredPair }),
]);
const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope));
const decodePair = Schema.decodeUnknownOption(Schema.fromJsonString(StoredPair));

const seal = (key: Uint8Array, text: string) => {
  const iv = NodeCrypto.randomBytes(12);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  const sealed = Buffer.concat([cipher.update(text, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return `${iv.toString("base64")}.${sealed.toString("base64")}`;
};

const unseal = (key: Uint8Array, value: string): string | undefined => {
  try {
    const [iv, body] = value.split(".");
    if (iv === undefined || body === undefined) return undefined;
    const bytes = Buffer.from(body, "base64");
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
    decipher.setAuthTag(bytes.subarray(bytes.length - 16));
    return Buffer.concat([
      decipher.update(bytes.subarray(0, bytes.length - 16)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return undefined;
  }
};

/**
 * The pair in the server's own secret store (a 0600 file in a 0700 folder, replaced atomically),
 * sealed with the desktop's key when there is one. A sealed pair this run can't open (another key,
 * or no key) reads as signed out and is left where it is; so does one a tombstone names.
 */
export const secretPairStore = Effect.map(
  ServerSecretStore.ServerSecretStore,
  (secrets): PairStore => ({
    load: Effect.gen(function* () {
      const forgotten = yield* secrets.get(TOMBSTONE_NAME);
      const tombstone = Option.map(forgotten, (bytes) => new TextDecoder().decode(bytes));
      const saved = yield* secrets.get(SECRET_NAME);
      return Option.flatMap(saved, (bytes) => {
        const envelope = decodeEnvelope(new TextDecoder().decode(bytes));
        if (Option.isNone(envelope)) return Option.none();
        const pair =
          "plain" in envelope.value
            ? Option.some(envelope.value.plain)
            : sealingKey === undefined
              ? Option.none()
              : Option.flatMap(
                  Option.fromNullishOr(unseal(sealingKey, envelope.value.sealed)),
                  decodePair,
                );
        return Option.filter(
          pair,
          (found) => Option.isNone(tombstone) || tombstone.value !== found.pairId,
        );
      });
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Patchy's stored sign-in couldn't be read", { reason: error._tag }).pipe(
          Effect.as(Option.none<StoredPair>()),
        ),
      ),
    ),
    save: (pair) => {
      const text = JSON.stringify(pair);
      const envelope =
        sealingKey === undefined ? { v: 1, plain: pair } : { v: 1, sealed: seal(sealingKey, text) };
      return secrets.set(SECRET_NAME, new TextEncoder().encode(JSON.stringify(envelope))).pipe(
        // The new pair is the only valid one now (the old refresh token is spent), so it stays in
        // memory even when the disk refuses it; a restart before the next save means Reconnect.
        Effect.catch((error) =>
          Effect.logWarning("Patchy's sign-in couldn't be saved", { reason: error._tag }),
        ),
      );
    },
    forget: Effect.fn("PatchyCredentials.forget")(
      function* (pair: StoredPair) {
        const buried = yield* secrets
          .set(TOMBSTONE_NAME, new TextEncoder().encode(pair.pairId))
          .pipe(Effect.as(true));
        const removed = yield* secrets.remove(SECRET_NAME).pipe(
          Effect.as(true),
          Effect.catch((error) =>
            Effect.logWarning("Patchy's stored sign-in couldn't be removed", {
              reason: error._tag,
            }).pipe(Effect.as(false)),
          ),
        );
        return buried || removed;
      },
      Effect.catch((error) =>
        // The tombstone failed: only deleting the file makes the pair unloadable now.
        secrets.remove(SECRET_NAME).pipe(
          Effect.as(true),
          Effect.catch(() =>
            Effect.logWarning("Patchy's stored sign-in couldn't be forgotten", {
              reason: error._tag,
            }).pipe(Effect.as(false)),
          ),
        ),
      ),
    ),
  }),
);
