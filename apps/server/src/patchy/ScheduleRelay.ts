// A host caller of the MCP gateway. Nothing here issues a provider credential, registers
// a thread route, or borrows an open MCP session. One listing and its call share a client.
import { AssistantCheckRead } from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { McpClientError, McpSchema } from "effect/ai";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import type { McpClientOAuth } from "../mcp/McpClientOAuth.ts";
import type { McpGatewayUpstream } from "../mcp/McpGateway.ts";
import { openConnection } from "./ConnectionTools.ts";
import { relayRequest } from "./RelayHttp.ts";
import { type CheckFailed, hold } from "./WatchmanSandbox.ts";

const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const parse = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const denied = (server: string) =>
  hold(`Can’t access ${server}. Check its sign-in and permissions.`);
const failed = (server: string) => hold(`Couldn’t read from ${server}.`);
const incomplete = (server: string) =>
  hold(`${server} returned an incomplete result. Narrow the read.`);

// An empty page with a continuation or withheld items is not evidence that nothing matched.
const record = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const usableName = Schema.is(AssistantCheckRead.fields.tool);
const problemIn = (server: string, value: unknown) => {
  if (!record(value)) return;
  if (value.error || value.ok === false || value.success === false) return failed(server);
  if (
    value.nextPageToken ||
    value.nextCursor ||
    value.hasMore ||
    value.truncated ||
    value.isTruncated ||
    value.partial ||
    value.incomplete ||
    value.omittedContent
  )
    return incomplete(server);
};

const readResult = Effect.fn("ScheduleRelay.result")(function* (
  server: string,
  tool: McpSchema.Tool,
  result: McpSchema.CallToolResult,
) {
  if (result.isError) return yield* failed(server);
  const problem = problemIn(server, result._meta) ?? problemIn(server, result.structuredContent);
  if (problem) return yield* problem;
  let value = result.structuredContent;
  for (const part of result.content) {
    if (part.type !== "text") return yield* incomplete(server);
    const parsed = parse(part.text);
    if (Option.isNone(parsed) && /^[{[]/.test(part.text.trim())) return yield* incomplete(server);
    const text = Option.getOrElse(parsed, () => part.text);
    const error = problemIn(server, text);
    if (error) return yield* error;
    if (value === undefined) {
      if (result.content.length !== 1 || !part.text.trim()) return yield* incomplete(server);
      value = text;
    }
  }
  // Some servers encode the advertised object in a text block. A prose error
  // or a missing required field must never look like an empty search.
  const schema = tool.outputSchema;
  if (
    value === undefined ||
    (schema?.type === "array" && !Array.isArray(value)) ||
    (schema?.type === "object" &&
      (!record(value) ||
        (Array.isArray(schema.required) &&
          schema.required.some((key) => !Object.hasOwn(value, key)))))
  )
    return yield* incomplete(server);
  return value;
});

type Call = (
  tool: McpSchema.Tool,
  args: Readonly<Record<string, Schema.Json>>,
) => Effect.Effect<unknown, CheckFailed>;

export function makeScheduleRelay(
  oauth: McpClientOAuth["Service"],
  untilRevoked: (name: string) => Effect.Effect<Effect.Effect<void>>,
) {
  const withTools = Effect.fn("ScheduleRelay.withTools")(
    function* <A>(
      target: McpGatewayUpstream,
      authorize: Effect.Effect<readonly string[], CheckFailed>,
      use: (tools: readonly McpSchema.Tool[], read: Call) => Effect.Effect<A, CheckFailed>,
    ) {
      const { name, transport } = target;
      const ended = yield* untilRevoked(name);
      const http = yield* HttpClient.HttpClient;
      const secrets = new Set(transport.headers.filter((h) => h.sensitive).map((h) => h.value));
      if (transport.oauth?.clientSecret) secrets.add(transport.oauth.clientSecret.value);
      // A refresh can change scopes. Never replay a tools/call against a stale listing.
      let bearer: string | undefined;
      let changed = false;
      const acceptToken = (token: string) => {
        secrets.add(token);
        bearer ??= token;
        if (token !== bearer) changed = true;
        return !changed;
      };
      const rejectEcho = (value: unknown) =>
        Effect.try({ try: () => json(value), catch: () => failed(name) }).pipe(
          Effect.flatMap((encoded) =>
            [...secrets].some((secret) => secret && encoded.includes(json(secret).slice(1, -1)))
              ? Effect.fail(failed(name))
              : Effect.void,
          ),
        );
      const relay = HttpClient.transform(http, (_, request) =>
        relayRequest(http, oauth, target, request, Effect.asVoid(authorize), acceptToken).pipe(
          Effect.catchTags({ CheckFailed: () => Effect.undefined }),
          Effect.map((response) => {
            if (!response)
              return HttpClientResponse.fromWeb(request, new Response(null, { status: 403 }));
            const session = response.headers["mcp-session-id"];
            if (session) secrets.add(session);
            return response;
          }),
        ),
      );
      const problem = ({ reason }: McpClientError.McpClientError) =>
        reason._tag === "InputRequiredError" ||
        (reason._tag === "HttpError" && [401, 403].includes(reason.status))
          ? denied(name)
          : failed(name);
      const exchange = Effect.gen(function* () {
        bearer = undefined;
        changed = false;
        const { client, tools } = yield* openConnection(transport.url).pipe(
          Effect.provideService(HttpClient.HttpClient, relay),
          Effect.mapError(problem),
        );
        const disabled = yield* authorize;
        yield* rejectEcho(tools);
        if (new Set(tools.map((tool) => tool.name)).size !== tools.length)
          return yield* failed(name);
        const available = tools.filter(
          (tool) =>
            tool.annotations?.readOnlyHint === true &&
            usableName(tool.name) &&
            !disabled.includes(tool.name),
        );
        return yield* use(available, (tool, args) =>
          Effect.gen(function* () {
            if (!available.includes(tool)) return yield* denied(name);
            const result = yield* client
              .callTool({ tool, arguments: args }, { timeout: "10 seconds" })
              .pipe(Effect.mapError(problem));
            yield* authorize;
            const value = yield* readResult(name, tool, result);
            yield* rejectEcho(value);
            return value;
          }),
        );
      });
      return yield* exchange.pipe(
        Effect.scoped,
        Effect.retry({ times: 1, while: () => changed }),
        Effect.raceFirst(ended.pipe(Effect.andThen(Effect.fail(denied(name))))),
        Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.fail(failed(name)) }),
      );
    },
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  );
  return { grantId: oauth.grantId, withTools };
}
