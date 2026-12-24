// Patchy prototype: the local `patchy` endpoint a native session's server opens with its own
// credential, sent on to Patchy only as the sign-in that credential was issued under, Patchy's wire
// intact. Guarded as the base's `/mcp` is (no browser Origin, the app's own authority, bounded
// bodies); never Patchy's 401 or OAuth challenge. Hook: server.ts adds this route.
import * as McpProviderSessions from "@patchy-desktop/provider-core/server/McpProviderSessions";
import { LOCAL_PATCHY_PATH } from "@patchy-desktop/provider-core/server/patchy";
import type { ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as PatchyAccount from "./PatchyAccount.ts";
import { unknownResult } from "./PatchyApps.ts";
import { DoorRoutes } from "./PatchyAppsTools.ts";
import { noteListedTools } from "./PatchyReach.ts";

/** Patchy's own cap on a request body is 1 MiB plus 64 KiB; nothing larger is read. */
export const MAX_BODY_BYTES = 1_114_112;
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
    "Patchy can't be reached right now, so nothing was sent. Try again in a moment; if it keeps happening, tell the person.",
  routeOff: "Patchy isn't available in this conversation.",
  accountChanged: PatchyAccount.ACCOUNT_CHANGED,
  /** A read, or anything but a tool call, whose answer didn't arrive whole: safe to ask again. */
  lost: "Patchy's answer didn't arrive in full, so nothing is shown. Try again, or ask for less.",
} as const;

/** Whether each of Patchy's tools says it only reads, from the listings this endpoint passed on. */
const readOnlyTools = new Map<string, boolean>();

/** Keeps what a listing passed on says: which tools only read, and whether the Brain is on. */
const rememberListing = (text: string, generation: number | undefined, at: number) => {
  try {
    const tools = (
      JSON.parse(text) as {
        result?: {
          tools?: ReadonlyArray<{ name?: unknown; annotations?: { readOnlyHint?: unknown } }>;
        };
      }
    ).result?.tools;
    if (tools === undefined) return;
    const names: Array<{ readonly name: string }> = [];
    for (const { name, annotations } of tools) {
      if (typeof name !== "string") continue;
      readOnlyTools.set(name, annotations?.readOnlyHint === true);
      names.push({ name });
    }
    if (generation !== undefined) noteListedTools(names, { generation, at });
  } catch {
    // Not a JSON listing (an event stream, say): what is known stays as it was.
  }
};

/**
 * What a lost answer tells the agent: a tool that may change something (not known to only read)
 * may already have happened, so its result is unknown; anything else can simply be asked again.
 */
const lostText = (message: ReturnType<typeof readMessage>) =>
  message.method === "tools/call" &&
  message.tool !== undefined &&
  readOnlyTools.get(message.tool) !== true
    ? unknownResult("Patchy", message.tool, message.tool === "change_patch" && message.keyed)
    : REFUSALS.lost;

/**
 * The JSON-RPC request in a body, as far as answering it needs: its id, method and revision, and
 * for a tool call its tool and whether it carries a change key (`arguments.key`).
 */
export function readMessage(body: string): {
  readonly id: string | number | undefined;
  readonly method: string | undefined;
  readonly modern: boolean;
  readonly tool: string | undefined;
  readonly keyed: boolean;
} {
  const none = { id: undefined, method: undefined, modern: false, tool: undefined, keyed: false };
  try {
    const message: unknown = JSON.parse(body);
    if (typeof message !== "object" || message === null) return none;
    const { id, method, params } = message as { id?: unknown; method?: unknown; params?: unknown };
    const call =
      typeof params === "object" && params !== null
        ? (params as {
            _meta?: Record<string, unknown>;
            name?: unknown;
            arguments?: { key?: unknown };
          })
        : undefined;
    const key = call?.arguments?.key;
    return {
      id: typeof id === "string" || typeof id === "number" ? id : undefined,
      method: typeof method === "string" ? method : undefined,
      modern: call?._meta?.[VERSION_KEY] === MODERN,
      tool: typeof call?.name === "string" ? call.name : undefined,
      keyed: typeof key === "string" && key !== "",
    };
  } catch {
    return none;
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

/** What the endpoint needs, so a test can mount it over fakes. */
export interface ForwardDeps {
  readonly resolve: McpSessionRegistry.McpSessionRegistry["Service"]["resolve"];
  readonly account: Pick<
    PatchyAccount.PatchyAccount["Service"],
    "doorUrl" | "forward" | "noteToolResult"
  >;
  readonly routeOf: DoorRoutes["Service"]["routeOf"];
  /** The `host:port` the app gave a thread's session for its own server, if it has one. */
  readonly authorityOf: (threadId: ThreadId) => Effect.Effect<string | undefined>;
}

const handle = Effect.fn("PatchyForward.handle")(function* (deps: ForwardDeps) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  // The transport allows no browser Origin; refused before credentials, as the base's `/mcp` does.
  if (request.headers.origin !== undefined) return HttpServerResponse.empty({ status: 403 });
  const token = parseBearerToken(request) ?? "";
  const invocation = token === "" ? undefined : yield* deps.resolve(token);
  if (invocation?.thread === undefined) return unauthorized;
  // Only at the address the app gave this session: another name for this server is refused.
  const authority = yield* deps.authorityOf(invocation.thread.threadId);
  if (authority === undefined || request.headers.host !== authority) {
    return HttpServerResponse.empty({ status: 421 });
  }
  if (Number(request.headers["content-length"]) > MAX_BODY_BYTES) {
    return HttpServerResponse.empty({ status: 413 });
  }
  const read =
    request.method === "POST"
      ? yield* PatchyAccount.readBounded(request.stream, MAX_BODY_BYTES).pipe(Effect.result)
      : undefined;
  if (read?._tag === "Failure") {
    return HttpServerResponse.empty({ status: read.failure._tag === "BodyTooLarge" ? 413 : 400 });
  }
  const body = read?.success ?? "";
  const message = readMessage(body);
  // Decided live: a conversation switched off or moved below everything since its session began.
  const route = yield* deps.routeOf(
    invocation.thread.threadId,
    invocation.thread.providerInstanceId,
  );
  if (route !== "native") return refusalResponse(message, REFUSALS.routeOff);
  const door = yield* deps.account.doorUrl;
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
  // Only as the sign-in this credential was issued under (fixed when it was authenticated, above);
  // the answer comes back read whole, bounded.
  const generation = invocation.thread.patchyGeneration;
  const forwarded = yield* deps.account.forward(outgoing, generation);
  if (forwarded.kind === "lost") return refusalResponse(message, lostText(message));
  if (forwarded.kind !== "answer") return refusalResponse(message, REFUSALS[forwarded.kind]);
  const answer = forwarded.answer;
  // A server error (Patchy's, or a gateway's in front of it) can't say whether a change ran: it
  // reads as a lost answer, not as Patchy's own word.
  if (answer.status >= 500 && message.method === "tools/call") {
    return refusalResponse(message, lostText(message));
  }
  if (message.method === "tools/list" && answer.status === 200)
    rememberListing(answer.text, generation, yield* Clock.currentTimeMillis);
  if (message.method === "tools/call" && answer.status === 200 && generation !== undefined) {
    yield* deps.account.noteToolResult(resultOf(answer.text), generation);
  }
  const retryAfter = answer.headers["retry-after"];
  return HttpServerResponse.text(answer.text, {
    status: answer.status,
    contentType: answer.headers["content-type"] ?? "application/json",
    headers: {
      "cache-control": "no-store",
      ...(retryAfter === undefined ? {} : { "retry-after": retryAfter }),
    },
  });
});

/** The endpoint over `deps`, for every method a client sends. */
export const routeFor = (deps: ForwardDeps) => {
  const handler = handle(deps);
  return Layer.mergeAll(
    HttpRouter.add("POST", LOCAL_PATCHY_PATH, handler),
    HttpRouter.add("GET", LOCAL_PATCHY_PATH, handler),
    HttpRouter.add("DELETE", LOCAL_PATCHY_PATH, handler),
  );
};

/** The local `patchy` endpoint on the app's own server. */
export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const registry = yield* McpSessionRegistry.McpSessionRegistry;
    const account = yield* PatchyAccount.PatchyAccount;
    const routes = yield* DoorRoutes;
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    return routeFor({
      resolve: registry.resolve,
      account,
      routeOf: routes.routeOf,
      authorityOf: (threadId) =>
        Effect.map(sessions.read(threadId), (config) =>
          config === undefined ? undefined : URL.parse(config.endpoint)?.host,
        ),
    });
  }),
);
