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
//
// PatchyAccount.ts builds this with the real token endpoint and store (`layer`); the tests build it
// with fakes and a test clock.
// @effect-diagnostics nodeBuiltinImport:off -- AES-GCM sealing of the stored pair with the desktop's key
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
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
  readonly load: Effect.Effect<Option.Option<StoredPair>>;
  readonly save: (pair: StoredPair) => Effect.Effect<void>;
  readonly remove: Effect.Effect<void>;
}

export interface Credentials {
  readonly held: Effect.Effect<Held>;
  /** A token to call Patchy with now: refreshed first when it is about to expire. */
  readonly access: Effect.Effect<Access, NotSignedIn | ConnectionEnded | PatchyUnreachable>;
  /**
   * After Patchy refused `rejected`: one refresh, unless another caller already replaced it, in
   * which case its replacement. A file bearer can't refresh, so its refusal ends it.
   */
  readonly refreshAfter: (
    rejected: Access,
  ) => Effect.Effect<Access, NotSignedIn | ConnectionEnded | PatchyUnreachable>;
  /** Ends the connection `rejected` came from, when Patchy refused even a fresh token. */
  readonly endAfter: (rejected: Access) => Effect.Effect<void>;
  /** A sign-in's pair (stored, then held) or the test file's bearer (held only). */
  readonly connect: (next: StoredPair | FileBearer) => Effect.Effect<number>;
  /** Who the connection acts as, once it reported it; kept only for the generation it came from. */
  readonly identify: (
    generation: number,
    identity: { readonly person: string; readonly company: string },
  ) => Effect.Effect<void>;
  /** Drops the pair here at once, then from the store. Wins over a refresh still waiting on Patchy. */
  readonly signOut: Effect.Effect<void>;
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

  /** Ends `generation`'s connection, if it is still the one held. */
  const end = (generation: number) =>
    committing.withPermits(1)(
      Effect.gen(function* () {
        const held = yield* Ref.get(state);
        if (held.generation !== generation || (held.kind !== "pair" && held.kind !== "file"))
          return;
        yield* set({ kind: "ended", generation: generation + 1 });
        if (held.kind === "pair") yield* store.remove;
      }),
    );

  const refreshFrom = (rejected: Access) =>
    refreshing.withPermits(1)(
      Effect.gen(function* () {
        const held = yield* Ref.get(state);
        if (held.generation !== rejected.generation) {
          // The refused token was another connection's (signed out and in since): use this one's.
          const token = tokenOf(held);
          if (token === undefined) return yield* failFor(held);
          return { generation: held.generation, accessToken: token } satisfies Access;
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
            yield* store.save(next);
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
        yield* store.remove;
      }),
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
 * One request to Patchy's token endpoint, as form fields. A token set, `invalid_grant` (the code or
 * refresh token is spent, expired or ended), or unreachable for anything else, a 429 included.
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
    .pipe(Effect.mapError((cause) => new PatchyUnreachable({ cause })));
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
 * or no key) reads as signed out and is left where it is.
 */
export const secretPairStore = Effect.map(
  ServerSecretStore.ServerSecretStore,
  (secrets): PairStore => ({
    load: secrets.get(SECRET_NAME).pipe(
      Effect.map(
        Option.flatMap((bytes) => {
          const envelope = decodeEnvelope(new TextDecoder().decode(bytes));
          if (Option.isNone(envelope)) return Option.none();
          if ("plain" in envelope.value) return Option.some(envelope.value.plain);
          const opened =
            sealingKey === undefined ? undefined : unseal(sealingKey, envelope.value.sealed);
          return opened === undefined ? Option.none() : decodePair(opened);
        }),
      ),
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
    remove: secrets
      .remove(SECRET_NAME)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Patchy's stored sign-in couldn't be removed", { reason: error._tag }),
        ),
      ),
  }),
);
