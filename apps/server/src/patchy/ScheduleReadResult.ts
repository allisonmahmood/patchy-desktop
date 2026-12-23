// An unattended check needs one coherent answer. Never discard an accompanying
// warning or allow a broken response to stand in for an empty search.
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as McpSchema from "effect/ai/McpSchema";
import { hold } from "./WatchmanSandbox.ts";

const record = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const strings = Schema.is(Schema.Array(Schema.String));
const parse = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const failed = (server: string) => hold(`Couldn’t read from ${server}.`);
const incomplete = (server: string) =>
  hold(`${server} returned an incomplete result. Narrow the read.`);

// Some servers omit isError. Limit the fallback to error envelopes: 'error'
// and 'success' are legitimate fields on records such as a build report.
const errorEnvelope = Schema.decodeUnknownOption(
  Schema.Struct({
    error: Schema.optionalKey(Schema.Unknown),
    errors: Schema.optionalKey(Schema.NonEmptyArray(Schema.Unknown)),
    code: Schema.optionalKey(Schema.Unknown),
    status: Schema.optionalKey(Schema.Unknown),
    statusCode: Schema.optionalKey(Schema.Number),
    message: Schema.optionalKey(Schema.String),
    error_description: Schema.optionalKey(Schema.String),
    error_code: Schema.optionalKey(Schema.Unknown),
    details: Schema.optionalKey(Schema.Unknown),
    data: Schema.optionalKey(Schema.Null),
    ok: Schema.optionalKey(Schema.Literal(false)),
    success: Schema.optionalKey(Schema.Literal(false)),
  }),
  { onExcessProperty: "error" },
);
function reportedFailure(value: unknown) {
  if (typeof value === "string")
    return /^\s*(?:(?:error|401|403)\s*:?\s*)?(?:(?:permission|access)[ _]denied|unauthenticated|unauthorized|forbidden|insufficient permissions?)\b/i.test(
      value,
    );
  const envelope = errorEnvelope(value);
  if (Option.isNone(envelope)) return false;
  const e = envelope.value;
  return !!(
    e.error ||
    e.errors ||
    e.ok === false ||
    e.success === false ||
    [e.code, e.status, e.statusCode].some(
      (code) => typeof code === "number" && code >= 400 && code < 600,
    )
  );
}

const more = (value: unknown) =>
  (typeof value === "string" && value !== "") || typeof value === "number";
const omitted = (value: unknown) =>
  record(value) || Array.isArray(value) ? Object.keys(value).length > 0 : Boolean(value);
function hasMore(value: unknown) {
  if (!record(value)) return false;
  return (
    [
      value.nextPageToken,
      value.next_page_token,
      value.nextCursor,
      value.next_cursor,
      value.nextToken,
      value.next_token,
    ].some(more) ||
    value.hasMore === true ||
    value.has_more === true ||
    (record(value.pageInfo) && value.pageInfo.hasNextPage === true) ||
    value.truncated === true ||
    value.isTruncated === true ||
    value.is_truncated === true ||
    omitted(value.omittedContent) ||
    omitted(value.omitted_content)
  );
}
function incompletePage(value: unknown) {
  if (!record(value)) return false;
  // GraphQL can return a successful subset alongside errors from other fields.
  if (Object.hasOwn(value, "data") && Array.isArray(value.errors) && value.errors.length)
    return true;
  return hasMore(value) || hasMore(value.data) || hasMore(value.response_metadata);
}

// Check the advertised root and top-level fields. Leave complex constraints
// and app-specific invariants to the server and the approved script.
function matchesType(value: unknown, type: unknown) {
  switch (type) {
    case "array":
      return Array.isArray(value);
    case "object":
      return record(value);
    case "integer":
      return Number.isInteger(value);
    case "number":
      return Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "null":
      return value === null;
    default:
      return true;
  }
}
function matchesOutput(value: unknown, schema: McpSchema.Tool["outputSchema"]) {
  if (!schema) return true;
  if (!matchesType(value, schema.type)) return false;
  if (!record(value)) return true;
  if (strings(schema.required) && schema.required.some((key) => !Object.hasOwn(value, key)))
    return false;
  const fields = schema.properties;
  if (!record(fields) || !Object.keys(fields).length) return true;
  const keys = Object.keys(value);
  // A protobuf empty list can be {}. A reply containing only unexpected
  // fields (e.g. a permission error) isn't an empty list.
  if (
    keys.length &&
    schema.additionalProperties !== true &&
    !keys.some((key) => Object.hasOwn(fields, key))
  )
    return false;
  return keys.every((key) => {
    const field = fields[key];
    return !record(field) || !Object.hasOwn(field, "type") || matchesType(value[key], field.type);
  });
}

// FastMCP wraps scalars and lists in {result} and also emits a block per
// item. Keep the structured shape for the script and account for every block.
function payload(value: unknown) {
  return record(value) && Object.hasOwn(value, "result") && Object.keys(value).length === 1
    ? value.result
    : value;
}
function mirrors(value: unknown, parts: McpSchema.CallToolResult["content"]) {
  const matches = (part: (typeof parts)[number], expected: unknown) => {
    if (part.type !== "text") return false;
    if (part.text === expected) return true;
    const parsed = parse(part.text);
    return Option.isSome(parsed) && Equal.equals(expected, parsed.value);
  };
  const inner = payload(value);
  const [first] = parts;
  if (
    first &&
    parts.length === 1 &&
    (matches(first, value) || (inner !== value && matches(first, inner)))
  )
    return true;
  return (
    Array.isArray(inner) &&
    parts.length === inner.length &&
    parts.every((part, i) => matches(part, inner[i]))
  );
}

export const readResult = Effect.fn("ScheduleRelay.readResult")(function* (
  server: string,
  tool: McpSchema.Tool,
  result: McpSchema.CallToolResult,
) {
  const meta = result._meta;
  if (result.isError || meta?.error || meta?.ok === false || meta?.success === false)
    return yield* failed(server);
  if (meta?.partial === true || meta?.incomplete === true || incompletePage(meta))
    return yield* incomplete(server);
  let value = result.structuredContent;
  const [part] = result.content;
  if (part && value !== undefined) {
    const consistent = yield* Effect.try({
      try: () => mirrors(value, result.content),
      catch: () => incomplete(server),
    });
    if (!consistent) return yield* hold(`${server} returned conflicting or unsupported content.`);
  } else if (part) {
    if (result.content.length !== 1 || part.type !== "text" || !part.text.trim())
      return yield* incomplete(server);
    if (tool.outputSchema?.type === "string") {
      value = part.text;
    } else {
      // Admit Markdown and [INFO] logs, but don't treat cut-off JSON as prose.
      const parsed = parse(part.text);
      if (
        Option.isNone(parsed) &&
        (/^\s*(?:\{\s*"|\[\s*[{"[])/.test(part.text) ||
          (!part.text.includes("]") && /^\s*\[\s*(?:-?\d|true|false|null)/.test(part.text)))
      )
        return yield* incomplete(server);
      value = Option.getOrElse(parsed, () => part.text);
    }
  }
  const data = payload(value);
  if (reportedFailure(data)) return yield* failed(server);
  if (value === undefined || incompletePage(data) || !matchesOutput(value, tool.outputSchema))
    return yield* incomplete(server);
  return value;
});
