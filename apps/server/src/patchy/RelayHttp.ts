// Sessions, scheduled reads and connection grants share this authenticated last hop.
import { mcpServerVariableRecord } from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, type HttpClientError, HttpClientRequest } from "effect/http";
import type { McpClientOAuth } from "../mcp/McpClientOAuth.ts";
import type { McpGatewayUpstream } from "../mcp/McpGateway.ts";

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
  const configured = Object.fromEntries(
    Object.entries(mcpServerVariableRecord(upstream.transport.headers)).filter(
      ([header]) => header.toLowerCase() !== "authorization",
    ),
  );
  const send = Effect.fn("RelayHttp.send")(function* (token: string) {
    // A token refresh may have waited on the issuer while access changed.
    yield* authorize;
    if (acceptToken && !acceptToken(token)) return undefined;
    const outgoing = request.pipe(
      HttpClientRequest.setHeaders({ ...configured, ...request.headers }),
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
