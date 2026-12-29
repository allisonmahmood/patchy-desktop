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
import { openConnection, openForQuestions } from "./ConnectionTools.ts";
import { unknownResult } from "./PatchyApps.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { ANSWERS, GRANT_PREFIX, NOT_SENT } from "./ConnectionBinding.ts";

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
// What the person chose, for a question the server asked about this exact call.
const parseAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      requestState: Schema.optionalKey(Schema.String),
      inputResponses: Schema.Record(
        Schema.String,
        Schema.Struct({
          action: Schema.Literals(["accept", "decline", "cancel"]),
          content: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
        }),
      ),
    }),
  ),
);
// The server needs the person to confirm, and this caller didn't say it can ask them.
const NEEDS_CONFIRMATION = -32021;
// JSON-RPC and MCP errors for a request the server turned down before running it. They can come
// with an HTTP failure status. An internal error (-32603) can follow a change, so it isn't here.
const NOT_RUN = new Set([-32700, -32600, -32601, -32602, -32020, NEEDS_CONFIRMATION, -32022]);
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
    answerJson?: string,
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
    const answer = answerJson === undefined ? undefined : parseAnswer(answerJson);
    if (answer && (Option.isNone(answer) || !exactNumbers(answerJson ?? "")))
      return error("--answer must be JSON with the question's requestState and inputResponses.");
    let canAnswer = false;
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
      const address = `${url.origin}/mcp/up/${server}`;
      const headers = { authorization: `Bearer ${token.trim()}` };
      const asking = openForQuestions(address, headers);
      const { client, tools } = yield* answer
        ? asking.pipe(
            Effect.flatMap((client) =>
              Effect.map(client.listTools(), (tools) => ({ client, tools })),
            ),
          )
        : openConnection(address, headers);
      if (tool === undefined) return { code: 0, output: { tools } };
      const descriptor = tools.find((t) => t.name === tool);
      if (!descriptor) return error(`Connection access does not allow ${tool} on ${server}.`);
      canAnswer = descriptor._meta?.[ANSWERS] === true;
      // Settle this before the call, so there is only ever one. Older servers can't ask.
      const caller =
        canAnswer && !answer ? yield* asking.pipe(Effect.orElseSucceed(() => client)) : client;
      calling = true;
      const output = yield* caller.callTool(
        { tool: descriptor, arguments: args.value, ...answer?.value },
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
        // The gateway answers 401 itself, when a server turned the sign-in down before running it.
        const signIn = reason._tag === "HttpError" && reason.status === 401;
        if (gateway && (!sent || signIn)) return Effect.succeed({ code: 1, output: gateway });
        if (reason._tag === "InputRequiredError")
          return Effect.succeed({
            code: 5,
            output: {
              ...reason.result,
              error: "confirmation_required",
              message: `${server} asks the person to confirm ${tool}. Nothing has run.`,
            },
          });
        const code =
          reason._tag === "ProtocolError" || reason._tag === "HttpError" ? reason.code : undefined;
        if (code === NEEDS_CONFIRMATION && !canAnswer)
          return Effect.succeed({
            code: 1,
            output: {
              error: "confirmation_not_allowed",
              message: `Nothing ran. ${server} asks the person to confirm ${tool}, and this access can't pass on their answer. Propose access again with ${tool} under answers.`,
            },
          });
        const definite =
          code !== undefined && (reason._tag === "ProtocolError" || NOT_RUN.has(code));
        if (sent && !definite)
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
  answer?: Option.Option<string>;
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
        input.answer && Option.getOrUndefined(input.answer),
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
    answer: Flag.String("answer").pipe(
      Flag.withDescription(
        "The person's answer to a question from exit 5, as JSON with its requestState and inputResponses. Repeat the same call.",
      ),
      Flag.optional,
    ),
    tool: Argument.String("tool"),
    json: Argument.String("json").pipe(Argument.withDefault("{}")),
  }),
  run,
).pipe(
  Command.withDescription(
    "Call an approved tool with a JSON object or - for stdin. Exit 3 means outcome unknown. Exit 4 means the call succeeded but its result would lose precision. Exit 5 means nothing ran and the connection asks the person to confirm.",
  ),
);
