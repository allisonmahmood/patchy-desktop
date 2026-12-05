// Patchy prototype: the local `patchy` endpoint a native session's server points at, opened with its
// own credential (withLocalPatchy) and sent on to Patchy with the current token, Patchy's wire intact.
// The agent never sees Patchy's 401 or OAuth challenge: an unusable connection is answered in
// Patchy's own shapes, in plain words. Hook: server.ts adds this route.
import { LOCAL_PATCHY_PATH } from "@patchy-desktop/provider-core/server/patchy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as PatchyAccount from "./PatchyAccount.ts";
import { DoorRoutes } from "./PatchyAppsTools.ts";

/** Patchy's own cap on a request body is 1 MiB plus 64 KiB; nothing larger is read. */
const MAX_BODY_BYTES = 1_114_112;
const MODERN = "2026-07-28";
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
/** The request headers Patchy's door reads; nothing else of the agent's goes on. */
const FORWARDED_HEADERS = [
  "content-type",
  "accept",
  "mcp-protocol-version",
  "mcp-method",
  "mcp-name",
  "last-event-id",
];

/** Why a request is answered here instead of by Patchy, in words an agent passes on. */
export const REFUSALS = {
  notSignedIn:
    "This app isn't signed in to Patchy, so its company tools can't be used right now. Tell the person to sign in to Patchy from the app's sidebar, then try again.",
  ended:
    "Patchy ended this app's connection, so its company tools can't be used right now. Tell the person to press Reconnect under Tools in the app's sidebar, then try again.",
  offline:
    "Patchy can't be reached right now. Try again in a moment; if it keeps happening, tell the person.",
  routeOff: "Patchy isn't available in this conversation.",
} as const;

/** The JSON-RPC request in a body, as far as answering it needs: its id, method and revision. */
export function readMessage(body: string): {
  readonly id: string | number | undefined;
  readonly method: string | undefined;
  readonly modern: boolean;
} {
  try {
    const message: unknown = JSON.parse(body);
    if (typeof message !== "object" || message === null) {
      return { id: undefined, method: undefined, modern: false };
    }
    const { id, method, params } = message as { id?: unknown; method?: unknown; params?: unknown };
    const meta =
      typeof params === "object" && params !== null
        ? (params as { _meta?: Record<string, unknown> })._meta
        : undefined;
    return {
      id: typeof id === "string" || typeof id === "number" ? id : undefined,
      method: typeof method === "string" ? method : undefined,
      modern: meta?.[VERSION_KEY] === MODERN,
    };
  } catch {
    return { id: undefined, method: undefined, modern: false };
  }
}

/**
 * An answer made here, in the shape Patchy answers: a tool call refused with `text` (isError, over
 * 200, as Patchy refuses by policy), any other request a JSON-RPC error, a notification nothing.
 */
export function refusalResponse(
  message: ReturnType<typeof readMessage>,
  text: string,
): HttpServerResponse.HttpServerResponse {
  const headers = { "cache-control": "no-store" };
  if (message.id === undefined) return HttpServerResponse.empty({ status: 202, headers });
  if (message.method === "tools/call") {
    return HttpServerResponse.jsonUnsafe(
      {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          ...(message.modern ? { resultType: "complete" } : {}),
          content: [{ type: "text", text }],
          isError: true,
        },
      },
      { headers },
    );
  }
  return HttpServerResponse.jsonUnsafe(
    { jsonrpc: "2.0", id: message.id, error: { code: -32603, message: text } },
    { headers },
  );
}

/** A JSON-RPC answer's result, or undefined. */
const resultOf = (text: string): unknown => {
  try {
    return (JSON.parse(text) as { result?: unknown }).result;
  } catch {
    return undefined;
  }
};

const unauthorized = HttpServerResponse.jsonUnsafe(
  { error: "invalid_mcp_credential", message: "A valid Patchy MCP credential is required." },
  { status: 401, headers: { "cache-control": "no-store" } },
);

const handle = Effect.fn("PatchyForward.handle")(function* (input: {
  readonly registry: McpSessionRegistry.McpSessionRegistry["Service"];
  readonly account: PatchyAccount.PatchyAccount["Service"];
  readonly routes: DoorRoutes["Service"];
}) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const token = parseBearerToken(request) ?? "";
  const invocation = token === "" ? undefined : yield* input.registry.resolve(token);
  if (invocation?.thread === undefined) return unauthorized;
  if (Number(request.headers["content-length"]) > MAX_BODY_BYTES) {
    return HttpServerResponse.empty({ status: 413 });
  }
  const body =
    request.method === "POST" ? yield* request.text.pipe(Effect.orElseSucceed(() => "")) : "";
  if (body.length > MAX_BODY_BYTES) return HttpServerResponse.empty({ status: 413 });
  const message = readMessage(body);
  // Decided live: a conversation switched off or moved below everything since its session began.
  const route = yield* input.routes.routeOf(
    invocation.thread.threadId,
    invocation.thread.providerInstanceId,
  );
  if (route !== "native") return refusalResponse(message, REFUSALS.routeOff);
  const door = yield* input.account.doorUrl;
  if (door === undefined) return refusalResponse(message, REFUSALS.notSignedIn);
  const headers = Object.fromEntries(
    FORWARDED_HEADERS.flatMap((name) => {
      const value = request.headers[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
  const method = request.method === "DELETE" ? "DELETE" : request.method === "GET" ? "GET" : "POST";
  const outgoing = HttpClientRequest.make(method)(door).pipe(
    HttpClientRequest.setHeaders(headers),
    request.method === "POST"
      ? HttpClientRequest.bodyText(body, headers["content-type"] ?? "application/json")
      : (outgoing) => outgoing,
  );
  const forwarded = yield* input.account.forward(outgoing);
  if (forwarded.kind !== "answer") return refusalResponse(message, REFUSALS[forwarded.kind]);
  const answer = forwarded.response;
  const text = yield* answer.text.pipe(Effect.orElseSucceed(() => ""));
  if (message.method === "tools/call" && answer.status === 200) {
    yield* input.account.noteToolResult(resultOf(text));
  }
  return HttpServerResponse.text(text, {
    status: answer.status,
    contentType: answer.headers["content-type"] ?? "application/json",
    headers: { "cache-control": "no-store" },
  });
});

/** The local `patchy` endpoint on the app's own server, for every method a client sends. */
export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const handler = handle({
      registry: yield* McpSessionRegistry.McpSessionRegistry,
      account: yield* PatchyAccount.PatchyAccount,
      routes: yield* DoorRoutes,
    });
    return Layer.mergeAll(
      HttpRouter.add("POST", LOCAL_PATCHY_PATH, handler),
      HttpRouter.add("GET", LOCAL_PATCHY_PATH, handler),
      HttpRouter.add("DELETE", LOCAL_PATCHY_PATH, handler),
    );
  }),
);
