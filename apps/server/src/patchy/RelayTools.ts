// The relay only interprets discovery and tool calls on connections with switches off.
// All other results (including streamed tool output) stay opaque.
import { visit } from "jsonc-parser";
import type { ServerSettings } from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Base64 from "effect/encoding/Base64";
import { HttpServerResponse } from "effect/http";

const parse = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const stringify = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const json = (text: string) => Option.getOrUndefined(parse(text));
// Don't re-encode tool arguments. A number such as a 64-bit message ID could silently round.
// Check duplicate keys once, only when this request first encounters a restriction.
function uniqueKeys(text: string) {
  const keys: Set<string>[] = [];
  let valid = true;
  visit(text, {
    onObjectBegin() {
      keys.push(new Set());
    },
    onObjectProperty(name) {
      const current = keys.at(-1);
      if (current?.has(name)) valid = false;
      current?.add(name);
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
    method: message.method,
    params: message.params,
    id: message.id,
    unique: () => (unique ??= uniqueKeys(text)),
  };
}
type Message = ReturnType<typeof relayMessage>;

export function checkToolRequest(
  server: string,
  disabled: readonly string[],
  message: Message,
  headers: Readonly<Record<string, string>>,
) {
  if (!disabled.length) return;
  const invalid = () => HttpServerResponse.empty({ status: 400 });
  // A restricted route accepts one JSON-RPC message. Never forward an unchecked batch.
  if (
    !message ||
    !message.unique() ||
    (headers["mcp-method"] !== undefined && headers["mcp-method"] !== message.method)
  )
    return invalid();
  if (message.method !== "tools/call") return;
  const name = Predicate.isObject(message.params) && message.params.name;
  if (
    typeof name !== "string" ||
    (headers["mcp-name"] !== undefined &&
      headers["mcp-name"] !== name &&
      headers["mcp-name"] !== `=?base64?${Base64.encode(name)}?=`)
  )
    return invalid();
  if (disabled.includes(name)) {
    return HttpServerResponse.jsonUnsafe(
      {
        jsonrpc: "2.0",
        id: message.id ?? null,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: `${name} is turned off for ${server} in Patchy. You can change it in Settings → Connections → Tools.`,
            },
          ],
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  }
}

const maxListBytes = 8 * 1024 * 1024;
function filterPage(text: string, id: unknown, disabled: ReadonlySet<string>) {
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
  const tools = page.result.tools.filter(
    (tool: unknown) =>
      Predicate.isObject(tool) && typeof tool.name === "string" && !disabled.has(tool.name),
  );
  return stringify({ ...page, result: { ...page.result, tools } });
}

export function relayResponse<E>(
  stream: Stream.Stream<Uint8Array, E>,
  contentType: string | undefined,
  message: Message,
  off: readonly string[],
) {
  if (!off.length || message?.method !== "tools/list") return stream;
  const disabled = new Set(off);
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
  const filter = (text: string) => filterPage(text, message.id, disabled);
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
