// Sessions may have tools turned off. Grants are always restricted, even with no tools left.
// All other results (including streamed tool output) stay opaque.
import { visit } from "jsonc-parser";
import type { ServerSettings } from "@patchy-desktop/contracts/settings";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Base64 from "effect/encoding/Base64";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { ANSWERS } from "./ConnectionBinding.ts";

const parse = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const stringify = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const json = (text: string) => Option.getOrUndefined(parse(text));
// Don't re-encode tool arguments. A number such as a 64-bit message ID could silently round.
// Check duplicate keys once, only when this request first encounters a restriction.
const fields = new Set(["jsonrpc", "id", "method", "params", "name", "arguments", "task", "_meta"]);
// Include the long s and Kelvin sign, which Go folds to ASCII field names.
const fold = (name: string) => name.toLowerCase().replaceAll("ſ", "s");
function uniqueKeys(text: string, call: boolean) {
  const keys: { seen: Set<string>; protocol: boolean }[] = [];
  let valid = true;
  visit(text, {
    onObjectBegin(_offset, _length, _line, _column, path) {
      const parent = path();
      const protocol = !parent.length || (call && parent.length === 1 && parent[0] === "params");
      keys.push({ seen: new Set(), protocol });
    },
    onObjectProperty(name) {
      const current = keys.at(-1);
      if (!current) return;
      const key = current.protocol ? fold(name) : name;
      if (current.seen.has(key) || (name !== key && fields.has(key))) valid = false;
      current.seen.add(key);
    },
    onObjectEnd() {
      keys.pop();
    },
    onError() {
      valid = false;
    },
  });
  return valid;
}

export function relayMessage(body: Uint8Array) {
  const text = new TextDecoder().decode(body);
  const message = json(text);
  if (!message) return;
  let unique: boolean | undefined;
  return {
    jsonrpc: message.jsonrpc,
    response: "result" in message || "error" in message,
    method: message.method,
    params: message.params,
    id: message.id,
    unique: () => (unique ??= uniqueKeys(text, message.method === "tools/call")),
  };
}
type Message = ReturnType<typeof relayMessage>;

export type ToolPolicy =
  | { kind: "block"; names: readonly string[] }
  | { kind: "allow"; tools: readonly { name: string; changes: boolean; answers?: boolean }[] };

const methods = new Set([
  "initialize",
  "server/discover",
  "notifications/initialized",
  "ping",
  "tools/list",
  "tools/call",
  "notifications/cancelled",
  "notifications/progress",
]);

// Inspect every matching spelling, including a second capabilities object with different case.
function hasField(value: unknown, key: string, ...rest: string[]): boolean {
  if (!Predicate.isObject(value)) return false;
  const [next, ...tail] = rest;
  return Object.keys(value).some(
    (name) => fold(name) === key && (next === undefined || hasField(value[name], next, ...tail)),
  );
}

// Google's servers may also read a field by its name with underscores.
const carriesAnswer = (params: unknown) =>
  Predicate.isObject(params) &&
  Object.keys(params).some((name) =>
    ["inputresponses", "requeststate"].includes(fold(name).replaceAll("_", "")),
  );

function taskOptIn(method: unknown, params: unknown) {
  const handshake = method === "initialize" || method === "server/discover";
  if (!handshake && method !== "tools/call") return;
  if (method === "tools/call" && Predicate.isObject(params) && "task" in params)
    return "params.task";
  const tasks = ["extensions", "io.modelcontextprotocol/tasks"] as const;
  if (
    (handshake && hasField(params, "capabilities", ...tasks)) ||
    hasField(params, "_meta", "io.modelcontextprotocol/clientcapabilities", ...tasks)
  )
    return "the tasks extension";
}

export function checkToolRequest(
  server: string,
  policy: ToolPolicy,
  message: Message,
  headers: Readonly<Record<string, string>>,
) {
  if (policy.kind === "block" && !policy.names.length) return;
  const invalid = () => HttpServerResponse.empty({ status: 400 });
  // A restricted route accepts one JSON-RPC message. Never forward an unchecked batch.
  if (
    !message ||
    !message.unique() ||
    (headers["mcp-method"] !== undefined && headers["mcp-method"] !== message.method)
  )
    return invalid();
  if (policy.kind === "allow") {
    const { method, id } = message;
    const task = taskOptIn(method, message.params);
    if (task || typeof method !== "string" || !methods.has(method)) {
      return HttpServerResponse.jsonUnsafe(
        {
          jsonrpc: "2.0",
          id: id ?? null,
          error: {
            code: -32601,
            message: task
              ? `Connection access does not allow ${method} with ${task}.`
              : `Connection access does not allow ${typeof method === "string" ? method : "messages without a method"}.`,
          },
        },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (
      message.jsonrpc !== "2.0" ||
      message.response ||
      (method.startsWith("notifications/")
        ? id !== undefined
        : typeof id !== "string" && typeof id !== "number") ||
      (method !== "tools/call" && headers["mcp-name"] !== undefined)
    )
      return invalid();
  }
  if (message.method !== "tools/call") return;
  const name = Predicate.isObject(message.params) && message.params.name;
  if (
    typeof name !== "string" ||
    (headers["mcp-name"] !== undefined &&
      headers["mcp-name"] !== name &&
      headers["mcp-name"] !== `=?base64?${Base64.encode(name)}?=`)
  )
    return invalid();
  const allowed = policy.kind === "allow" ? policy.tools.find((t) => t.name === name) : undefined;
  // The person's answer to a server's question. Only an app they trusted with it may send one.
  const refusedAnswer = !!allowed && !allowed.answers && carriesAnswer(message.params);
  if (refusedAnswer || (policy.kind === "allow" ? !allowed : policy.names.includes(name))) {
    return HttpServerResponse.jsonUnsafe(
      {
        jsonrpc: "2.0",
        id: message.id ?? null,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: refusedAnswer
                ? `Connection access does not let this app pass on answers for ${name} on ${server}.`
                : policy.kind === "allow"
                  ? `Connection access does not allow ${name} on ${server}.`
                  : `${name} is turned off for ${server} in Patchy. You can change it in Settings → Connections → Tools.`,
            },
          ],
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  }
}

const maxListBytes = 8 * 1024 * 1024;
function filterPage(text: string, id: unknown, show: (tool: unknown) => unknown[]) {
  const page = json(text);
  if (page && page.result === undefined && (page.method != null || page.error != null)) return text;
  if (
    !page ||
    page.id !== id ||
    !Predicate.isObject(page.result) ||
    !Array.isArray(page.result.tools)
  ) {
    return stringify({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: "Patchy couldn't read this connection's tools." },
    });
  }
  return stringify({
    ...page,
    result: { ...page.result, tools: page.result.tools.flatMap(show) },
  });
}

export function relayResponse<E>(
  stream: Stream.Stream<Uint8Array, E>,
  contentType: string | undefined,
  message: Message,
  policy: ToolPolicy,
) {
  if ((policy.kind === "block" && !policy.names.length) || message?.method !== "tools/list")
    return stream;
  const show = (tool: unknown) => {
    if (!Predicate.isObject(tool) || typeof tool.name !== "string") return [];
    if (policy.kind === "block") return policy.names.includes(tool.name) ? [] : [tool];
    const allowed = policy.tools.find((t) => t.name === tool.name);
    if (!allowed) return [];
    // Always set, so a connection can't claim the permission for itself.
    const _meta = {
      ...(Predicate.isObject(tool._meta) && tool._meta),
      [ANSWERS]: !!allowed.answers,
    };
    return [{ ...tool, _meta }];
  };
  const bounded = Stream.suspend(() => {
    let size = 0;
    return stream.pipe(
      Stream.mapEffect((chunk) => {
        size += chunk.byteLength;
        return size <= maxListBytes
          ? Effect.succeed(chunk)
          : Effect.fail("MCP tools list too large");
      }),
      Stream.decodeText(),
    );
  });
  const filter = (text: string) => filterPage(text, message.id, show);
  if (contentType?.split(";")[0]?.trim().toLowerCase() !== "text/event-stream") {
    return Stream.fromEffect(Stream.mkString(bounded).pipe(Effect.map(filter))).pipe(
      Stream.encodeText,
    );
  }
  // An event may span UTF-8 chunks and multiple data lines. Preserve progress, comments,
  // event ids and retry fields without waiting for the server to close the stream.
  return bounded.pipe(
    Stream.splitLines,
    Stream.split((line) => line === ""),
    Stream.map((lines) => {
      const data = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!data) return lines.join("\n") + "\n\n";
      const other = lines.filter((line) => !line.startsWith("data:"));
      return (
        [
          ...other,
          ...filter(data)
            .split("\n")
            .map((line) => "data: " + line),
        ].join("\n") + "\n\n"
      );
    }),
    Stream.encodeText,
  );
}

/** A tool edit applies to the next dispatch. It mustn't cancel unrelated calls in progress. */
export function otherSettingsChanged(before: ServerSettings, after: ServerSettings) {
  const { mcpToolBlocks: _old, ...left } = before;
  const { mcpToolBlocks: _new, ...right } = after;
  return !Equal.equals(left, right);
}
