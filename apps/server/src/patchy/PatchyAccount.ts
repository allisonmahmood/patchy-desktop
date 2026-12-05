// Patchy prototype: the app's Patchy account (PATCHY.md › Signing in to Patchy): the credential
// pair's owner, sign-in, and the one way the server calls Patchy (`forward`: the current token, one
// refresh on a refusal). Every change is mirrored to setPatchyConnection, so everything follows live.
// Provided with Assistants.layer, beside PatchyApps.
import {
  type PatchyPatch,
  type PatchyPatchList,
  type PatchyProblem,
  type PatchySignInStarted,
  type PatchyStatus,
} from "@patchy-desktop/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  connectionFromFile,
  type PatchyConnection,
  patchyProjectsFolder,
  readConnectionFile,
  setPatchyConnection,
} from "./PatchyConnection.ts";
import * as PatchyApps from "./PatchyApps.ts";
import {
  type Access,
  type AccountChanged,
  type ConnectionEnded,
  type Credentials,
  type NotSignedIn,
  type PatchyUnreachable,
  type Held,
  httpTokenEndpoint,
  makeCredentials,
  secretPairStore,
  tokenRequest,
  withoutRedirects,
} from "./PatchyCredentials.ts";
import { readablePatchName } from "./PatchyProjects.ts";
import {
  ANSWER_WAIT_MS,
  authorizeUrl,
  configuredClientId,
  configuredInstance,
  discover,
  endpointsAllowed,
  freshSecrets,
  grantOf,
  listen,
  replyText,
  SignInFailed,
} from "./PatchySignIn.ts";

/** What forwarding one request to Patchy came to. */
export type Forwarded =
  | { readonly kind: "answer"; readonly response: HttpClientResponse.HttpClientResponse }
  | { readonly kind: "notSignedIn" }
  | { readonly kind: "ended" }
  | { readonly kind: "offline" }
  /** Refused under one sign-in and signed in again since: not sent again as the new account. */
  | { readonly kind: "accountChanged" };

/** How long one forwarded call may take; Patchy's slowest handlers answer well inside it. */
const FORWARD_DEADLINE = Duration.minutes(3);

/**
 * One sign-in attempt at a time. Each gets an id when it starts; a cancel or a newer start ends the
 * one before (its listener closes with its fiber), and only the current id may commit or clear
 * itself, so overlapping starts, cancels and finishes never act for one another.
 */
export const makeAttempts = Effect.gen(function* () {
  const committing = yield* Semaphore.make(1);
  const current = yield* Ref.make<
    { readonly id: number; readonly fiber?: Fiber.Fiber<unknown, unknown> } | undefined
  >(undefined);
  let nextId = 0;
  const stop = (held: { readonly fiber?: Fiber.Fiber<unknown, unknown> } | undefined) =>
    held?.fiber === undefined ? Effect.void : Fiber.interrupt(held.fiber).pipe(Effect.asVoid);
  return {
    /** Starts a new attempt and ends any before it: the new attempt's id. */
    reserve: committing
      .withPermits(1)(
        Effect.flatMap(
          Effect.sync(() => ++nextId),
          (id) => Effect.map(Ref.getAndSet(current, { id }), (old) => ({ id, old })),
        ),
      )
      .pipe(
        Effect.tap(({ old }) => stop(old)),
        Effect.map(({ id }) => id),
      ),
    isCurrent: (id: number) => Effect.map(Ref.get(current), (held) => held?.id === id),
    /** Gives the attempt its running fiber; false, and the fiber stopped, if it ended meanwhile. */
    attach: (id: number, fiber: Fiber.Fiber<unknown, unknown>) =>
      committing
        .withPermits(1)(
          Ref.modify(current, (held) =>
            held?.id === id ? ([true, { id, fiber }] as const) : ([false, held] as const),
          ),
        )
        .pipe(Effect.tap((attached) => (attached ? Effect.void : Fiber.interrupt(fiber)))),
    /** Runs `effect` only while `id` is current, with no cancel landing in between. */
    whileCurrent: <A, E, R>(id: number, effect: Effect.Effect<A, E, R>) =>
      committing.withPermits(1)(
        Effect.flatMap(Ref.get(current), (held) =>
          held?.id === id ? Effect.asSome(effect) : Effect.succeed(Option.none<A>()),
        ),
      ),
    /** Clears `id` once it has finished; a newer attempt stays. */
    finish: (id: number) => Ref.update(current, (held) => (held?.id === id ? undefined : held)),
    cancel: committing.withPermits(1)(Ref.getAndSet(current, undefined)).pipe(Effect.flatMap(stop)),
    active: Effect.map(Ref.get(current), (held) => held !== undefined),
  };
});

/** The admins Patchy's agent access refusal names ("A", "A and B"), or null. */
export function adminsOf(message: string): string | null {
  return /admins? (?:is|are) ([^;.]+)/.exec(message)?.[1]?.trim() ?? null;
}

export class PatchyAccount extends Context.Service<
  PatchyAccount,
  {
    /** Where the connection stands, for the UI (patchy.status). */
    readonly status: Effect.Effect<PatchyStatus>;
    /** Starts a sign-in: Patchy's consent page for the client's embedded view, and where it answers. */
    readonly signIn: Effect.Effect<PatchySignInStarted, SignInFailed>;
    readonly cancelSignIn: Effect.Effect<void>;
    /**
     * Drops the connection here, at once; Patchy keeps listing it on Your agents. True once the
     * saved pair can no longer load; false leaves Sign out to retry (signOutIncomplete).
     */
    readonly signOut: Effect.Effect<boolean>;
    /** The patches the person can open, from Patchy MCP's find_patches, every page. */
    readonly listPatches: (refresh: boolean) => Effect.Effect<PatchyPatchList>;
    /** One request to Patchy's MCP door with the current token, refreshed once if refused. */
    readonly forward: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<Forwarded>;
    /** Patchy's door, where `forward` sends: undefined while not connected. */
    readonly doorUrl: Effect.Effect<string | undefined>;
    /** What a tool call through the door answered, so agent access off reaches the UI. */
    readonly noteToolResult: (result: unknown) => Effect.Effect<void>;
    /** The Patchy app behind the apps door, once an instance is set up. */
    readonly app: PatchyApps.AppConnection | undefined;
  }
>()("patchy-desktop/patchy/PatchyAccount") {}

/** How long a listed set of patches answers a client that didn't ask to refresh. */
const LIST_CACHE = Duration.seconds(2);
/** find_patches pages at most 50; this many pages is more than any company holds. */
const MAX_PAGES = 20;

const RefusalShape = Schema.Struct({
  error: Schema.Struct({ code: Schema.String, message: Schema.String }),
});
const decodeRefusal = Schema.decodeUnknownOption(RefusalShape);

/** Patchy's own refusal in a tool result: its code and words, or undefined. */
export function refusalOf(
  result: unknown,
): { readonly code: string; readonly message: string } | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const { isError, structuredContent } = result as {
    isError?: unknown;
    structuredContent?: unknown;
  };
  if (isError !== true) return undefined;
  return Option.getOrUndefined(
    Option.map(decodeRefusal(structuredContent), (refusal) => refusal.error),
  );
}

const FoundPatch = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  owner: Schema.String,
  address: Schema.String,
  tools: Schema.optionalKey(Schema.Array(Schema.Unknown)),
});
const FindAnswer = Schema.Struct({
  actingFor: Schema.Struct({ person: Schema.String, company: Schema.String }),
  patches: Schema.Array(FoundPatch),
  next: Schema.optionalKey(Schema.String),
});
const decodeFindAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(FindAnswer));

/** One page of find_patches as the sidebar's patches: the address is the key. */
export function patchesOf(answer: typeof FindAnswer.Type): ReadonlyArray<PatchyPatch> {
  return answer.patches.map((patch) => ({
    id: patch.address,
    name: patch.name,
    title: readablePatchName(patch.name),
    address: patch.address,
    tier: (patch.tools?.length ?? 0) > 0 ? 2 : 1,
    description: patch.description ?? "",
    owner: patch.owner,
  }));
}

/** The connection the synchronous readers see for what is held. */
const connectionOf = (held: Held): PatchyConnection | undefined => {
  if (held.kind === "pair") {
    return {
      source: "signIn",
      instanceUrl: held.pair.instanceUrl,
      homeUrl: `${held.pair.instanceUrl}/`,
      person: { name: held.pair.person, company: held.pair.company, email: null },
      mcp: { url: held.pair.resource },
    };
  }
  if (held.kind === "file") {
    const file = readConnectionFile().file;
    return file === undefined ? undefined : connectionFromFile(file);
  }
  return undefined;
};

/**
 * One request to Patchy with the owner's current token, bound to the sign-in it started under. A 401
 * gets one refresh and one more try (Patchy refuses a token before it runs anything, so a change is
 * never sent twice); a refresh across sign-ins is refused, never retried as the new account; a
 * second 401 ends the connection here, as Patchy has. No redirect is followed with a token.
 */
export const forwardThrough = (input: {
  readonly credentials: Credentials;
  readonly http: HttpClient.HttpClient;
  /** Heard when Patchy couldn't be reached. */
  readonly offline: Effect.Effect<void>;
  /** Heard when Patchy answered. */
  readonly answered: Effect.Effect<void>;
}) =>
  Effect.fn("PatchyAccount.forward")(function* (request: HttpClientRequest.HttpClientRequest) {
    const { credentials, http } = input;
    const attemptWith = (access: Access) =>
      http
        .execute(
          HttpClientRequest.setHeader(request, "authorization", `Bearer ${access.accessToken}`),
        )
        .pipe(
          withoutRedirects,
          Effect.timeoutOption(FORWARD_DEADLINE),
          Effect.orElseSucceed(() => Option.none<HttpClientResponse.HttpClientResponse>()),
        );
    const failed = (
      failure: NotSignedIn | ConnectionEnded | AccountChanged | PatchyUnreachable,
    ): Effect.Effect<Forwarded> => {
      switch (failure._tag) {
        case "PatchyUnreachable":
          return Effect.as(input.offline, { kind: "offline" });
        case "AccountChanged":
          return Effect.succeed({ kind: "accountChanged" });
        case "ConnectionEnded":
          return Effect.succeed({ kind: "ended" });
        default:
          return Effect.succeed({ kind: "notSignedIn" });
      }
    };
    const first = yield* credentials.access.pipe(Effect.result);
    if (first._tag === "Failure") return yield* failed(first.failure);
    let access = first.success;
    let response = yield* attemptWith(access);
    if (Option.isSome(response) && response.value.status === 401) {
      const refreshed = yield* credentials.refreshAfter(access).pipe(Effect.result);
      if (refreshed._tag === "Failure") return yield* failed(refreshed.failure);
      access = refreshed.success;
      response = yield* attemptWith(access);
      if (Option.isSome(response) && response.value.status === 401) {
        yield* credentials.endAfter(access);
        return { kind: "ended" } satisfies Forwarded;
      }
    }
    if (Option.isNone(response))
      return yield* Effect.as(input.offline, { kind: "offline" } as const);
    yield* input.answered;
    return { kind: "answer", response: response.value } satisfies Forwarded;
  });

export const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const layerScope = yield* Effect.scope;
  const instance = configuredInstance();
  const clientId = configuredClientId();
  const file = readConnectionFile().file;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const problem = yield* Ref.make<PatchyProblem | null>(null);
  const attempts = yield* makeAttempts;
  // A synchronous copy of what is held, for scrubbing answers, which can't wait on a Ref.
  let heldNow: Held = { kind: "none", generation: 0 };

  const credentials: Credentials = yield* makeCredentials({
    endpoint: yield* httpTokenEndpoint,
    store: yield* secretPairStore,
    // The test file wins; otherwise a pair stored for this instance and client.
    accepts:
      file !== undefined || instance === undefined || clientId === undefined
        ? undefined
        : (pair) =>
            pair.instanceUrl === instance &&
            pair.clientId === clientId &&
            endpointsAllowed(instance, pair),
    changed: (held) => {
      heldNow = held;
      setPatchyConnection(connectionOf(held), held.generation);
    },
  });
  if (file !== undefined) yield* credentials.connect({ kind: "file", accessToken: file.mcp.token });
  heldNow = yield* credentials.held;
  setPatchyConnection(connectionOf(heldNow), heldNow.generation);

  const setProblem = (next: PatchyProblem | null) => Ref.set(problem, next);
  /** Clears what a working call disproves: Patchy unreachable, or agent access off. */
  const clearTransient = Ref.update(problem, (current) =>
    current?.kind === "offline" ? null : current,
  );

  const doorUrl = Effect.map(credentials.held, (held) => connectionOf(held)?.mcp.url);

  const forward = forwardThrough({
    credentials,
    http,
    offline: setProblem({ kind: "offline", message: null }),
    answered: clearTransient,
  });

  /**
   * An HttpClient over `forward`, for the apps door's MCP client: not signed in and ended read as
   * Patchy's own 401, unreachable as a transport failure.
   */
  const doorClient = HttpClient.make((request) =>
    Effect.flatMap(forward(request), (forwarded) =>
      forwarded.kind === "answer"
        ? Effect.succeed(forwarded.response)
        : forwarded.kind === "offline" || forwarded.kind === "accountChanged"
          ? Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  description: "Patchy couldn't be reached",
                }),
              }),
            )
          : Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 401 })),
            ),
    ),
  );

  const currentSecrets = () =>
    heldNow.kind === "pair"
      ? [heldNow.pair.accessToken, heldNow.pair.refreshToken]
      : heldNow.kind === "file"
        ? [heldNow.bearer.accessToken]
        : [];

  const appUrl = file?.mcp.url ?? (instance === undefined ? undefined : `${instance}/mcp`);
  const app =
    appUrl === undefined
      ? undefined
      : yield* PatchyApps.makeMcpApp(PatchyApps.PATCHY_APP, {
          url: appUrl,
          secrets: currentSecrets,
        }).pipe(Effect.provideService(HttpClient.HttpClient, doorClient));

  const noteToolResult = (result: unknown) => {
    const refusal = refusalOf(result);
    if (refusal?.code === "agent_access_off") {
      // Patchy names the admins only in its sentence; their names are what the person needs.
      return setProblem({ kind: "agentAccessOff", message: adminsOf(refusal.message) });
    }
    if (
      typeof result === "object" &&
      result !== null &&
      (result as { isError?: unknown }).isError !== true
    ) {
      return Ref.update(problem, (current) =>
        current?.kind === "agentAccessOff" ? null : current,
      );
    }
    return Effect.void;
  };

  let listed:
    | { readonly generation: number; readonly at: number; readonly list: PatchyPatchList }
    | undefined;

  const listPatches = Effect.fn("PatchyAccount.listPatches")(function* (refresh: boolean) {
    const held = yield* credentials.held;
    if (app === undefined || (held.kind !== "pair" && held.kind !== "file")) {
      return { patches: [], error: null } satisfies PatchyPatchList;
    }
    const now = yield* Clock.currentTimeMillis;
    if (
      !refresh &&
      listed?.generation === held.generation &&
      now - listed.at < Duration.toMillis(LIST_CACHE)
    ) {
      return listed.list;
    }
    const kept = listed?.generation === held.generation ? listed.list.patches : [];
    const outcome = yield* Effect.gen(function* () {
      const listing = yield* app.tools(PatchyApps.LISTING_MAX_AGE_MS);
      const find = listing.tools.find((tool) => tool.name === "find_patches");
      if (find === undefined)
        return { patches: kept, error: "Patchy's tool list couldn't be read." };
      const patches: Array<PatchyPatch> = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const result = yield* app.call(find, cursor === undefined ? {} : { cursor });
        yield* noteToolResult({ isError: result.isError, structuredContent: result.structured });
        if (result.isError) {
          const refusal = refusalOf({ isError: true, structuredContent: result.structured });
          // Agent access off: Home still opens signed in; the sidebar says why the tools are gone.
          return { patches: [], error: refusal?.message ?? "Patchy refused to list the tools." };
        }
        const answer = decodeFindAnswer(result.texts[0] ?? "");
        if (Option.isNone(answer))
          return { patches: kept, error: "Patchy's patch list couldn't be read." };
        if (page === 0) {
          yield* credentials.identify(held.generation, answer.value.actingFor);
        }
        patches.push(...patchesOf(answer.value));
        cursor = answer.value.next;
        if (cursor === undefined) break;
      }
      return { patches, error: null };
    }).pipe(
      Effect.catchTags({
        PatchyAppsError: (error) =>
          Effect.succeed<PatchyPatchList>({ patches: kept, error: error.message }),
      }),
    );
    if (outcome.error === null) listed = { generation: held.generation, at: now, list: outcome };
    return outcome satisfies PatchyPatchList;
  });

  const cancelSignIn = attempts.cancel;

  const signIn = Effect.gen(function* () {
    if (file !== undefined || instance === undefined || clientId === undefined) {
      return yield* new SignInFailed({ reason: "unavailable" });
    }
    // Reserved before discovery, so a cancel, a sign-out or a newer start always has it to end.
    const id = yield* attempts.reserve;
    yield* setProblem(null);
    /** Sets a problem only while this attempt is the current one. */
    const report = (next: PatchyProblem | null) => attempts.whileCurrent(id, setProblem(next));
    const begun = yield* Effect.gen(function* () {
      const endpoints = yield* discover(instance);
      const secrets = yield* freshSecrets;
      const pairId = Base64Url.encode(yield* random.randomBytes(16));
      if (!(yield* attempts.isCurrent(id))) return yield* new SignInFailed({ reason: "cancelled" });
      const scope = yield* Scope.make();
      const listener = yield* listen({ state: secrets.state, issuer: endpoints.issuer }).pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
      return { endpoints, secrets, pairId, scope, listener };
    }).pipe(Effect.onError(() => attempts.finish(id)));
    const { endpoints, secrets, pairId, scope, listener } = begun;
    const grant = grantOf(instance, clientId, endpoints);
    const settle = Effect.gen(function* () {
      const arrived = yield* listener.arrived.pipe(
        Effect.timeoutOption(Duration.millis(ANSWER_WAIT_MS)),
      );
      if (Option.isNone(arrived)) return yield* report({ kind: "expired", message: null });
      const { callback, reply } = arrived.value;
      if (callback.kind === "denied") {
        reply({ kind: "page", text: replyText.cancelled });
        return yield* report({
          kind: callback.error === "access_denied" ? "cancelled" : "callbackFailed",
          message: null,
        });
      }
      if (callback.kind === "failed") {
        reply({ kind: "page", text: replyText.failed });
        return yield* report({ kind: "callbackFailed", message: null });
      }
      // At once, with the exact redirect: the code lives a minute and is never exchanged twice.
      const tokens = yield* tokenRequest(endpoints.tokenEndpoint, {
        grant_type: "authorization_code",
        code: callback.code,
        code_verifier: secrets.verifier,
        client_id: clientId,
        redirect_uri: listener.redirectUri,
        resource: endpoints.resource,
      }).pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.option);
      if (Option.isNone(tokens)) {
        reply({ kind: "page", text: replyText.failed });
        return yield* report({ kind: "exchangeFailed", message: null });
      }
      // Committed only while this attempt is current: a cancel or sign-out since leaves it unused.
      const committed = yield* attempts.whileCurrent(
        id,
        credentials
          .connect({ ...grant, ...tokens.value, person: null, company: null, pairId })
          .pipe(Effect.andThen(setProblem(null))),
      );
      if (Option.isNone(committed)) {
        reply({ kind: "page", text: replyText.failed });
        return;
      }
      // The view lands on Patchy's Home, signed in, as the person's own window now is.
      reply({ kind: "home", url: `${instance}/` });
      // Who it acts as comes from the connection itself.
      yield* listPatches(true).pipe(Effect.ignore, Effect.forkIn(layerScope));
    }).pipe(Effect.ensuring(Scope.close(scope, Exit.void)), Effect.ensuring(attempts.finish(id)));
    const fiber = yield* Effect.forkIn(settle, layerScope);
    if (!(yield* attempts.attach(id, fiber))) {
      return yield* new SignInFailed({ reason: "cancelled" });
    }
    return {
      authorizeUrl: authorizeUrl(endpoints, {
        clientId,
        redirectUri: listener.redirectUri,
        challenge: secrets.challenge,
        state: secrets.state,
      }),
      callbackUrl: listener.redirectUri,
    } satisfies PatchySignInStarted;
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provideService(SecureRandom.SecureRandom, random),
    Effect.provideService(Digest.Digest, digest),
  );

  const signOut = Effect.gen(function* () {
    yield* attempts.cancel;
    const held = yield* credentials.held;
    // Local calls stop at once; the result says whether the saved pair can still load.
    const cleaned = yield* credentials.signOut;
    listed = undefined;
    if (!cleaned) {
      yield* setProblem({ kind: "signOutIncomplete", message: null });
      return false;
    }
    // A test file's connection was never listed by a sign-in of the app's; nothing stays behind.
    const before = yield* Ref.get(problem);
    yield* setProblem(
      held.kind === "pair" ||
        before?.kind === "signOutIncomplete" ||
        before?.kind === "signedOutHere"
        ? { kind: "signedOutHere", message: null }
        : null,
    );
    return true;
  });

  const status = Effect.gen(function* () {
    const held = yield* credentials.held;
    const link = connectionOf(held);
    const available = file !== undefined || (instance !== undefined && clientId !== undefined);
    const state =
      held.kind === "pair" || held.kind === "file"
        ? "connected"
        : held.kind === "ended"
          ? "ended"
          : available
            ? "signedOut"
            : "unavailable";
    const origin = link?.instanceUrl ?? (available ? (instance ?? null) : null);
    return {
      connected: state === "connected",
      state,
      signingIn: yield* attempts.active,
      problem: yield* Ref.get(problem),
      generation: held.generation,
      building: link?.cli !== undefined,
      person: link?.person.name ?? null,
      email: link?.person.email ?? null,
      company: link?.person.company ?? null,
      instanceUrl: origin,
      homeUrl: link?.homeUrl ?? (origin === null ? null : `${origin}/`),
      signInUrl:
        link?.devSignInUrl ??
        (origin === null ? null : `${origin}/login?return=${encodeURIComponent("/")}`),
      projectsFolder: link === undefined ? null : patchyProjectsFolder(),
    } satisfies PatchyStatus;
  });

  return PatchyAccount.of({
    status,
    signIn,
    cancelSignIn,
    signOut,
    listPatches,
    forward,
    doorUrl,
    noteToolResult,
    app,
  });
});

export const layer = Layer.effect(PatchyAccount, make).pipe(Layer.provide(ServerSecretStore.layer));

/** The apps behind the door: Patchy itself, from the account, once an instance is set up. */
export const layerApps = Layer.effect(
  PatchyApps.PatchyApps,
  Effect.map(PatchyAccount, (account) =>
    PatchyApps.fromApps(account.app === undefined ? [] : [account.app]),
  ),
);
