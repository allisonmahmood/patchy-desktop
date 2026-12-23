// /mcp/up/<name> exchanges a session credential or a local connection grant on the last hop.
// Claude command routes use the same session check before bridging JSON-RPC to stdio.
import * as Relay from "../patchy/RelayCaller.ts";
import { otherSettingsChanged, relayMessage, relayResponse } from "../patchy/RelayTools.ts";
import type { ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import { relayToolsOff } from "@patchy-desktop/contracts/patchy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { requestUrl } from "../requestUrl.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { gatewayStillAllows } from "./mcpGatewayPolicy.ts";
import * as McpSignInNotices from "./McpSignInNotices.ts";

/** JSON-RPC requests are small; a body past this is not one an MCP client sends. */
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const SESSION_HEADER = "mcp-session-id";

const isForwardedRequestHeader = (name: string) =>
  name === "accept" ||
  name === "content-type" ||
  name === "last-event-id" ||
  // mcp-protocol-version and the per-message headers of newer protocols; the session id is
  // checked against the route first.
  (name.startsWith("mcp-") && name !== SESSION_HEADER);

const isForwardedResponseHeader = (name: string) =>
  name === "content-type" || name.startsWith("mcp-");

class RequestTooLarge {
  readonly _tag = "RequestTooLarge";
}

/** Reads at most `MAX_REQUEST_BYTES`, whatever Content-Length claims. */
const readBounded = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    return request.stream.pipe(
      Stream.runForEach((chunk) =>
        Effect.suspend(() => {
          size += chunk.byteLength;
          if (size > MAX_REQUEST_BYTES) return Effect.fail(new RequestTooLarge());
          chunks.push(chunk);
          return Effect.void;
        }),
      ),
      Effect.map(() => {
        const body = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return body;
      }),
    );
  });

/** The body of a POST, if any; none at all when it is too large. */
const readBody = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
  if (request.method !== "POST") return Option.some(undefined);
  if (Number(request.headers["content-length"] ?? "0") > MAX_REQUEST_BYTES) return Option.none();
  return yield* readBounded(request).pipe(
    Effect.asSome,
    Effect.catchTags({ RequestTooLarge: () => Effect.succeedNone }),
  );
});

const makeHandler = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const gateway = yield* McpGateway.McpGateway;
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const client = yield* HttpClient.HttpClient;

  /**
   * Return the disabled tool names for this route, or undefined if the thread lost the server.
   */
  const stillAllowed = Effect.fn("McpGatewayHttp.stillAllowed")(
    function* (threadId: ThreadId, upstream: Parameters<typeof gatewayStillAllows>[2]) {
      const current = yield* settings.getSettings;
      const thread = yield* projections.getThreadShell(threadId);
      return thread && gatewayStillAllows(current, thread, upstream)
        ? relayToolsOff(current, thread.projectId, upstream.name)
        : undefined;
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => undefined)),
  );

  const notices = yield* McpSignInNotices.McpSignInNotices;

  const grantCaller = yield* Relay.makeGrantCaller;
  const resolve = Effect.fn("McpGatewayHttp.resolve")(function* (
    request: HttpServerRequest.HttpServerRequest,
    bearer: string,
    name: string,
  ): Effect.fn.Return<Relay.Caller | HttpServerResponse.HttpServerResponse | undefined> {
    const scope = yield* registry.resolve(bearer);
    if (!scope) return yield* grantCaller(request, bearer, name);
    const { threadId, providerSessionId } = scope.thread;
    const route = yield* gateway.upstream(scope, name);
    const names = route && (yield* stillAllowed(threadId, route.upstream));
    if (!route || !names) {
      yield* Effect.logWarning("mcp-gateway.refused", {
        threadId,
        server: name,
        reason: route ? "not_allowed" : "not_routed",
      });
      return Relay.expired;
    }
    return {
      route,
      logId: { threadId },
      policy: { kind: "block", names },
      check: Effect.gen(function* () {
        const current = yield* registry.resolve(bearer);
        if (
          current?.thread.providerSessionId !== providerSessionId ||
          current.thread.threadId !== threadId ||
          !(yield* route.active)
        )
          return yield* Effect.fail(Relay.expired);
        const disabled = yield* stillAllowed(threadId, route.upstream);
        if (!disabled) return yield* Effect.fail(Relay.expired);
        return { kind: "block", names: disabled } as const;
      }),
      signInRequired: Effect.fnUntraced(function* (handshake) {
        if (!(yield* route.active)) return Relay.expired;
        route.setSignInRequired(true);
        if (!handshake) yield* notices.announce(threadId, name);
        return Relay.signIn(name);
      }),
    };
  });

  /** A command server the session's own credential still reaches. Connection grants never do. */
  const command = Effect.fn("McpGatewayHttp.command")(function* (bearer: string, name: string) {
    const scope = yield* registry.resolve(bearer);
    if (!scope) return undefined;
    const { threadId, providerSessionId } = scope.thread;
    const route = (yield* gateway.stdio(threadId, providerSessionId))?.get(name);
    // Nothing filters a command server's calls, so one with a tool switched off is withheld.
    const disabled = route && (yield* stillAllowed(threadId, route));
    return disabled?.length === 0 ? route : undefined;
  });

  const handle = Effect.fnUntraced(function* (bearer: string, sent: () => void) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // The transport allows no browser Origin; refuse it before credentials, as the MCP spec requires.
    if (request.headers.origin !== undefined) return Relay.refuseOrigin(bearer);
    const url = requestUrl(request);
    if (Option.isNone(url)) return HttpServerResponse.empty({ status: 400 });
    const name = url.value.pathname.slice(McpGateway.MCP_GATEWAY_PATH_PREFIX.length);
    if (name.length === 0 || name.includes("/")) return HttpServerResponse.empty({ status: 404 });
    const method = request.method;
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, POST, DELETE" } });
    }

    const local = name.startsWith("~") ? yield* command(bearer, name) : undefined;
    if (local) {
      const body = yield* readBody(request);
      if (Option.isNone(body)) return HttpServerResponse.empty({ status: 413 });
      // Access can change while the body arrives.
      if ((yield* command(bearer, name)) !== local) return Relay.expired;
      return yield* local.handle(method, request.headers[SESSION_HEADER], body.value);
    }

    const caller = yield* resolve(request, bearer, name);
    if (HttpServerResponse.isHttpServerResponse(caller)) return caller;
    if (caller === undefined) {
      yield* Effect.logWarning("mcp-gateway.refused", { server: name, reason: "credential" });
      return HttpServerResponse.jsonUnsafe(
        {
          error: "invalid_mcp_credential",
          message: "A valid Patchy MCP credential is required.",
        },
        {
          status: 401,
          headers: {
            "cache-control": "no-store",
            "www-authenticate": 'Bearer error="invalid_token"',
          },
        },
      );
    }
    const { route } = caller;
    const { upstream } = route;

    // An upstream session belongs to the credential it was created for; an unknown one is
    // answered as expired, so the agent starts its own.
    const sessionId = request.headers[SESSION_HEADER];
    if (sessionId !== undefined && !route.ownsSession(sessionId)) {
      return HttpServerResponse.empty({ status: 404 });
    }

    const read = yield* readBody(request);
    if (Option.isNone(read)) return HttpServerResponse.empty({ status: 413 });
    const body = read.value;

    const forwarded: Record<string, string> = {};
    for (const [header, value] of Object.entries(request.headers)) {
      if (value !== undefined && isForwardedRequestHeader(header)) forwarded[header] = value;
    }
    if (sessionId !== undefined) forwarded[SESSION_HEADER] = sessionId;
    const message = body && relayMessage(body);
    let outgoing = HttpClientRequest.make(method)(upstream.transport.url).pipe(
      HttpClientRequest.setHeaders(forwarded),
    );
    if (body !== undefined) {
      outgoing = HttpClientRequest.bodyUint8Array(
        outgoing,
        body,
        request.headers["content-type"] ?? "application/json",
      );
    }

    const result = yield* Relay.dispatch(caller, client, oauth, outgoing, message, sent);
    const { response, policy } = result;
    if (HttpServerResponse.isHttpServerResponse(response)) return response;
    if (response.status >= 300 && response.status < 400) {
      yield* Effect.logWarning("mcp-gateway.refused", {
        ...caller.logId,
        server: name,
        reason: "upstream_redirect",
      });
      return Relay.refuse(502, "mcp_upstream_redirect", `${name} answered with a redirect.`);
    }
    // A grant's own call may have changed something, so its caller hears the outcome.
    if (policy.kind === "block" && !(yield* route.active)) return Relay.expired;
    const issued = response.headers[SESSION_HEADER];
    if (issued !== undefined && response.status < 300) route.claimSession(issued);
    if (response.status < 300) route.setSignInRequired(false);
    if (method === "DELETE" && sessionId !== undefined && response.status < 300) {
      route.dropSession(sessionId);
    }
    const headers: Record<string, string> = {
      // Event streams must reach the agent as they arrive, not after compression buffers them.
      "cache-control": "no-store, no-transform",
    };
    for (const [header, value] of Object.entries(response.headers)) {
      if (value !== undefined && isForwardedResponseHeader(header)) headers[header] = value;
    }
    return HttpServerResponse.stream(
      // Route revocation ends open streams. A tool switch only affects subsequent requests.
      relayResponse(
        response.stream,
        headers["content-type"],
        message,
        response.status === 200 || policy.kind === "allow" ? policy : { kind: "block", names: [] },
      ).pipe(Stream.interruptWhen(route.ended)),
      {
        status: response.status,
        headers,
        ...(headers["content-type"] ? { contentType: headers["content-type"] } : {}),
      },
    );
  });
  return Relay.withDelivery(
    handle,
    Effect.catch((cause) =>
      Effect.logWarning("mcp-gateway.upstream-failed", {
        cause:
          typeof cause === "object" && cause !== null && "_tag" in cause ? cause._tag : "unknown",
      }).pipe(
        Effect.as(
          Relay.refuse(502, "mcp_upstream_unreachable", "The MCP server couldn't be reached."),
        ),
      ),
    ),
  );
});

/** Only changes outside tool choices invalidate open streams. */
const layerPolicyWatch = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const gateway = yield* McpGateway.McpGateway;
    const changes = yield* settings.subscribeChanges;
    const initial = yield* settings.getSettings.pipe(Effect.option);
    yield* Stream.fromIterable(Option.toArray(initial)).pipe(
      Stream.concat(changes),
      Stream.zipWithPrevious,
      Stream.drop(Option.isSome(initial) ? 1 : 0),
      Stream.runForEach(([previous, current]) =>
        Option.isNone(previous) || otherSettingsChanged(previous.value, current)
          ? gateway.policyChanged(current)
          : Effect.void,
      ),
      Effect.forkScoped,
    );
  }),
);

export const layer = Layer.mergeAll(
  Layer.unwrap(
    makeHandler.pipe(
      Effect.map((handler) =>
        HttpRouter.add("*", `${McpGateway.MCP_GATEWAY_PATH_PREFIX}*`, handler),
      ),
    ),
  ),
  layerPolicyWatch,
).pipe(
  // Its own fetch client: redirect handling above depends on it.
  Layer.provide(FetchHttpClient.layer),
);
