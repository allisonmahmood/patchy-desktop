import { McpServerName } from "@patchy-desktop/contracts";
import { isLocalLoopbackHost } from "@patchy-desktop/shared/hostClassification";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
import { projectLocationFlags, resolveCliAuthConfig } from "../cli/config.ts";
import { mcpToolClient } from "../mcp/AcpMcpStdioBridge.ts";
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
const page = Schema.decodeUnknownOption(
  Schema.Struct({
    tools: Schema.Array(Schema.Unknown),
    nextCursor: Schema.optionalKey(Schema.String),
  }),
);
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
    const session = yield* mcpToolClient({
      endpoint: `${url.origin}/mcp/up/${server}`,
      authorization: `Bearer ${token.trim()}`,
      clientName: "patchy-desktop",
      // oxlint-disable-next-line effecttsgo/global-fetch -- The shared one-shot MCP client uses Fetch. Keep the grant on loopback.
      fetchImplementation: (endpoint, init) => fetch(endpoint, { ...init, redirect: "error" }),
    });
    if (tool !== undefined) {
      const output = yield* session.call(tool, args.value);
      const failed = Predicate.isObject(output) && output.isError === true;
      const unknown =
        failed &&
        Predicate.isObject(output.structuredContent) &&
        output.structuredContent.error === "outcome_unknown";
      return { code: unknown ? 3 : failed ? 1 : 0, output };
    }
    const tools: unknown[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = page(yield* session.list(cursor));
      if (Option.isNone(result)) return error("Invalid tool listing.");
      tools.push(...result.value.tools);
      cursor = result.value.nextCursor;
      if (cursor && seen.has(cursor)) return error("Repeated tools cursor.");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return { code: 0, output: { tools } };
  },
  Effect.scoped,
  Effect.provideService(References.MinimumLogLevel, "None"),
  Effect.catch((cause) =>
    Effect.succeed(
      error(cause._tag === "AcpMcpBridgeError" ? cause.message : "Could not read the request."),
    ),
  ),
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
