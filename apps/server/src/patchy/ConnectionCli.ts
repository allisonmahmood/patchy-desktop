import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { McpServerName } from "@patchy-desktop/contracts/agentTools";
import { isLocalLoopbackHost } from "@patchy-desktop/shared/hostClassification";
import * as BigDecimal from "effect/BigDecimal";
import * as Sse from "effect/encoding/Sse";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Predicate from "effect/Predicate";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { visit } from "jsonc-parser";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import { projectLocationFlags, resolveCliAuthConfig } from "../cli/config.ts";
import { openConnection } from "./ConnectionTools.ts";
import { unknownResult } from "./PatchyApps.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { GRANT_PREFIX, NOT_SENT } from "./ConnectionBinding.ts";

const DEFAULT_TIMEOUT_SECONDS = 180;
const flags = {
  ...projectLocationFlags,
  connection: Argument.String("connection"),
  grant: Flag.String("grant").pipe(
    Flag.withDescription("Token file, or set PATCHY_DESKTOP_GRANT."),
    Flag.optional,
  ),
};
const isServer = Schema.is(McpServerName);
const parseArgs = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);
const Refusal = Schema.Struct({ error: Schema.String, message: Schema.String });
const refusal = Schema.decodeUnknownOption(Schema.fromJsonString(Refusal));

// Compare the wire value with the number the MCP client would serialize, in arguments or results.
function exactNumbers(input: string, resultOnly = false) {
  let exact = true;
  visit(input, {
    onLiteralValue(value: unknown, offset, length, _line, _column, path) {
      if (typeof value !== "number" || (resultOnly && path()[0] !== "result")) return;
      const before = BigDecimal.fromString(input.slice(offset, offset + length));
      const after = BigDecimal.fromString(String(value));
      if (Option.isNone(before) || Option.isNone(after)) {
        exact = false;
        return;
      }
      const a = BigDecimal.normalize(before.value);
      const b = BigDecimal.normalize(after.value);
      if (a.scale !== b.scale || a.value !== b.value) exact = false;
    },
  });
  return exact;
}

// Inspect the original numbers as the MCP client consumes its bounded JSON or SSE response.
// Only a completed result can trigger the precision warning, never a progress notification.
function checkResult(response: HttpClientResponse.HttpClientResponse, imprecise: () => void) {
  const check = (text: string) => {
    if (!exactNumbers(text, true)) imprecise();
  };
  const decoder = new TextDecoder();
  const events =
    response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() === "text/event-stream"
      ? Sse.makeParser(
          (event) => {
            if (event._tag === "Event") check(event.data);
          },
          { maxEventSize: 16 * 1024 * 1024 },
        )
      : undefined;
  let json = "";
  const stream = response.stream.pipe(
    Stream.tap((bytes) =>
      Effect.sync(() => {
        const chunk = decoder.decode(bytes, { stream: true });
        if (events) events.feed(chunk);
        else json += chunk;
      }),
    ),
    Stream.onEnd(
      Effect.sync(() => {
        if (!events) check(json + decoder.decode());
      }),
    ),
  );
  return HttpClientResponse.fromWeb(
    response.request,
    new Response(Stream.toReadableStream(stream), {
      status: response.status,
      headers: response.headers,
    }),
  );
}

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const error = (message: string) => ({ code: 1, output: { error: message } });

export const useConnection = Effect.fn("ConnectionCli.useConnection")(
  function* (
    runtimeFile: string,
    grantFile: string,
    server: string,
    tool?: string,
    json = "{}",
    timeoutSeconds = DEFAULT_TIMEOUT_SECONDS,
  ) {
    if (!isServer(server)) return error("Invalid connection name.");
    const running = yield* readLiveServerRuntimeState(runtimeFile);
    if (Option.isNone(running)) return error("No running Patchy server in this home.");
    const url = new URL(running.value.origin);
    if (!isLocalLoopbackHost(url.hostname)) return error("A local Patchy server is required.");
    const fs = yield* FileSystem.FileSystem;
    const token = yield* fs.readFileString(grantFile).pipe(Effect.orElseSucceed(() => ""));
    if (!token.startsWith(GRANT_PREFIX)) return error("Could not read the connection grant.");
    const input =
      json === "-"
        ? yield* (yield* Stdio.Stdio).stdin.pipe(Stream.decodeText(), Stream.mkString)
        : json;
    const args = parseArgs(input);
    if (Option.isNone(args)) return error("Arguments must be a JSON object.");
    if (!exactNumbers(input)) return error("A number would lose precision. Pass it as a string.");
    let calling = false;
    let sent = false;
    let imprecise = false;
    let refused: typeof Refusal.Type | undefined;
    let gateway: typeof Refusal.Type | undefined;
    const http = HttpClient.transform(yield* HttpClient.HttpClient, (execute, request) =>
      Effect.gen(function* () {
        // Only the first POST after discovery is the call. A deadline can send a cancellation too.
        if (request.method !== "POST" || sent) return yield* execute;
        sent = calling;
        refused = undefined;
        gateway = undefined;
        const response = yield* execute.pipe(
          Effect.tapError(({ reason }) =>
            Effect.sync(() => {
              if (
                reason._tag === "TransportError" &&
                Predicate.hasProperty(reason.cause, "code") &&
                reason.cause.code === "ECONNREFUSED"
              )
                refused = { error: "desktop_not_running", message: "Desktop is not running." };
            }),
          ),
        );
        if (response.status < 300)
          return sent && response.status !== 204 && response.status !== 205
            ? checkResult(response, () => {
                imprecise = true;
              })
            : response;
        if (response.headers[NOT_SENT] === "1")
          refused = {
            error: "connection_request_refused",
            message: `Desktop refused the request before sending it (HTTP ${response.status}).`,
          };
        let size = 0;
        const body = yield* response.stream.pipe(
          Stream.takeWhile((bytes) => (size += bytes.byteLength) <= 16 * 1024),
          Stream.decodeText(),
          Stream.mkString,
          Effect.orElseSucceed(() => ""),
        );
        const text = size <= 16 * 1024 ? body : "";
        gateway = Option.getOrUndefined(refusal(text));
        // Preserve protocol errors for discovery negotiation, including method-not-found.
        return HttpClientResponse.fromWeb(
          request,
          new Response(text || null, { status: response.status, headers: response.headers }),
        );
      }),
    );
    return yield* Effect.gen(function* () {
      const { client, tools } = yield* openConnection(`${url.origin}/mcp/up/${server}`, {
        authorization: `Bearer ${token.trim()}`,
      });
      if (tool === undefined) return { code: 0, output: { tools } };
      const descriptor = tools.find((t) => t.name === tool);
      if (!descriptor) return error(`Connection access does not allow ${tool} on ${server}.`);
      calling = true;
      const output = yield* client.callTool(
        { tool: descriptor, arguments: args.value },
        { timeout: timeoutSeconds * 1000 },
      );
      // An unknown outcome outranks everything else the result says, unprintable numbers included.
      const unknown =
        output.isError &&
        Predicate.isObject(output.structuredContent) &&
        output.structuredContent.error === "outcome_unknown";
      if (imprecise)
        return unknown
          ? {
              code: 3,
              output: { error: "outcome_unknown", message: unknownResult(server, tool, false) },
            }
          : {
              code: output.isError ? 1 : 4,
              output: {
                error: "result_precision_loss",
                message: output.isError
                  ? "The tool reported an error. Its details could not be printed exactly."
                  : "The call completed. A result number would lose precision. Do not retry the call.",
              },
            };
      return { code: unknown ? 3 : output.isError ? 1 : 0, output };
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.catch(({ reason }) => {
        if (refused) return Effect.succeed({ code: 1, output: gateway ?? refused });
        if (!sent && gateway) return Effect.succeed({ code: 1, output: gateway });
        const rpcError = reason._tag === "ProtocolError" && reason.code !== undefined;
        if (sent && !rpcError)
          return Effect.succeed({
            code: 3,
            output: {
              error: "outcome_unknown",
              message: unknownResult(server, tool ?? "", false),
              ...(gateway && { gateway }),
            },
          });
        return Effect.succeed(error(reason.message));
      }),
    );
  },
  Effect.scoped,
  // A private Node agent bypasses global fetch and its environment proxy. Never follow redirects.
  Effect.provide(NodeHttpClient.layerNodeHttp),
  Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  Effect.provideService(References.MinimumLogLevel, "None"),
  Effect.orElseSucceed(() => error("Could not read the request.")),
);

const run = Effect.fn("ConnectionCli.run")(function* (input: {
  baseDir: Option.Option<string>;
  connection: string;
  grant: Option.Option<string>;
  tool?: string;
  json?: string;
  timeoutSeconds?: number;
}) {
  const config = yield* resolveCliAuthConfig(input, yield* GlobalFlag.LogLevel, {
    quietLogs: true,
    prepareDirectories: false,
  });
  const grant =
    Option.getOrElse(input.grant, () => "") ||
    (yield* Config.String("PATCHY_DESKTOP_GRANT").pipe(Config.withDefault("")));
  const result = grant
    ? yield* useConnection(
        config.serverRuntimeStatePath,
        grant,
        input.connection,
        input.tool,
        input.json,
        input.timeoutSeconds,
      )
    : error("Pass --grant <file> or set PATCHY_DESKTOP_GRANT.");
  yield* Console.log(encode(result.output));
  process.exitCode = result.code;
});

export const connectionToolsCommand = Command.withHandler(Command.make("tools", flags), run).pipe(
  Command.withDescription("List approved tools on a connection as JSON."),
);
export const connectionCallCommand = Command.withHandler(
  Command.make("call", {
    ...flags,
    timeoutSeconds: Flag.Int("timeout-seconds").pipe(
      Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300 }))),
      Flag.withDefault(DEFAULT_TIMEOUT_SECONDS),
      Flag.withDescription("Seconds to wait for the tool call (default 180, maximum 300)."),
    ),
    tool: Argument.String("tool"),
    json: Argument.String("json").pipe(Argument.withDefault("{}")),
  }),
  run,
).pipe(
  Command.withDescription(
    "Call an approved tool with a JSON object or - for stdin. Exit 3 means outcome unknown. Exit 4 means the call succeeded but its result would lose precision.",
  ),
);
