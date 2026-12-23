import type { ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import { hasLoopbackPeer } from "../auth/utils.ts";
import type { McpGatewayRoute } from "../mcp/McpGateway.ts";
import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { GRANT_PREFIX, NOT_SENT } from "./ConnectionBinding.ts";
import { ConnectionGrants } from "./ConnectionGrants.ts";
import { unknownResult } from "./PatchyApps.ts";
import type { McpClientOAuth } from "../mcp/McpClientOAuth.ts";
import { relayRequest } from "./RelayHttp.ts";
import { checkToolRequest, type ToolPolicy, type relayMessage } from "./RelayTools.ts";

// Upstream response headers are restricted to content-type and mcp-*. Only Desktop can mark
// a refusal as safe to retry, and only until the first send (including a send answered with 401).
export const withDelivery = Effect.fn("RelayCaller.withDelivery")(function* <E, R>(
  handle: (
    bearer: string,
    sent: () => void,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  recover: (
    effect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, R>,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const bearer = parseBearerToken(request) ?? "";
  let sent = false;
  const response = yield* handle(bearer, () => {
    sent = true;
  }).pipe(recover);
  return !sent && bearer.startsWith(GRANT_PREFIX)
    ? HttpServerResponse.setHeader(response, NOT_SENT, "1")
    : response;
});

export const refuse = (status: number, error: string, message: string) =>
  HttpServerResponse.jsonUnsafe(
    { error, message },
    { status, headers: { "cache-control": "no-store" } },
  );

const localOnly = refuse(
  403,
  "local_process_required",
  "Calls must come from a local process, not a browser page.",
);
export const refuseOrigin = (bearer: string) =>
  bearer.startsWith(GRANT_PREFIX) ? localOnly : HttpServerResponse.empty({ status: 403 });
export const expired = HttpServerResponse.empty({ status: 404 });
export const signIn = (name: string) =>
  refuse(401, "mcp_sign_in_required", `Sign in to ${name} in Patchy, then try again.`);

export interface Caller {
  dispatched?: Effect.Effect<void>;
  route: McpGatewayRoute;
  logId: { threadId: ThreadId } | { grantId: string };
  policy: ToolPolicy;
  check: Effect.Effect<ToolPolicy, HttpServerResponse.HttpServerResponse>;
  signInRequired: (handshake: boolean) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
}

type Denial = Extract<Effect.Success<ReturnType<ConnectionGrants["Service"]["resolve"]>>, string>;
const unavailable = refuse(
  503,
  "connection_access_unavailable",
  "Couldn’t check connection access. Try again.",
);
const grantDenial = (name: string, reason: Denial) => {
  switch (reason) {
    case "remote":
      return localOnly;
    case "revoked":
      return refuse(403, "connection_access_revoked", "This connection access was removed.");
    case "signed-out":
      return signIn(name);
    case "denied":
      return refuse(403, "connection_access_denied", `This access does not include ${name}.`);
    case "paused":
      return refuse(
        403,
        "connection_access_paused",
        `Turn on ${name} and the gateway in Settings.`,
      );
    case "removed":
      return refuse(403, "connection_removed", `${name} is no longer configured in Settings.`);
    case "changed":
      return refuse(
        403,
        "connection_access_needs_approval",
        `Check ${name} in Settings and approve access again.`,
      );
  }
};

export const makeGrantCaller = Effect.gen(function* () {
  const grants = Option.getOrUndefined(yield* Effect.serviceOption(ConnectionGrants));
  return Effect.fn("RelayCaller.resolve")(function* (
    request: HttpServerRequest.HttpServerRequest,
    bearer: string,
    name: string,
  ): Effect.fn.Return<Caller | HttpServerResponse.HttpServerResponse | undefined> {
    if (!grants || !bearer.startsWith(GRANT_PREFIX)) return;
    // Defense in depth: even a tunnel terminating on loopback must not carry a local key.
    const local =
      hasLoopbackPeer(request) &&
      ["cf-ray", "x-forwarded-for", "forwarded", "x-forwarded-host"].every(
        (h) => request.headers[h] === undefined,
      );
    const grant = yield* grants
      .resolve(bearer, name, local)
      .pipe(Effect.orElseSucceed(() => unavailable));
    if (!grant || HttpServerResponse.isHttpServerResponse(grant)) return grant;
    if (typeof grant === "string") return grantDenial(name, grant);
    if (request.method === "GET")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "POST, DELETE" } });
    if (request.method === "DELETE" && !request.headers["mcp-session-id"]) return expired;
    return {
      route: grant.route,
      dispatched: grant.dispatched,
      logId: { grantId: grant.id },
      policy: { kind: "allow", tools: grant.tools },
      check: grant.authorize.pipe(
        Effect.mapError(() => unavailable),
        Effect.flatMap((tools) =>
          typeof tools === "string"
            ? Effect.fail(grantDenial(name, tools))
            : Effect.succeed({ kind: "allow" as const, tools }),
        ),
      ),
      signInRequired: () => Effect.succeed(signIn(name)),
    };
  });
});

export const dispatch = Effect.fn("RelayCaller.dispatch")(function* (
  caller: Caller,
  client: HttpClient.HttpClient,
  oauth: McpClientOAuth["Service"],
  outgoing: HttpClientRequest.HttpClientRequest,
  message: ReturnType<typeof relayMessage>,
  sent: () => void,
) {
  const { upstream } = caller.route;
  let policy = caller.policy;
  const refused = () =>
    outgoing.method === "POST" &&
    checkToolRequest(upstream.name, policy, message, outgoing.headers);
  const blocked = refused();
  if (blocked) return { response: blocked, policy };
  // Startup failures live in Settings. Only a failed call mid-turn needs a chat prompt.
  const handshake =
    outgoing.method !== "POST" ||
    message?.method === "initialize" ||
    message?.method === "server/discover";
  const authorize = Effect.gen(function* () {
    policy = yield* caller.check;
    const denied = refused();
    if (denied) return yield* Effect.fail(denied);
    if (message?.method === "tools/call" && caller.dispatched) yield* caller.dispatched;
  });
  const interruption = relayInterruption(caller, message);
  const response = yield* relayRequest(
    HttpClient.withScope(client),
    oauth,
    upstream,
    outgoing,
    authorize,
    undefined,
    (pending) => {
      if (pending) sent();
      interruption.waiting(pending);
    },
  ).pipe(
    Effect.raceFirst(interruption.ended),
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
      const lost = interruption.lost();
      return lost ? Effect.succeed(lost) : Effect.failCause(cause);
    }),
    Effect.catchIf(HttpServerResponse.isHttpServerResponse, Effect.succeed),
  );
  return { response: response ?? (yield* caller.signInRequired(handshake)), policy };
});

function relayInterruption(caller: Caller, message: ReturnType<typeof relayMessage>) {
  const { policy, route } = caller;
  const name = Predicate.isObject(message?.params) && message.params.name;
  const change =
    policy.kind === "allow" &&
    message?.method === "tools/call" &&
    typeof name === "string" &&
    policy.tools.some((t) => t.name === name && t.changes);
  let pending = false;
  const unknown = () =>
    HttpServerResponse.jsonUnsafe(
      {
        jsonrpc: "2.0",
        id: message?.id,
        result: {
          isError: true,
          structuredContent: { error: "outcome_unknown" },
          content: [
            { type: "text", text: unknownResult(route.upstream.name, String(name), false) },
          ],
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  return {
    waiting: (value: boolean) => {
      pending = change && value;
    },
    lost: () => (pending ? unknown() : undefined),
    ended: Effect.andThen(route.ended, () => {
      if (pending) return Effect.succeed(unknown());
      return policy.kind === "block"
        ? Effect.succeed(expired)
        : caller.check.pipe(
            Effect.as(expired),
            Effect.catch(Effect.succeed),
            Effect.map((response) => (pending ? unknown() : response)),
          );
    }),
  };
}
