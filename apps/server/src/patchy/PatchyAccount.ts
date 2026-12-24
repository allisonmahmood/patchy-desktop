// Patchy prototype: the app's Patchy account (PATCHY.md › Signing in to Patchy): the pair's owner,
// sign-in, and the one way the server calls Patchy (`forward`). Every change is mirrored to
// setPatchyConnection and pushed to clients (`statusChanges`), so everything follows live.
// Provided with Assistants.layer, beside PatchyApps.
import {
  type PatchyBuilding,
  type PatchyPatch,
  PatchyPatchIcon,
  type PatchyPatchList,
  type PatchyProblem,
  type PatchySignInStarted,
  type PatchyStatus,
} from "@patchy-desktop/contracts/patchy";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import {
  connectionFromFile,
  type PatchyConnection,
  patchyProjectsFolder,
  readConnectionFile,
  setPatchyConnection,
} from "./PatchyConnection.ts";
import * as PatchyApps from "./PatchyApps.ts";
import { appRuntime, type Building, buildingDirs, makeBuilding } from "./PatchyBuilding.ts";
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
  tokenAnswer,
  withoutRedirects,
} from "./PatchyCredentials.ts";
import { readablePatchName } from "./PatchyProjects.ts";
import { noteListedTools } from "./PatchyReach.ts";
import {
  ANSWER_WAIT_MS,
  authorizeUrl,
  configuredClientId,
  configuredInstance,
  discover,
  endpointsAllowed,
  freshSecrets,
  grantOf,
  type Handoff,
  handoffOf,
  listen,
  replyText,
  SignInFailed,
  signInRoute,
} from "./PatchySignIn.ts";

/** Patchy's answer to a forwarded request, read whole. */
export interface PatchyAnswer {
  readonly status: number;
  readonly headers: HttpClientResponse.HttpClientResponse["headers"];
  readonly text: string;
}

/** What forwarding one request to Patchy came to. */
export type Forwarded =
  | { readonly kind: "answer"; readonly answer: PatchyAnswer }
  | { readonly kind: "notSignedIn" }
  | { readonly kind: "ended" }
  /** Patchy couldn't be reached before anything was sent. */
  | { readonly kind: "offline" }
  /** Signed in again since the caller was set up: never sent as the new account. */
  | { readonly kind: "accountChanged" }
  /**
   * Sent, or maybe sent, with no whole answer back (unreachable mid-call, past the deadline, or an
   * answer too large or broken to read): what it did is unknown, and nothing is passed on in part.
   */
  | { readonly kind: "lost" };

/** What an agent is told when its session was set up as an earlier sign-in. */
export const ACCOUNT_CHANGED =
  "The Patchy account in this app changed after this conversation's session started, so nothing was sent as the new account. The person's next message here continues as whoever is signed in now.";

/** How long one forwarded call may take, its answer read included. */
const FORWARD_DEADLINE = Duration.minutes(3);
/** Patchy's answers are capped near 100,000 characters of result; anything past this isn't read. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;

export class BodyTooLarge extends Schema.TaggedError<BodyTooLarge>()("BodyTooLarge", {}) {}

/** A body read up to `max` bytes, counted as bytes as they arrive; past it, BodyTooLarge. */
export const readBounded = <E, R>(stream: Stream.Stream<Uint8Array, E, R>, max: number) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let bytes = 0;
    return stream.pipe(
      Stream.runForEach((chunk) => {
        bytes += chunk.byteLength;
        if (bytes > max) return Effect.fail(new BodyTooLarge());
        chunks.push(chunk);
        return Effect.void;
      }),
      Effect.map(() => new TextDecoder().decode(Buffer.concat(chunks))),
    );
  });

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
    /** Recheck under the commit lock so a stale controller cannot replace a new sign-in. */
    reserve: (allowed: () => boolean = () => true) =>
      committing
        .withPermits(1)(
          Effect.gen(function* () {
            if (!allowed()) return yield* new SignInFailed({ reason: "cancelled" });
            const id = ++nextId;
            return { id, old: yield* Ref.getAndSet(current, { id }) };
          }),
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
    /** Ends whatever attempt is current (a sign-out). */
    cancel: committing.withPermits(1)(Ref.getAndSet(current, undefined)).pipe(Effect.flatMap(stop)),
    /** Ends attempt `id` only, if it is still current: closing an older view leaves a newer one. */
    cancelIf: (id: number) =>
      committing
        .withPermits(1)(
          Ref.modify(current, (held) =>
            held?.id === id ? ([held, undefined] as const) : ([undefined, held] as const),
          ),
        )
        .pipe(Effect.flatMap(stop)),
    active: Effect.map(Ref.get(current), (held) => held !== undefined),
    status: Effect.map(Ref.get(current), (held) => ({
      signingIn: held !== undefined,
      signInAttempt: held?.id ?? nextId,
    })),
  };
});

/** The admins Patchy's agent access refusal names ("A", "A and B"), or null. */
export function adminsOf(message: string): string | null {
  return /admins? (?:is|are) ([^;.]+)/.exec(message)?.[1]?.trim() ?? null;
}

export class PatchyAccount extends Context.Service<
  PatchyAccount,
  {
    /** Binds scheduled reads to this sign-in. No bearer or refresh token crosses this boundary. */
    readonly scheduleSource: Effect.Effect<
      | {
          readonly generation: number;
          readonly identity: {
            readonly instanceUrl: string;
            readonly person: string;
            readonly company: string;
            readonly binding: string;
          };
        }
      | undefined
    >;
    /** Where the connection stands, for the UI. */
    readonly status: Effect.Effect<PatchyStatus>;
    /** The status now, then again whenever it changes (patchy.subscribeStatus); quiet otherwise. */
    readonly statusChanges: Stream.Stream<PatchyStatus>;
    /**
     * Starts a sign-in: Patchy's consent page, the route it opens on (the person's browser, or the
     * client's embedded view), where it answers, and the attempt's id. Refused while a sign-out's
     * cleanup or its window logout hasn't finished.
     */
    readonly signIn: (remote: boolean) => Effect.Effect<PatchySignInStarted, SignInFailed>;
    /** Stops attempt `attempt`, if it is still the current one. */
    readonly cancelSignIn: (attempt: number) => Effect.Effect<void>;
    /**
     * The window's sign-in address attempt `attempt`'s exchange answered with, once: handed over
     * and forgotten here, or null (none, taken, another attempt's, or past its minute).
     */
    readonly takeWindowSignIn: (attempt: number) => Effect.Effect<string | null>;
    /**
     * Drops the connection here, at once; Patchy keeps listing it on Your agents. True once the
     * saved pair can no longer load; false leaves Sign out to retry (signOutIncomplete).
     */
    readonly signOut: Effect.Effect<boolean>;
    /**
     * The patches the person can open, from Patchy MCP's find_patches, every page, all under one
     * connection generation (the list says which); a walk a sign-in or sign-out overtook is dropped.
     */
    readonly listPatches: (refresh: boolean) => Effect.Effect<PatchyPatchList>;
    /** One request to Patchy's MCP door, only as connection generation `bound` (see forwardThrough). */
    readonly forward: (
      request: HttpClientRequest.HttpClientRequest,
      bound: number | undefined,
    ) => Effect.Effect<Forwarded>;
    /** Patchy's door, where `forward` sends: undefined while not connected. */
    readonly doorUrl: Effect.Effect<string | undefined>;
    /**
     * What a tool call answered as generation `generation`, so agent access off reaches the UI; an
     * answer for an earlier sign-in is ignored.
     */
    readonly noteToolResult: (result: unknown, generation: number) => Effect.Effect<void>;
    /**
     * Records that the window's logout `id` after a sign-out finished, so a new sign-in may start;
     * an older id changes nothing. Unconfirmed (finished here only, Patchy couldn't confirm it), the
     * line says so.
     */
    readonly windowLoggedOut: (id: string, confirmed: boolean) => Effect.Effect<void>;
    /** Sets building up as far as it can: Finish setting up, Reconnect, Try again. */
    readonly setUpBuilding: Effect.Effect<void>;
    /** Stops adding this computer part-way. */
    readonly cancelBuildingSetup: Effect.Effect<void>;
    /** New patch opening: whether this computer's login still works, asked of Patchy once. */
    readonly recheckBuilding: Effect.Effect<PatchyBuilding>;
    /** The person is about to build: a newer CLI release is fetched, at most every few minutes. */
    readonly freshenBuilding: Effect.Effect<void>;
    /** The Patchy app behind the apps door, once an instance is set up. */
    readonly app: PatchyApps.AppConnection | undefined;
  }
>()("patchy-desktop/patchy/PatchyAccount") {}

/** How often, at most, the door's sign-in address is asked for while it is unknown. */
const SIGN_IN_ASK_EVERY = Duration.seconds(30);
const SIGN_IN_ASK_DEADLINE = Duration.seconds(10);

/** How long a window sign-in address waits to be taken: as long as Patchy lets it work. */
const HANDOFF_KEPT_MS = 60_000;

/** A hand-off's outcome in words a log may carry: never the address. */
const handoffOutcome = (handoff: Handoff) =>
  handoff.kind === "address" ? "handed" : handoff.kind === "error" ? handoff.reason : "none";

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

const hasDetailChoices = Schema.is(
  Schema.Struct({
    properties: Schema.Struct({
      detail: Schema.Struct({ enum: Schema.Array(Schema.String) }),
    }),
  }),
);
const decodeIcon = Schema.decodeUnknownOption(PatchyPatchIcon);
const FoundPatch = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  owner: Schema.String,
  address: Schema.String,
  tools: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  // Decode each drawing separately. One malformed mark must not hide the company's tools.
  icon: Schema.optionalKey(Schema.Unknown),
  canEditIcon: Schema.optionalKey(Schema.Unknown),
});
const FindAnswer = Schema.Struct({
  actingFor: Schema.Struct({ person: Schema.String, company: Schema.String }),
  patches: Schema.Array(FoundPatch),
  next: Schema.optionalKey(Schema.String),
});
const decodeFindAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(FindAnswer));

/** One page of find_patches as the sidebar's patches: the address is the key. */
export function patchesOf(answer: typeof FindAnswer.Type): ReadonlyArray<PatchyPatch> {
  return answer.patches.map((patch) => {
    const icon = decodeIcon(patch.icon);
    return {
      id: patch.address,
      name: patch.name,
      title: readablePatchName(patch.name),
      address: patch.address,
      tier: (patch.tools?.length ?? 0) > 0 ? 2 : 1,
      description: patch.description ?? "",
      owner: patch.owner,
      ...(Option.isSome(icon) ? { icon: icon.value } : {}),
      ...(patch.canEditIcon === true ? { canEditIcon: true } : {}),
    };
  });
}

/**
 * The connection the synchronous readers see for what is held; a sign-in's carries the app's own CLI
 * (`cli`) while building is ready.
 */
const connectionOf = (held: Held, cli?: PatchyConnection["cli"]): PatchyConnection | undefined => {
  if (held.kind === "pair") {
    return {
      source: "signIn",
      instanceUrl: held.pair.instanceUrl,
      homeUrl: `${held.pair.instanceUrl}/`,
      person: { name: held.pair.person, company: held.pair.company, email: null },
      mcp: { url: held.pair.resource },
      ...(cli === undefined ? {} : { cli }),
    };
  }
  if (held.kind === "file") {
    const file = readConnectionFile().file;
    return file === undefined ? undefined : connectionFromFile(file);
  }
  return undefined;
};

/**
 * One request to Patchy, only as connection generation `bound` (the caller's session's; any other is
 * refused before a token is read). A 401 gets one refresh and one more try, never across sign-ins; a
 * second ends the connection. No redirect is followed; the answer is read whole, bounded, and the
 * deadline covers its body.
 */
export const forwardThrough = (input: {
  readonly credentials: Credentials;
  readonly http: HttpClient.HttpClient;
  /** Heard when Patchy couldn't be reached, with the generation the request was bound to. */
  readonly offline: (bound: number | undefined) => Effect.Effect<void>;
  /** Heard when Patchy answered, with the generation the request was bound to. */
  readonly answered: (bound: number | undefined) => Effect.Effect<void>;
}) =>
  Effect.fn("PatchyAccount.forward")(function* (
    request: HttpClientRequest.HttpClientRequest,
    bound: number | undefined,
  ) {
    const { credentials, http } = input;
    const attemptWith = (access: Access) =>
      http
        .execute(
          HttpClientRequest.setHeader(request, "authorization", `Bearer ${access.accessToken}`),
        )
        .pipe(
          withoutRedirects,
          Effect.mapError(() => "unreachable" as const),
          Effect.flatMap((response) =>
            readBounded(response.stream, MAX_ANSWER_BYTES).pipe(
              // No body at all (a notification's 202) is an empty answer, not a broken one.
              Effect.catchIf(
                (error) =>
                  error._tag === "HttpClientError" && error.reason._tag === "EmptyBodyError",
                () => Effect.succeed(""),
              ),
              Effect.map((text): PatchyAnswer => ({
                status: response.status,
                headers: response.headers,
                text,
              })),
              Effect.mapError(() => "unreadable" as const),
            ),
          ),
          Effect.timeoutOrElse({
            duration: FORWARD_DEADLINE,
            orElse: () => Effect.fail("unreachable" as const),
          }),
          Effect.result,
        );
    const failed = (
      failure: NotSignedIn | ConnectionEnded | AccountChanged | PatchyUnreachable,
    ): Effect.Effect<Forwarded> => {
      switch (failure._tag) {
        case "PatchyUnreachable":
          return Effect.as(input.offline(bound), { kind: "offline" });
        case "AccountChanged":
          return Effect.succeed({ kind: "accountChanged" });
        case "ConnectionEnded":
          return Effect.succeed({ kind: "ended" });
        default:
          return Effect.succeed({ kind: "notSignedIn" });
      }
    };
    // Refused before any token is read or refreshed when `bound` isn't the sign-in held now.
    const first = yield* credentials.access(bound).pipe(Effect.result);
    if (first._tag === "Failure") return yield* failed(first.failure);
    let access = first.success;
    let attempt = yield* attemptWith(access);
    if (attempt._tag === "Success" && attempt.success.status === 401) {
      const refreshed = yield* credentials.refreshAfter(access).pipe(Effect.result);
      if (refreshed._tag === "Failure") return yield* failed(refreshed.failure);
      access = refreshed.success;
      attempt = yield* attemptWith(access);
      if (attempt._tag === "Success" && attempt.success.status === 401) {
        yield* credentials.endAfter(access);
        return { kind: "ended" } satisfies Forwarded;
      }
    }
    if (attempt._tag === "Failure") {
      if (attempt.failure === "unreachable") yield* input.offline(bound);
      return { kind: "lost" } satisfies Forwarded;
    }
    yield* input.answered(bound);
    return { kind: "answer", answer: attempt.success } satisfies Forwarded;
  });

/** Statuses a web Response may not carry a body with. */
const NO_BODY = new Set([101, 103, 204, 205, 304]);

/** Why the door's MCP client couldn't get an answer, for its transport failure. */
const DOOR_FAILURE = {
  offline: "Patchy couldn't be reached",
  accountChanged: "The Patchy account in this app changed",
  lost: "Patchy's answer didn't arrive in full",
} as const;

/**
 * The apps door's app over `forward`: one MCP client per connection generation, made for the
 * generation now and closed when another's is made. A caller bound to another generation is refused
 * before anything is sent. Not signed in and ended read as Patchy's own 401; anything else that
 * isn't an answer as a transport failure.
 */
export const makePatchyDoor = Effect.fn("PatchyAccount.makePatchyDoor")(function* (input: {
  readonly credentials: Credentials;
  readonly forward: PatchyAccount["Service"]["forward"];
  /** Patchy's door, as the MCP client names it. */
  readonly url: string;
  /** What to scrub from everything that comes back. */
  readonly secrets: () => ReadonlyArray<string>;
}) {
  const layerScope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  let open:
    | {
        readonly generation: number;
        readonly app: PatchyApps.AppConnection;
        readonly scope: Scope.Closeable;
      }
    | undefined;
  const clientFor = (generation: number) =>
    HttpClient.make((request) =>
      Effect.flatMap(input.forward(request, generation), (forwarded) => {
        switch (forwarded.kind) {
          case "answer": {
            const { status, headers, text } = forwarded.answer;
            const kept = Object.fromEntries(
              ["content-type", "retry-after"].flatMap((name) =>
                headers[name] === undefined ? [] : [[name, headers[name]]],
              ),
            );
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(NO_BODY.has(status) ? null : text, { status, headers: kept }),
              ),
            );
          }
          case "notSignedIn":
          case "ended":
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 401 })),
            );
          default:
            return Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  description: DOOR_FAILURE[forwarded.kind],
                }),
              }),
            );
        }
      }),
    );
  const at = (generation: number) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const held = yield* input.credentials.held;
        if (held.generation !== generation || (held.kind !== "pair" && held.kind !== "file")) {
          return yield* new PatchyApps.PatchyAppsError({
            app: PatchyApps.PATCHY_APP.app,
            message: ACCOUNT_CHANGED,
          });
        }
        if (open?.generation === generation) return open.app;
        if (open !== undefined) yield* Scope.close(open.scope, Exit.void);
        const scope = yield* Scope.fork(layerScope);
        const app = yield* PatchyApps.makeMcpApp(PatchyApps.PATCHY_APP, {
          url: input.url,
          secrets: input.secrets,
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, clientFor(generation)),
          Scope.provide(scope),
        );
        open = { generation, app, scope };
        return app;
      }),
    );
  return {
    app: PatchyApps.PATCHY_APP,
    tools: (maxAgeMs, generation) =>
      Effect.flatMap(at(generation), (app) => app.tools(maxAgeMs, generation)).pipe(
        Effect.tap((listing) => Effect.sync(() => noteListedTools(listing.tools, generation))),
      ),
    call: (tool, args, generation) =>
      Effect.flatMap(at(generation), (app) => app.call(tool, args, generation)),
  } satisfies PatchyApps.AppConnection;
});

/**
 * The patches the person can open, from find_patches through the door's app, every page as the one
 * connection generation the walk started under (the list says which); a walk a sign-in or sign-out
 * overtook is dropped, never shown. A short cache answers a client that didn't ask to refresh.
 */
export const makeCatalogue = (input: {
  readonly credentials: Credentials;
  readonly app: PatchyApps.AppConnection | undefined;
  readonly noteToolResult: (result: unknown, generation: number) => Effect.Effect<void>;
}) => {
  let listed:
    | { readonly generation: number; readonly at: number; readonly list: PatchyPatchList }
    | undefined;
  const listPatches = Effect.fn("PatchyAccount.listPatches")(function* (refresh: boolean) {
    const { credentials, app, noteToolResult } = input;
    const held = yield* credentials.held;
    const generation = held.generation;
    if (app === undefined || (held.kind !== "pair" && held.kind !== "file")) {
      return { patches: [], error: null, generation } satisfies PatchyPatchList;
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
    // Every page as this one generation: a sign-in or sign-out mid-walk refuses the rest.
    const outcome = yield* Effect.gen(function* () {
      const listing = yield* app.tools(PatchyApps.LISTING_MAX_AGE_MS, generation);
      const find = listing.tools.find((tool) => tool.name === "find_patches");
      if (find === undefined)
        return { patches: kept, error: "Patchy's tool list couldn't be read.", generation };
      const patches: Array<PatchyPatch> = [];
      // Older instances reject unknown detail modes. A cursor remembers the initial choice.
      const icons =
        hasDetailChoices(find.inputSchema) &&
        find.inputSchema.properties.detail.enum.includes("icons");
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        let result = yield* app.call(
          find,
          cursor !== undefined ? { cursor } : icons ? { detail: "icons" } : {},
          generation,
        );
        // A rolling deployment can leave the cached schema ahead of the server.
        if (
          page === 0 &&
          icons &&
          result.isError &&
          refusalOf({ isError: true, structuredContent: result.structured })?.code ===
            "invalid_args"
        ) {
          result = yield* app.call(find, {}, generation);
        }
        yield* noteToolResult(
          { isError: result.isError, structuredContent: result.structured },
          generation,
        );
        if (result.isError) {
          const refusal = refusalOf({ isError: true, structuredContent: result.structured });
          // Agent access off: Home still opens signed in; the sidebar says why the tools are gone.
          return {
            patches: [],
            error: refusal?.message ?? "Patchy refused to list the tools.",
            generation,
          };
        }
        const answer = decodeFindAnswer(result.texts[0] ?? "");
        if (Option.isNone(answer))
          return { patches: kept, error: "Patchy's patch list couldn't be read.", generation };
        if (page === 0) yield* credentials.identify(generation, answer.value.actingFor);
        patches.push(...patchesOf(answer.value));
        cursor = answer.value.next;
        if (cursor === undefined) break;
      }
      return { patches, error: null, generation };
    }).pipe(
      Effect.catchTags({
        PatchyAppsError: (error) =>
          Effect.succeed<PatchyPatchList>({ patches: kept, error: error.message, generation }),
      }),
    );
    // Overtaken by a sign-in or sign-out: nothing of it is kept or shown.
    const after = yield* credentials.held;
    if (after.generation !== generation) {
      return { patches: [], error: null, generation: after.generation } satisfies PatchyPatchList;
    }
    if (outcome.error === null)
      listed = { generation, at: yield* Clock.currentTimeMillis, list: outcome };
    return outcome satisfies PatchyPatchList;
  });
  return { listPatches };
};

const make = Effect.gen(function* () {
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
  // Whoever watches the status hears every change; each recomputes it and passes on a new one.
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  const touched = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.ensuring(effect, Effect.sync(notify));
  // Building from the app, under its home; without the server's config (tests) there is none.
  let building: Building | undefined;
  const mirror = () =>
    setPatchyConnection(connectionOf(heldNow, building?.cli()), heldNow.generation);
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig.ServerConfig));
  if (config !== undefined) {
    building = yield* makeBuilding({
      http,
      instance: () => (heldNow.kind === "pair" ? heldNow.pair.instanceUrl : undefined),
      dirs: buildingDirs(config.baseDir),
      runtime: yield* appRuntime,
      changed: () => {
        mirror();
        notify();
      },
    });
  }

  const credentials: Credentials = yield* makeCredentials({
    endpoint: yield* httpTokenEndpoint,
    store: yield* secretPairStore,
    // The test file wins; otherwise a pair stored for this instance and client.
    accepts:
      file !== undefined || instance === undefined
        ? undefined
        : (pair) =>
            pair.instanceUrl === instance &&
            pair.clientId === clientId &&
            endpointsAllowed(instance, pair),
    changed: (held) => {
      heldNow = held;
      mirror();
      notify();
    },
  });
  // Desktop and the standalone host can take turns owning a home. A headless runtime has
  // no OS key, so it must not replace the app's encrypted sign-in with a different login.
  const requiresDesktop = config?.mode !== "desktop" && credentials.sealedUnavailable;
  if (file !== undefined) yield* credentials.connect({ kind: "file", accessToken: file.mcp.token });
  heldNow = yield* credentials.held;
  mirror();
  // Signed in at launch: building checks what is there once.
  if (building !== undefined && heldNow.kind === "pair") {
    yield* Effect.forkIn(building.start, layerScope);
  }

  const setProblem = (next: PatchyProblem | null) => touched(Ref.set(problem, next));
  /** Clears what a working call disproves: Patchy unreachable, or agent access off. */
  const clearTransient = touched(
    Ref.update(problem, (current) => (current?.kind === "offline" ? null : current)),
  );

  const doorUrl = Effect.map(credentials.held, (held) => connectionOf(held)?.mcp.url);

  /** Runs `effect` only while `bound` is the sign-in held: an older request moves no shared state. */
  const forCurrent = (bound: number | undefined, effect: Effect.Effect<void>) =>
    Effect.flatMap(credentials.held, (held) => (held.generation === bound ? effect : Effect.void));
  const forward = forwardThrough({
    credentials,
    http,
    offline: (bound) => forCurrent(bound, setProblem({ kind: "offline", message: null })),
    answered: (bound) => forCurrent(bound, clearTransient),
  });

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
      : yield* makePatchyDoor({ credentials, forward, url: appUrl, secrets: currentSecrets });

  const noteToolResult = (result: unknown, generation: number) =>
    Effect.flatMap(credentials.held, (held) => {
      // An answer for an earlier sign-in says nothing about this one.
      if (held.generation !== generation) return Effect.void;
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
        return touched(
          Ref.update(problem, (current) => (current?.kind === "agentAccessOff" ? null : current)),
        );
      }
      return Effect.void;
    });

  const { listPatches } = makeCatalogue({ credentials, app, noteToolResult });

  // Patchy's tool list also says whether the company's Brain is on. An open window keeps asking for
  // it; a computer running without one, such as a host with its scheduled runs, asks here. Looked
  // at every minute, and fetched only once the last list, whoever asked for it, is too old.
  if (app !== undefined) {
    yield* Effect.flatMap(credentials.held, ({ generation }) =>
      app.tools(PatchyApps.LISTING_MAX_AGE_MS, generation),
    ).pipe(Effect.ignore, Effect.repeat(Schedule.spaced("1 minute")), Effect.forkIn(layerScope));
  }

  const cancelSignIn = (attempt: number) => touched(attempts.cancelIf(attempt));

  // Whether the instance hands this app's window a sign-in (from the last discovery), and the one
  // address a browser-route exchange answered with, kept in memory only until its client takes it.
  let browserOffered: boolean | undefined;
  let handed:
    | { readonly attempt: number; readonly url: string; readonly until: number }
    | undefined;
  const takeWindowSignIn = (attempt: number) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const held = handed;
      if (held !== undefined && (held.attempt === attempt || held.until <= now)) handed = undefined;
      return held?.attempt === attempt && now < held.until ? held.url : null;
    });

  const signIn = Effect.fn("PatchyAccount.signIn")(function* (remote: boolean) {
    if (requiresDesktop || file !== undefined || instance === undefined) {
      return yield* new SignInFailed({ reason: "unavailable" });
    }
    // A sign-out finishes first, its cleanup and its window's logout: a new sign-in never starts
    // over what it left.
    if (!(yield* credentials.cleanup)) {
      return yield* new SignInFailed({ reason: "signOutIncomplete" });
    }
    if ((yield* credentials.windowLogout) !== undefined) {
      return yield* new SignInFailed({ reason: "windowLogoutPending" });
    }
    // Reserved before discovery, so a cancel, a sign-out or a newer start always has it to end.
    const id = yield* touched(attempts.reserve(() => !remote || heldNow.kind !== "pair"));
    handed = undefined;
    yield* setProblem(null);
    /** Sets a problem only while this attempt is the current one. */
    const report = (next: PatchyProblem | null) => attempts.whileCurrent(id, setProblem(next));
    const begun = yield* Effect.gen(function* () {
      const endpoints = yield* discover(instance).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );
      const secrets = yield* freshSecrets.pipe(
        Effect.provideService(SecureRandom.SecureRandom, random),
        Effect.provideService(Digest.Digest, digest),
      );
      if (!(yield* attempts.isCurrent(id))) return yield* new SignInFailed({ reason: "cancelled" });
      const scope = yield* Scope.make();
      const listener = yield* listen({ state: secrets.state, issuer: endpoints.issuer }).pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
      return { endpoints, secrets, scope, listener };
    }).pipe(Effect.onError(() => touched(attempts.finish(id))));
    const { endpoints, secrets, scope, listener } = begun;
    const grant = grantOf(instance, clientId, endpoints);
    const route = signInRoute(endpoints.browserSignInClient, clientId);
    browserOffered = route === "browser";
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
      const answer = yield* tokenAnswer(endpoints.tokenEndpoint, {
        grant_type: "authorization_code",
        code: callback.code,
        code_verifier: secrets.verifier,
        client_id: clientId,
        redirect_uri: listener.redirectUri,
        resource: endpoints.resource,
      }).pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.option);
      if (Option.isNone(answer)) {
        reply({ kind: "page", text: replyText.failed });
        return yield* report({ kind: "exchangeFailed", message: null });
      }
      // The window's sign-in, read from the answer now; nothing else of the answer is kept.
      const handoff: Handoff =
        !remote && route === "browser" ? handoffOf(answer.value.body, instance) : { kind: "none" };
      // Committed only while this attempt is current: a cancel or sign-out since leaves it unused.
      const committed = yield* attempts.whileCurrent(
        id,
        credentials
          .connect({ ...grant, ...answer.value.tokens, person: null, company: null })
          .pipe(Effect.andThen(setProblem(null))),
      );
      if (Option.isNone(committed)) {
        reply({ kind: "page", text: replyText.failed });
        return;
      }
      if (remote) {
        // The controller needs no sign-in for its own window. Never retain or send a hand-off.
        reply({ kind: "page", text: replyText.signedIn });
      } else if (route === "browser") {
        // The person's browser says to go back; the client takes the address and opens it unseen.
        if (handoff.kind === "address") {
          handed = {
            attempt: id,
            url: handoff.url,
            until: (yield* Clock.currentTimeMillis) + HANDOFF_KEPT_MS,
          };
          // Forgotten once its minute is over, taken or not.
          yield* Effect.forkIn(
            Effect.sleep(Duration.millis(HANDOFF_KEPT_MS)).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  if (handed?.attempt === id) handed = undefined;
                }),
              ),
            ),
            layerScope,
          );
        }
        yield* Effect.logInfo("Signed in to Patchy through the browser", {
          windowSignIn: handoffOutcome(handoff),
        });
        reply({ kind: "page", text: replyText.signedIn });
      } else {
        // The view lands on Patchy's Home, signed in, as the person's own window now is.
        reply({ kind: "home", url: `${instance}/` });
      }
      // Who it acts as comes from the connection itself.
      yield* listPatches(true).pipe(Effect.ignore, Effect.forkIn(layerScope));
      // On to building: the CLI and this computer, in the same view.
      if (building !== undefined) yield* building.setUp;
    }).pipe(
      Effect.ensuring(Scope.close(scope, Exit.void)),
      Effect.ensuring(touched(attempts.finish(id))),
    );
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
      route,
      callbackUrl: listener.redirectUri,
      attempt: id,
    } satisfies PatchySignInStarted;
  });

  const signOut = Effect.gen(function* () {
    if (requiresDesktop) return false;
    yield* attempts.cancel;
    handed = undefined;
    const held = yield* credentials.held;
    // A pair signed out here stays listed on Your agents; a test file's connection never was.
    const before = yield* Ref.get(problem);
    yield* setProblem(
      held.kind === "pair" || before?.kind === "signedOutHere"
        ? { kind: "signedOutHere", message: null }
        : null,
    );
    // Local calls stop at once; the result says whether the saved pair can still load. A cleanup
    // the disk refused shows in the status however the pair was dropped (cleanupPending). The
    // window's logout is noted for the Patchy origin it belongs to.
    // Standalone hosts have no Electron window to acknowledge a pending logout.
    const origin =
      config?.mode === "desktop" ? (connectionOf(held)?.instanceUrl ?? instance) : undefined;
    const cleaned = yield* credentials.signOut(origin);
    // This computer's login ends too, even when the connection already had; the line says if it
    // stayed on this computer, or Patchy didn't confirm it.
    const computer = building === undefined ? "ended" : yield* building.end;
    if (computer === "kept") yield* setProblem({ kind: "signOutIncomplete", message: null });
    if (computer === "unconfirmed") yield* setProblem({ kind: "signedOutLocally", message: null });
    return cleaned;
  }).pipe(touched);

  // Where Patchy sends a browser to sign in, from its own door's `x-patchy-sign-in-url`, asked of the
  // instance without credentials: once, and again while unknown at most every half minute. While
  // connected, whether it hands this app's window a sign-in is learnt the same way (its metadata),
  // so the window's own Sign in knows its route before anything starts.
  let advertisedSignIn: string | undefined;
  let askedAt = Number.NEGATIVE_INFINITY;
  const unknownRoute = () => browserOffered === undefined && heldNow.kind === "pair";
  const learnSignIn = Effect.gen(function* () {
    // Without an instance there is no sign-in to point at, so Patchy isn't asked at all.
    if (instance === undefined) return;
    if (file !== undefined || (advertisedSignIn !== undefined && !unknownRoute())) return;
    const now = yield* Clock.currentTimeMillis;
    if (now - askedAt < Duration.toMillis(SIGN_IN_ASK_EVERY)) return;
    askedAt = now;
    if (unknownRoute()) {
      const found = yield* discover(instance).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.option,
      );
      if (Option.isSome(found) && browserOffered === undefined) {
        browserOffered = signInRoute(found.value.browserSignInClient, clientId) === "browser";
        notify();
      }
    }
    if (advertisedSignIn !== undefined) return;
    const header = yield* http.get(`${instance}/`).pipe(
      withoutRedirects,
      Effect.map((response) =>
        response.status === 401 ? response.headers["x-patchy-sign-in-url"] : undefined,
      ),
      Effect.timeoutOption(SIGN_IN_ASK_DEADLINE),
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const url = header === undefined ? null : URL.parse(header);
    if (url !== null && (url.protocol === "https:" || url.origin === instance)) {
      advertisedSignIn = url.href;
      notify();
    }
  });

  const status = Effect.gen(function* () {
    if (advertisedSignIn === undefined || unknownRoute()) {
      yield* Effect.forkIn(learnSignIn, layerScope);
    }
    const held = yield* credentials.held;
    const link = connectionOf(held, building?.cli());
    const available = !requiresDesktop && (file !== undefined || instance !== undefined);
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
      ...(yield* attempts.status),
      ...(requiresDesktop ? { requiresDesktop: true as const } : {}),
      browserSignIn: state === "connected" && browserOffered === true,
      // A dropped pair the disk wouldn't forget could load again at the next start: say so first.
      problem: (yield* credentials.cleanupPending)
        ? { kind: "signOutIncomplete", message: null }
        : yield* Ref.get(problem),
      generation: held.generation,
      windowLogout: (yield* credentials.windowLogout) ?? null,
      building:
        held.kind === "pair" && building !== undefined
          ? building.status()
          : {
              state: link?.cli === undefined ? "off" : "ready",
              approval: null,
              account: null,
              stopped: null,
            },
      person: link?.person.name ?? null,
      email: link?.person.email ?? null,
      company: link?.person.company ?? null,
      instanceUrl: origin,
      homeUrl: link?.homeUrl ?? (origin === null ? null : `${origin}/`),
      // Patchy's own address: the test file's link, the door's advertised one, or Home (its door).
      signInUrl: link?.devSignInUrl ?? advertisedSignIn ?? (origin === null ? null : `${origin}/`),
      projectsFolder: link === undefined ? null : patchyProjectsFolder(),
    } satisfies PatchyStatus;
  });

  const statusChanges = Stream.callback<void>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = () => void Queue.offerUnsafe(queue, undefined);
          listeners.add(listener);
          listener();
          return listener;
        }),
        (listener) => Effect.sync(() => listeners.delete(listener)),
      ),
    { bufferSize: 1, strategy: "sliding" },
  ).pipe(
    Stream.mapEffect(() => status),
    Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
  );

  const scheduleSource = Effect.gen(function* () {
    const held = yield* credentials.held;
    const link = connectionOf(held);
    const person = link?.person.email ?? link?.person.name;
    if (!link || !person || !link.person.company) return undefined;
    const binding =
      held.kind === "file" ? "development file" : yield* credentials.bindSchedule(held.generation);
    if (!binding) return undefined;
    return {
      generation: held.generation,
      identity: {
        instanceUrl: link.instanceUrl,
        person,
        company: link.person.company,
        binding,
      },
    };
  });

  return PatchyAccount.of({
    scheduleSource,
    setUpBuilding: building === undefined ? Effect.void : building.setUp,
    cancelBuildingSetup: building === undefined ? Effect.void : building.cancel,
    recheckBuilding: Effect.andThen(
      building === undefined ? Effect.void : building.recheck,
      Effect.map(status, (now) => now.building),
    ),
    freshenBuilding: building === undefined ? Effect.void : building.freshen,
    status,
    statusChanges,
    signIn,
    cancelSignIn,
    takeWindowSignIn,
    signOut,
    listPatches,
    forward,
    doorUrl,
    noteToolResult,
    windowLoggedOut: Effect.fn("PatchyAccount.windowLoggedOut")(function* (
      id: string,
      confirmed: boolean,
    ) {
      const pending = yield* credentials.windowLogout;
      yield* credentials.windowLoggedOut(id);
      if (pending?.id === id && !confirmed) {
        yield* setProblem({ kind: "signedOutLocally", message: null });
      }
    }, touched),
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
