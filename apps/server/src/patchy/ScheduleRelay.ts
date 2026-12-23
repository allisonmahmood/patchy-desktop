// A host caller of the MCP gateway. Nothing here issues a provider credential, registers
// a thread route, or borrows an open MCP session. One listing and its call share a client.
import { AssistantCheckRead } from "@patchy-desktop/contracts/patchy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as McpClientError from "effect/ai/McpClientError";
import type * as McpSchema from "effect/ai/McpSchema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { McpClientOAuth } from "../mcp/McpClientOAuth.ts";
import type { McpGatewayUpstream } from "../mcp/McpGateway.ts";
import { openConnection } from "./ConnectionTools.ts";
import { relayRequest } from "./RelayHttp.ts";
import { readResult } from "./ScheduleReadResult.ts";
import { type CheckFailed, hold, READ_MAX_BYTES } from "./WatchmanSandbox.ts";

const LIST_MAX_BYTES = 4 * 1024 * 1024;
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const denied = (server: string) =>
  hold(`Can’t access ${server}. Check its sign-in and permissions.`);
const failed = (server: string) => hold(`Couldn’t read from ${server}.`);
const usableName = Schema.is(AssistantCheckRead.fields.tool);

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
      let tokenRotated = false;
      const shortSessions = new Set<string>();
      const acceptToken = (token: string) => {
        secrets.add(token);
        bearer ??= token;
        if (token !== bearer) tokenRotated = true;
        return !tokenRotated;
      };
      const checkPayload = (value: unknown, limit: number) =>
        Effect.try({ try: () => json(value), catch: () => failed(name) }).pipe(
          Effect.flatMap((encoded) => {
            if (new TextEncoder().encode(encoded).byteLength > limit)
              return Effect.fail(hold(`${name} returned too much data. Narrow the read.`));
            if (
              shortSessions.has(encoded) ||
              [...secrets].some((secret) => secret && encoded.includes(json(secret).slice(1, -1)))
            )
              return Effect.fail(failed(name));
            return Effect.void;
          }),
        );
      let refusal: CheckFailed | undefined;
      const relay = HttpClient.transform(http, (_, request) =>
        relayRequest(http, oauth, target, request, Effect.asVoid(authorize), acceptToken).pipe(
          Effect.catchTags({
            CheckFailed: (reason) => {
              refusal = reason;
              return Effect.undefined;
            },
          }),
          Effect.map((response) => {
            if (!response)
              return HttpClientResponse.fromWeb(request, new Response(null, { status: 403 }));
            const session = response.headers["mcp-session-id"];
            // Short ids such as "1" are also ordinary counts and parts of
            // object ids. Only reject a direct echo of these as the whole value.
            if (session && session.length < 8) shortSessions.add(json(session));
            else if (session) secrets.add(session);
            return response;
          }),
        ),
      );
      const connectionError = ({ reason }: McpClientError.McpClientError) =>
        refusal ??
        (reason._tag === "InputRequiredError" ||
        (reason._tag === "HttpError" && [401, 403].includes(reason.status))
          ? denied(name)
          : failed(name));
      const exchange = Effect.gen(function* () {
        bearer = undefined;
        tokenRotated = false;
        refusal = undefined;
        const { client, tools } = yield* openConnection(
          transport.url,
          undefined,
          LIST_MAX_BYTES,
        ).pipe(
          Effect.provideService(HttpClient.HttpClient, relay),
          Effect.mapError(connectionError),
        );
        const disabled = yield* authorize;
        yield* checkPayload(tools, LIST_MAX_BYTES);
        if (new Set(tools.map((tool) => tool.name)).size !== tools.length)
          return yield* failed(name);
        const available = tools.filter(
          (tool) =>
            tool.annotations?.readOnlyHint === true &&
            usableName(tool.name) &&
            !disabled.includes(tool.name),
        );
        const call: Call = Effect.fn("ScheduleRelay.call")(function* (tool, args) {
          if (!available.includes(tool)) return yield* denied(name);
          const result = yield* client
            .callTool({ tool, arguments: args }, { timeout: "10 seconds" })
            .pipe(Effect.mapError(connectionError));
          yield* authorize;
          const value = yield* readResult(name, tool, result);
          yield* checkPayload(value, READ_MAX_BYTES);
          return value;
        });
        return yield* use(available, call);
      });
      return yield* exchange.pipe(
        Effect.scoped,
        Effect.retry({ times: 1, while: () => tokenRotated }),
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
