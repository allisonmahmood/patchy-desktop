import { McpServerName } from "@patchy-desktop/contracts";
import { isLocalLoopbackHost } from "@patchy-desktop/shared/hostClassification";
import * as BigDecimal from "effect/BigDecimal";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Predicate from "effect/Predicate";
import * as Option from "effect/Option";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { visit } from "jsonc-parser";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
import { projectLocationFlags, resolveCliAuthConfig } from "../cli/config.ts";
import { openConnection } from "./ConnectionTools.ts";
import { unknownResult } from "./PatchyApps.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { GRANT_PREFIX } from "./ConnectionBinding.ts";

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

// The MCP client serializes JS numbers. Reject a rounded id before even opening a connection.
function exactNumbers(input: string) {
  let exact = true;
  visit(input, {
    onLiteralValue(value: unknown, offset, length) {
      if (typeof value !== "number") return;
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

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const error = (message: string) => ({ code: 1, output: { error: message } });

export const useConnection = Effect.fn("ConnectionCli.useConnection")(
  function* (runtimeFile: string, grantFile: string, server: string, tool?: string, json = "{}") {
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
    let refusalBody: typeof Refusal.Type | undefined;
    let status = 0;
    // The MCP transport understands JSON-RPC errors. Preserve Desktop's own small HTTP errors too.
    const http = HttpClient.transform(yield* HttpClient.HttpClient, (execute, request) =>
      Effect.gen(function* () {
        // A timeout can send a cancellation. Its response says nothing about the call.
        if (request.method !== "POST" || sent) return yield* execute;
        refusalBody = undefined;
        if (calling) sent = true;
        const response = yield* execute;
        if (response.status < 300) return response;
        let size = 0;
        const body = yield* response.stream.pipe(
          Stream.takeWhile((bytes) => (size += bytes.byteLength) <= 16 * 1024),
          Stream.decodeText(),
          Stream.mkString,
          Effect.orElseSucceed(() => ""),
        );
        const text = size <= 16 * 1024 ? body : "";
        status = response.status;
        refusalBody = Option.getOrUndefined(refusal(text));
        return HttpClientResponse.fromWeb(
          request,
          new Response(text || null, {
            status: response.status,
            headers: response.headers,
          }),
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
      const output = yield* client.callTool({ tool: descriptor, arguments: args.value });
      const unknown =
        output.isError &&
        Predicate.isObject(output.structuredContent) &&
        output.structuredContent.error === "outcome_unknown";
      return { code: unknown ? 3 : output.isError ? 1 : 0, output };
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.catch(({ reason }) => {
        if (refusalBody && (!sent || (status >= 400 && status < 500)))
          return Effect.succeed({ code: 1, output: refusalBody });
        const rpcError =
          (reason._tag === "ProtocolError" || reason._tag === "HttpError") &&
          reason.code !== undefined;
        if (sent && !rpcError)
          return Effect.succeed({
            code: 3,
            output: {
              error: "outcome_unknown",
              message: unknownResult(server, tool ?? "", false),
              ...(refusalBody && { gateway: refusalBody }),
            },
          });
        return Effect.succeed(error(reason.message));
      }),
    );
  },
  Effect.scoped,
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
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
      )
    : error("Pass --grant <file> or set PATCHY_DESKTOP_GRANT.");
  yield* Console.log(encode(result.output));
  process.exitCode = result.code;
});

export const connectionToolsCommand = Command.make("tools", flags).pipe(
  Command.withDescription("List approved tools on a connection as JSON."),
  Command.withHandler((input) => run(input)),
);
export const connectionCallCommand = Command.make("call", {
  ...flags,
  tool: Argument.String("tool"),
  json: Argument.String("json").pipe(Argument.withDefault("{}")),
}).pipe(
  Command.withDescription(
    "Call an approved tool with a JSON object or - for stdin. Exit 3 means the outcome is unknown.",
  ),
  Command.withHandler((input) => run(input)),
);
