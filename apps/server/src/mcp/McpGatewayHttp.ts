// /mcp/up/<name> exchanges a session credential or a local connection grant on the last hop.
import { makeRelayCaller, refuse, refuseOrigin, relayInterruption } from "../patchy/RelayCaller.ts";
import {
  checkToolRequest,
  otherSettingsChanged,
  relayMessage,
  relayResponse,
} from "../patchy/RelayTools.ts";
import { relayRequest } from "../patchy/RelayHttp.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { requestUrl } from "../requestUrl.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";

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

const makeHandler = Effect.gen(function* () {
  const resolve = yield* makeRelayCaller;
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const client = yield* HttpClient.HttpClient;

  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // The transport allows no browser Origin; refuse it before credentials, as the MCP spec requires.
    if (request.headers.origin !== undefined) return refuseOrigin(parseBearerToken(request) ?? "");
    const url = requestUrl(request);
    if (Option.isNone(url)) return HttpServerResponse.empty({ status: 400 });
    const name = url.value.pathname.slice(McpGateway.MCP_GATEWAY_PATH_PREFIX.length);
    if (name.length === 0 || name.includes("/")) return HttpServerResponse.empty({ status: 404 });
    const method = request.method;
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, POST, DELETE" } });
    }

    const caller = yield* resolve(request, parseBearerToken(request) ?? "", name);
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
    let policy = caller.policy;
    const { upstream } = route;

    // An upstream session belongs to the credential it was created for; an unknown one is
    // answered as expired, so the agent starts its own.
    const sessionId = request.headers[SESSION_HEADER];
    if (sessionId !== undefined && !route.ownsSession(sessionId)) {
      return HttpServerResponse.empty({ status: 404 });
    }

    let body: Uint8Array | undefined;
    if (method === "POST") {
      const declared = Number(request.headers["content-length"] ?? "0");
      if (declared > MAX_REQUEST_BYTES) return HttpServerResponse.empty({ status: 413 });
      const read = yield* readBounded(request).pipe(
        Effect.asSome,
        Effect.catchTags({ RequestTooLarge: () => Effect.succeedNone }),
      );
      if (Option.isNone(read)) return HttpServerResponse.empty({ status: 413 });
      body = read.value;
    }

    const forwarded: Record<string, string> = {};
    for (const [header, value] of Object.entries(request.headers)) {
      if (value !== undefined && isForwardedRequestHeader(header)) forwarded[header] = value;
    }
    if (sessionId !== undefined) forwarded[SESSION_HEADER] = sessionId;
    const message = body && relayMessage(body);
    const refused = () => body && checkToolRequest(name, policy, message, forwarded);
    const blocked = refused();
    if (blocked) return blocked;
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

    // Startup failures live in Settings. Only a failed call mid-turn needs a chat prompt.
    const handshake =
      body === undefined ||
      message?.method === "initialize" ||
      message?.method === "server/discover";
    const authorize = Effect.gen(function* () {
      policy = yield* caller.check;
      const denied = refused();
      if (denied) return yield* Effect.fail(denied);
    });
    const interruption = relayInterruption(caller, message);
    const response = yield* relayRequest(
      HttpClient.withScope(client),
      oauth,
      upstream,
      outgoing,
      authorize,
      undefined,
      interruption.waiting,
    ).pipe(
      Effect.raceFirst(interruption.ended),
      Effect.catchCause((cause) => {
        const lost = interruption.lost();
        return lost ? Effect.succeed(lost) : Effect.failCause(cause);
      }),
      Effect.catchIf(HttpServerResponse.isHttpServerResponse, Effect.succeed),
    );
    if (HttpServerResponse.isHttpServerResponse(response)) return response;
    if (!response) return yield* caller.signInRequired(handshake);
    if (response.status >= 300 && response.status < 400) {
      yield* Effect.logWarning("mcp-gateway.refused", {
        ...caller.logId,
        server: name,
        reason: "upstream_redirect",
      });
      return refuse(502, "mcp_upstream_redirect", `${name} answered with a redirect.`);
    }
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
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("mcp-gateway.upstream-failed", {
        cause:
          typeof cause === "object" && cause !== null && "_tag" in cause ? cause._tag : "unknown",
      }).pipe(
        Effect.as(refuse(502, "mcp_upstream_unreachable", "The MCP server couldn't be reached.")),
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
          ? gateway.policyChanged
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
