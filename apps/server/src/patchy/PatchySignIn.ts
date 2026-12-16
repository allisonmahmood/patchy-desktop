// Patchy prototype: signing the app in to Patchy, as any agent connects (OAuth's authorization code
// flow with PKCE at Patchy's own authorization server). PatchyAccount.ts runs one attempt at a time:
//
// 1. a one-shot listener on 127.0.0.1, any port, at CALLBACK_PATH, started first;
// 2. Patchy's consent page, on one of two routes (`signInRoute`): in the person's own browser when
//    the instance hands this app's window a sign-in at the code exchange, else as a top-level page
//    in the client's embedded Patchy view on the app's shared browser profile, so signing in there
//    also signs the app's own window in;
// 3. the answer at the listener: its path, its random `state` and Patchy's exact `iss` checked
//    (`readCallback`), then the code exchanged at once with the PKCE verifier and the exact redirect.
//    A code lives 60 seconds and a replayed one ends its connection, so an exchange that fails is
//    never retried: the person starts again. On the browser route the exchange's answer may carry
//    the window's sign-in (`handoffOf`), a one-use address the client opens unseen.
//
// The app names itself with a Client ID Metadata Document at an https URL Patchy fetches when a
// sign-in starts. That URL is one configured value: PATCHY_DESKTOP_CLIENT_ID, or
// PRODUCTION_CLIENT_ID below.
// oxlint-disable effecttsgo/node-builtin-import -- the loopback listener is Node's http server, as the base's own sign-ins use
import * as NodeHttp from "node:http";

import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { type Grant, withoutRedirects } from "./PatchyCredentials.ts";

/** The Patchy every real launch signs in to. PATCHY_DESKTOP_INSTANCE points dev and tests elsewhere. */
const DEFAULT_INSTANCE = "https://cloud.patchyhq.com";

/**
 * The address of the app's Client ID Metadata Document, a static file on Patchy's website. Patchy
 * fetches it when a sign-in starts and refuses a redirect or a `client_id` inside that isn't this
 * exact address, so the two change together or not at all.
 */
const PRODUCTION_CLIENT_ID = "https://patchyhq.com/desktop/client.json";

/** The loopback path the metadata document lists (`http://127.0.0.1/callback`); only the port varies. */
const CALLBACK_PATH = "/callback";

/** How long the listener waits for an answer: as long as Patchy's consent page lasts. */
export const ANSWER_WAIT_MS = 10 * 60_000;

/**
 * The instance's origin: PATCHY_DESKTOP_INSTANCE when it is an https URL, or plain http only on a
 * loopback dev origin (a credential never crosses a network in the clear); else undefined.
 */
export function configuredInstance(): string | undefined {
  const configured = process.env.PATCHY_DESKTOP_INSTANCE;
  if (configured === undefined) return DEFAULT_INSTANCE;
  const url = URL.parse(configured.trim());
  return url !== null && (url.protocol === "https:" || isDevInstance(url)) ? url.origin : undefined;
}

/** The app's client id: PATCHY_DESKTOP_CLIENT_ID, else the production one. */
export function configuredClientId(): string {
  const configured = process.env.PATCHY_DESKTOP_CLIENT_ID?.trim();
  return configured ? configured : PRODUCTION_CLIENT_ID;
}

/** Why a sign-in can't start or didn't finish. */
export class SignInFailed extends Schema.TaggedError<SignInFailed>()("SignInFailed", {
  reason: Schema.Literals([
    "unavailable",
    "unreachable",
    "listener",
    "cancelled",
    "signOutIncomplete",
    "windowLogoutPending",
  ]),
}) {
  override get message() {
    return {
      unavailable: "Sign-in to Patchy isn't available here yet.",
      unreachable: "Patchy can't be reached right now.",
      listener: "Patchy's sign-in couldn't start on this computer.",
      cancelled: "That sign-in was stopped.",
      signOutIncomplete: "Sign-out didn't finish on this computer. Try signing out again first.",
      windowLogoutPending:
        "Signing out of Patchy in this app's window isn't finished. Finish it first.",
    }[this.reason];
  }
}

/** What the instance advertises: its issuer, where to send the person, where to exchange. */
export interface Endpoints {
  readonly directorySupported?: boolean;
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  /** Patchy MCP's door, as its protected resource metadata names it. */
  readonly resource: string;
}

/** Discovery's answer: the endpoints, and the client the instance hands a window sign-in, if any. */
export interface Discovered extends Endpoints {
  readonly browserSignInClient: string | null;
}

const ResourceMetadata = Schema.Struct({
  resource: Schema.String,
  authorization_servers: Schema.NonEmptyArray(Schema.String),
});
const ServerMetadata = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  patchy_desktop_directory_supported: Schema.optionalKey(Schema.Boolean),
  patchy_browser_sign_in_client_id: Schema.optionalKey(Schema.String),
});
const decodeResourceMetadata = Schema.decodeUnknownEffect(ResourceMetadata);
const decodeServerMetadata = Schema.decodeUnknownEffect(ServerMetadata);

/** How long discovery may take before Patchy counts as unreachable. */
const DISCOVERY_DEADLINE = Duration.seconds(10);

/**
 * A dev instance: plain `http` on a loopback name or address. Its token endpoint is advertised on
 * 127.0.0.1.
 */
export const isDevInstance = (instance: URL) =>
  instance.protocol === "http:" &&
  (instance.hostname === "localhost" ||
    instance.hostname.endsWith(".localhost") ||
    instance.hostname === "127.0.0.1" ||
    instance.hostname === "[::1]");

/**
 * Whether advertised addresses keep credentials with the instance: the issuer is the instance
 * itself, consent is on its origin, the door is exactly its `/mcp`, and the token endpoint is on
 * its origin or, for a dev instance only, exactly `http://127.0.0.1:<its port>/oauth/token`.
 */
export function endpointsAllowed(
  instance: string,
  endpoints: Omit<Endpoints, "authorizationEndpoint"> & { readonly authorizationEndpoint?: string },
): boolean {
  const origin = URL.parse(instance);
  if (origin === null || origin.origin !== instance) return false;
  const token = URL.parse(endpoints.tokenEndpoint);
  const devToken = isDevInstance(origin)
    ? `http://127.0.0.1:${origin.port || "80"}/oauth/token`
    : undefined;
  const authorize =
    endpoints.authorizationEndpoint === undefined
      ? true
      : URL.parse(endpoints.authorizationEndpoint)?.origin === instance;
  return (
    endpoints.issuer === instance &&
    authorize &&
    endpoints.resource === `${instance}/mcp` &&
    token !== null &&
    token.search === "" &&
    (token.origin === instance || token.href === devToken)
  );
}

/**
 * The instance's OAuth metadata, read from the instance itself, following no redirect. The
 * authorization server it names must be the instance before anything is asked of it, and every
 * address it advertises must pass `endpointsAllowed` before anything is sent there.
 */
export const discover = Effect.fn("PatchySignIn.discover")(function* (instance: string) {
  const http = yield* HttpClient.HttpClient;
  const unreachable = () => new SignInFailed({ reason: "unreachable" });
  const getJson = Effect.fn("PatchySignIn.getJson")(
    function* (url: string) {
      const response = yield* http.execute(
        HttpClientRequest.get(url, { headers: { accept: "application/json" } }),
      );
      if (response.status !== 200) return yield* unreachable();
      return yield* response.json;
    },
    withoutRedirects,
    Effect.mapError(unreachable),
  );
  return yield* Effect.gen(function* () {
    const resource = yield* getJson(`${instance}/.well-known/oauth-protected-resource/mcp`).pipe(
      Effect.flatMap((json) => decodeResourceMetadata(json).pipe(Effect.mapError(unreachable))),
    );
    if (resource.authorization_servers[0] !== instance) return yield* unreachable();
    const metadata = yield* getJson(`${instance}/.well-known/oauth-authorization-server`).pipe(
      Effect.flatMap((json) => decodeServerMetadata(json).pipe(Effect.mapError(unreachable))),
    );
    const endpoints = {
      issuer: metadata.issuer,
      authorizationEndpoint: metadata.authorization_endpoint,
      tokenEndpoint: metadata.token_endpoint,
      resource: resource.resource,
      ...(metadata.patchy_desktop_directory_supported ? { directorySupported: true } : {}),
      browserSignInClient: metadata.patchy_browser_sign_in_client_id ?? null,
    } satisfies Discovered;
    if (!endpointsAllowed(instance, endpoints)) return yield* unreachable();
    return endpoints;
  }).pipe(
    Effect.timeoutOrElse({
      duration: DISCOVERY_DEADLINE,
      orElse: () => Effect.fail(unreachable()),
    }),
  );
});

/** What one attempt was started with, which its answer is checked against. */
export interface Expected {
  readonly state: string;
  readonly issuer: string;
}

/**
 * A request to the listener: `other` (not the callback, 404) and `stray` (not this attempt's state)
 * leave the attempt waiting; `denied` (a no), `failed` (not Patchy's exact `iss`, or no code) and
 * `code` end it.
 */
export type Callback =
  | { readonly kind: "other" }
  | { readonly kind: "stray" }
  | { readonly kind: "denied"; readonly error: string }
  | { readonly kind: "failed" }
  | { readonly kind: "code"; readonly code: string };

export function readCallback(method: string | undefined, url: URL, expected: Expected): Callback {
  if (method !== "GET" || url.pathname !== CALLBACK_PATH) return { kind: "other" };
  const params = url.searchParams;
  const single = (name: string) => (params.getAll(name).length === 1 ? params.get(name) : null);
  if (single("state") !== expected.state) return { kind: "stray" };
  // RFC 9207: the answer names its issuer exactly, an error included, or it isn't Patchy's.
  if (single("iss") !== expected.issuer) return { kind: "failed" };
  const error = single("error");
  if (error !== null) return { kind: "denied", error };
  const code = single("code");
  return code === null || code === "" ? { kind: "failed" } : { kind: "code", code };
}

/** A verifier and its S256 challenge, and a state, each from 32 random bytes. */
export const freshSecrets = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const verifier = Base64Url.encode(yield* random.randomBytes(32));
  const challenge = Base64Url.encode(
    yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)),
  );
  const state = Base64Url.encode(yield* random.randomBytes(32));
  return { verifier, challenge, state };
});

/** Patchy's consent page for this attempt. `resource` names the door, as every token request does. */
export function authorizeUrl(
  endpoints: Endpoints,
  input: {
    readonly clientId: string;
    readonly redirectUri: string;
    readonly challenge: string;
    readonly state: string;
  },
): string {
  const url = new URL(endpoints.authorizationEndpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    code_challenge: input.challenge,
    code_challenge_method: "S256",
    state: input.state,
    resource: endpoints.resource,
    scope: "patches",
    ...(endpoints.directorySupported ? { patchy_desktop_directory: "1" } : {}),
  }).toString();
  return url.href;
}

/**
 * Where consent opens: the person's own browser only when the instance names exactly this app's
 * client as the one it hands a window sign-in (`patchy_browser_sign_in_client_id`); else the app's
 * embedded view, which signs the window in on the way.
 */
export const signInRoute = (
  browserSignInClient: string | null,
  clientId: string,
): "browser" | "embedded" => (browserSignInClient === clientId ? "browser" : "embedded");

/**
 * The window's sign-in a code exchange answered with: a one-use address, why there is none
 * (`unavailable` or `rate_limited`, as Patchy words it; `refused` for an address this app won't
 * open), or nothing at all. The address is a credential: never logged, stored or shown.
 */
export type Handoff =
  | { readonly kind: "address"; readonly url: string }
  | { readonly kind: "error"; readonly reason: "unavailable" | "rate_limited" | "refused" }
  | { readonly kind: "none" };

/**
 * Whether the app opens a hand-off address: https anywhere (production passes through its sign-in
 * provider's own origin), or plain http only on the instance's own loopback dev origin; never with
 * credentials in it.
 */
export function handoffAllowed(address: string, instance: string): boolean {
  const url = URL.parse(address);
  const origin = URL.parse(instance);
  if (url === null || origin === null || url.username !== "" || url.password !== "") return false;
  return url.protocol === "https:" || (isDevInstance(origin) && url.origin === origin.origin);
}

/**
 * The window's sign-in in a code exchange's answer (never a refresh's). An address counts only
 * alone and only where `handoffAllowed`; an error Patchy didn't name reads as `unavailable`.
 */
export function handoffOf(answer: unknown, instance: string): Handoff {
  if (typeof answer !== "object" || answer === null) return { kind: "none" };
  const { patchy_browser_sign_in: address, patchy_browser_sign_in_error: error } = answer as {
    readonly patchy_browser_sign_in?: unknown;
    readonly patchy_browser_sign_in_error?: unknown;
  };
  if (error !== undefined) {
    return { kind: "error", reason: error === "rate_limited" ? "rate_limited" : "unavailable" };
  }
  if (address === undefined) return { kind: "none" };
  return typeof address === "string" && handoffAllowed(address, instance)
    ? { kind: "address", url: address }
    : { kind: "error", reason: "refused" };
}

/** A grant from what discovery found, for refresh and the stored pair. */
export function grantOf(instance: string, clientId: string, endpoints: Endpoints): Grant {
  return {
    instanceUrl: instance,
    clientId,
    issuer: endpoints.issuer,
    tokenEndpoint: endpoints.tokenEndpoint,
    resource: endpoints.resource,
  };
}

/**
 * How the listener answers once an attempt settles: the embedded view lands on Home; the person's
 * browser, and any failure, get a page that says what happened.
 */
export type Reply =
  | { readonly kind: "home"; readonly url: string }
  | { readonly kind: "page"; readonly text: string };

/** An answer that arrived, and how to reply to the view that brought it. */
export interface Arrived {
  readonly callback: Exclude<Callback, { readonly kind: "other" } | { readonly kind: "stray" }>;
  readonly reply: (reply: Reply) => void;
}

/**
 * A one-shot listener on 127.0.0.1 for one attempt: its port, and the first answer to it, held open
 * until `reply` (so the embedded view lands on Patchy's Home, or the person's browser says to go back
 * to the app, once the exchange has worked). After that answer every request gets 410. Closed with
 * the scope.
 */
export const listen = Effect.fn("PatchySignIn.listen")(function* (expected: Expected) {
  const arrived = Promise.withResolvers<Arrived>();
  let used = false;
  const server = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new Promise<NodeHttp.Server>((resolve, reject) => {
          const server = NodeHttp.createServer((request, response) => {
            const url = URL.parse(request.url ?? "/", "http://127.0.0.1");
            const callback =
              url === null
                ? ({ kind: "other" } as const)
                : readCallback(request.method, url, expected);
            response.setHeader("cache-control", "no-store");
            response.setHeader("referrer-policy", "no-referrer");
            if (callback.kind === "other") return void response.writeHead(404).end();
            if (used) return void response.writeHead(410).end("This sign-in is over.");
            if (callback.kind === "stray") {
              return void response
                .writeHead(400)
                .end("This answer isn't for the sign-in in progress.");
            }
            used = true;
            arrived.resolve({
              callback,
              reply: (reply) => {
                if (reply.kind === "home") {
                  response.writeHead(303, { location: reply.url }).end();
                } else {
                  response
                    .writeHead(200, {
                      "content-type": "text/html; charset=utf-8",
                      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
                    })
                    .end(
                      `<!doctype html><meta charset="utf-8"><title>Patchy</title><body style="font:15px system-ui;margin:3rem;color:#222">${reply.text}</body>`,
                    );
                }
              },
            });
          });
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => resolve(server));
        }),
      catch: () => new SignInFailed({ reason: "listener" }),
    }),
    (server) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
  );
  const address = server.address();
  if (address === null || typeof address === "string") {
    return yield* new SignInFailed({ reason: "listener" });
  }
  return {
    redirectUri: `http://127.0.0.1:${address.port}${CALLBACK_PATH}`,
    arrived: Effect.promise(() => arrived.promise),
  };
});

/**
 * The person's words for how an attempt ended, for the page the listener answers with: a failure
 * in either route, and a browser-route sign-in that worked.
 */
export const replyText = {
  cancelled: "Sign-in was cancelled. Go back to Patchy to try again.",
  failed: "Sign-in didn't finish. Go back to Patchy and try again.",
  signedIn: "Signed in. Go back to the Patchy app.",
} as const;
