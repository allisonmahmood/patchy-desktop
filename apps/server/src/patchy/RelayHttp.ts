// Sessions, scheduled reads and connection grants share this authenticated last hop.
import { mcpServerVariableRecord } from "@patchy-desktop/contracts/agentTools";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientError from "effect/http/HttpClientError";
import type { McpClientOAuth } from "../mcp/McpClientOAuth.ts";
import type { McpGatewayUpstream } from "../mcp/McpGateway.ts";

/** Sample the same signals synchronously after a grant's live authorization check. */
export function gatewaySignal(policy: Deferred.Deferred<void>, server: Deferred.Deferred<void>) {
  return {
    ended: Effect.raceFirst(Deferred.await(policy), Deferred.await(server)),
    changed: () => Deferred.isDoneUnsafe(policy) || Deferred.isDoneUnsafe(server),
  };
}

// Only the client can supply the session and per-message routing. It also owns the negotiated
// version once it sends one; a configured version fills in only before that, as it always has.
const perMessageHeaders = new Set(["mcp-session-id", "mcp-method", "mcp-name"]);
const VERSION_HEADER = "mcp-protocol-version";

export function connectionHeaders({ transport }: McpGatewayUpstream) {
  return Object.fromEntries(
    Object.entries(mcpServerVariableRecord(transport.headers))
      .map(([header, value]) => [header.toLowerCase(), value] as const)
      .filter(([header]) => header !== "authorization" && !perMessageHeaders.has(header)),
  );
}

export const relayRequest = Effect.fn("RelayHttp.relayRequest")(function* <E, R>(
  client: HttpClient.HttpClient.With<HttpClientError.HttpClientError, R>,
  oauth: McpClientOAuth["Service"],
  upstream: McpGatewayUpstream,
  request: HttpClientRequest.HttpClientRequest,
  authorize: Effect.Effect<void, E>,
  acceptToken?: (secret: string) => boolean,
  waitingForHeaders?: (waiting: boolean) => void,
) {
  // Only the current OAuth grant can supply Authorization, even after a refresh.
  const configured = connectionHeaders(upstream);
  // A routing header such as Mcp-Tenant can be part of the approved destination.
  const forwarded = Object.fromEntries(
    Object.entries(request.headers).filter(
      ([key]) => !key.startsWith("mcp-") || key === VERSION_HEADER || !(key in configured),
    ),
  );
  const send = Effect.fn("RelayHttp.send")(function* (token: string) {
    // A token refresh may have waited on the issuer while access changed.
    yield* authorize;
    if (acceptToken && !acceptToken(token)) return undefined;
    const outgoing = request.pipe(
      HttpClientRequest.setHeaders({ ...configured, ...forwarded }),
      HttpClientRequest.bearerToken(token),
    );
    // Keep tokens on the configured destination and upstream URLs out of spans.
    // The caller's scope owns cancellation when a session or schedule stops.
    waitingForHeaders?.(true);
    const response = yield* client.execute(outgoing).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );
    waitingForHeaders?.(false);
    return response;
  });
  const token = yield* oauth.accessToken(upstream);
  if (!token) return undefined;
  const response = yield* send(token);
  if (response?.status !== 401) return response;
  const next = yield* oauth.accessToken(upstream, token);
  if (!next || next === token) return undefined;
  const retried = yield* send(next);
  return retried?.status === 401 ? undefined : retried;
});
