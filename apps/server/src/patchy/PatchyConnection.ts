// Patchy prototype: the connection to a Patchy instance, read once from the JSON file named by
// PATCHY_DESKTOP_CONNECTION. Missing or invalid means "not connected" and every hook is a no-op.
//
// Hooks that use it: server startup (startPatchySession) and every later PATH rewrite
// (applyPatchyEnvironment, from os-jank's login-shell re-read and the desktop's shell snapshot),
// every session's MCP servers (PatchyAgentTools), what a session gets with Patchy on or off
// (patchySession, through provider-core's setPatchySession) and named project folders.
// @effect-diagnostics nodeBuiltinImport:off -- read once, synchronously, before any layer exists
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { PATCHY_APPS_TOOLS, PATCHY_MCP_SERVER_NAME } from "@patchy-desktop/contracts";
import {
  type PatchySession,
  type PatchyWording,
  setPatchySession,
} from "@patchy-desktop/provider-core/server/patchy";
import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { sessionRoute } from "./PatchyReach.ts";

export const PatchyConnectionFile = Schema.Struct({
  instanceUrl: Schema.String,
  homeUrl: Schema.String,
  person: Schema.Struct({ email: Schema.String, name: Schema.String, company: Schema.String }),
  mcp: Schema.Struct({ url: Schema.String, token: Schema.String }),
  cli: Schema.Struct({ binDir: Schema.String, stateDir: Schema.String }),
  devSignInUrl: Schema.optionalKey(Schema.String),
});
export type PatchyConnection = typeof PatchyConnectionFile.Type;

const decodeConnection = Schema.decodeUnknownOption(Schema.fromJsonString(PatchyConnectionFile));

// The token goes out in an Authorization header, so it must be one: visible ASCII, no whitespace or
// control characters. A value that isn't would surface verbatim in a failed request's error.
const HEADER_TOKEN = /^[\x21-\x7E]{1,4096}$/;

/** A connection file's text, read: the connection, or why it was refused (never naming the token). */
export function parsePatchyConnection(
  text: string,
): { readonly connection: PatchyConnection } | { readonly problem: string } {
  const connection = Option.getOrUndefined(decodeConnection(text));
  if (connection === undefined) return { problem: "isn't a valid connection file" };
  if (!HEADER_TOKEN.test(connection.mcp.token)) {
    return { problem: "has a malformed MCP token (not a valid HTTP header value; not shown)" };
  }
  return { connection };
}

let cached: { readonly connection?: PatchyConnection; readonly problem?: string } | undefined;

function readOnce(): NonNullable<typeof cached> {
  if (cached === undefined) {
    const file = process.env.PATCHY_DESKTOP_CONNECTION?.trim();
    if (!file) {
      cached = {};
    } else {
      let text: string | undefined;
      try {
        text = NodeFS.readFileSync(file, "utf8");
      } catch {
        text = undefined;
      }
      const parsed =
        text === undefined ? { problem: "can't be read" } : parsePatchyConnection(text);
      cached =
        "connection" in parsed
          ? parsed
          : {
              problem: `The Patchy connection file ${file} ${parsed.problem}; starting not connected.`,
            };
    }
  }
  return cached;
}

/** The connection, or undefined when the app is not connected to Patchy. Read once per process. */
export function readPatchyConnection(): PatchyConnection | undefined {
  return readOnce().connection;
}

/**
 * Startup, after the base app fixes PATH: the CLI in the server's environment, what sessions get,
 * and a warning when a connection file was named but refused.
 */
export const startPatchySession = Effect.gen(function* () {
  const { problem } = readOnce();
  if (problem !== undefined) yield* Effect.logWarning(problem);
  applyPatchyEnvironment(yield* HostProcess.Environment);
  setPatchySession(patchySession());
});

/**
 * Where patches' repos live, one folder each: PATCHY_DESKTOP_PROJECTS, or ~/Patchy. While connected,
 * New patch makes its project here and existing folders here are listed as projects.
 */
export function patchyProjectsFolder(): string {
  const configured = process.env.PATCHY_DESKTOP_PROJECTS?.trim();
  return NodePath.resolve(configured ? configured : NodePath.join(NodeOS.homedir(), "Patchy"));
}

/** A patch's project: a folder directly inside the projects folder. */
export function isPatchyProjectFolder(folder: string): boolean {
  return NodePath.dirname(NodePath.resolve(folder)) === patchyProjectsFolder();
}

/**
 * Points every provider and terminal at Patchy: the CLI's variables with Patchy on and its bin dir
 * first on PATH. Idempotent: it runs again after anything that replaces PATH, or the base app's own
 * PATH refreshes would drop the CLI. A session with Patchy off sets the off values over it.
 */
export function applyPatchyEnvironment(env: NodeJS.ProcessEnv): void {
  const connection = readPatchyConnection();
  if (connection === undefined) return;
  Object.assign(env, patchyCliVariables(connection, true));
  const key =
    NodePath.delimiter === ";"
      ? (Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "Path")
      : "PATH";
  const rest = (env[key] ?? "")
    .split(NodePath.delimiter)
    .filter((entry) => entry.length > 0 && entry !== connection.cli.binDir);
  env[key] = [connection.cli.binDir, ...rest].join(NodePath.delimiter);
}

/**
 * The CLI's own variables. On: its instance and signed-in state, and an empty PATCHY_API_TOKEN (the
 * CLI reads an empty variable as unset; an ambient token would outrank its signed-in state). Off:
 * both emptied. Its bin dir on PATH is provider-core's withCliPath.
 */
export function patchyCliVariables(
  connection: PatchyConnection,
  on: boolean,
): Record<string, string> {
  return on
    ? {
        PATCHY_API_URL: connection.instanceUrl,
        PATCHY_STATE_DIR: connection.cli.stateDir,
        PATCHY_API_TOKEN: "",
      }
    : { PATCHY_API_URL: "", PATCHY_STATE_DIR: "" };
}

/** What sessions get from Patchy, for provider-core's setPatchySession; undefined while not connected. */
export function patchySession(
  connection: PatchyConnection | undefined = readPatchyConnection(),
): PatchySession | undefined {
  return connection === undefined
    ? undefined
    : {
        instructions: (cwd, wording, shellStays) =>
          patchyStandingInstructions(connection, cwd, wording, shellStays),
        route: sessionRoute,
        variables: (on) => patchyCliVariables(connection, on),
        binDir: connection.cli.binDir,
        windows: NodePath.delimiter === ";",
        serverEnvironment: () => process.env,
      };
}

/**
 * The standing instructions while connected, in the wording provider-core's `wording` picks. `cwd` is
 * the session's working folder. Read-only says so plainly and leaves out building; `shellStays` (an
 * agent that keeps the CLI whatever the reach) adds that the `patchy` command must not change anything.
 */
export function patchyStandingInstructions(
  connection: PatchyConnection,
  cwd: string | null,
  wording: PatchyWording,
  shellStays = false,
): string {
  const person = connection.person.name;
  const company = connection.person.company;
  const noShell =
    "The `patchy` command is still installed here, but you must not use it to change anything.";
  if (wording === "off") {
    return `<patchy>\nPatchy, where ${company}'s internal tools live, is off in this conversation: don't use ${company}'s tools. ${noShell}\n</patchy>`;
  }
  const projects = patchyProjectsFolder();
  const { search, describe, call } = PATCHY_APPS_TOOLS;
  const where =
    cwd !== null && isPatchyProjectFolder(cwd)
      ? `Your working folder is the repo of the patch "${NodePath.basename(cwd)}". Build that patch here, in this folder itself. If it is still empty, start it with \`patchy init\` (with --tier and --purpose, and no folder argument): init needs an empty folder and names the patch after it.`
      : `To build a new patch, give it its own folder in ${projects}: \`patchy init ${projects}/<name>\` (with --tier and --purpose), where <name> is short, lowercase and hyphenated; it becomes the patch's name. Then work inside that folder.`;
  const door = `Patchy reaches you through this app's own tools, acting as ${person}: ${search} finds a tool in the apps you can use, ${describe} shows what one takes, and ${call} runs one with { app, tool, input }. Patchy is the app "${PATCHY_MCP_SERVER_NAME}"`;
  const using = {
    mcp: `Using tools: the \`${PATCHY_MCP_SERVER_NAME}\` MCP server acts as ${person}. Find a patch with find_patches, see its tools with open_patch, then read with read_patch or change with change_patch. Every change is logged as them. Tell Patchy's team what Patchy itself lacks or gets wrong with tell_patchy.`,
    cli: `Using tools: \`patchy list\` shows the patches ${person} can open, with their addresses, and \`patchy list <patch>\` describes one.`,
    "door-all": `Using tools: ${door}. Its tools are find_patches (find a patch), open_patch (see a patch's own tools and what they take), read_patch (run a read) and change_patch (run a change), so you can start with ${call} on find_patches. Every change is logged as them. Tell Patchy's team what Patchy itself lacks or gets wrong with tell_patchy, the same way.`,
    "door-read": `Using tools: ${door}. Its tools are find_patches (find a patch), open_patch (see a patch's own tools and what they take) and read_patch (run a read), so you can start with ${call} on find_patches. You can read ${company}'s tools but not change anything, and you can't build or publish patches here. When they ask for a change, say plainly that you can only read, and that they can give you full access to Patchy.${shellStays ? ` ${noShell}` : ""}`,
  }[wording];
  const address =
    wording === "cli" ? "its address from `patchy list`" : "its address from find_patches";
  const building =
    wording === "door-read"
      ? []
      : [
          `Building tools: the \`patchy\` command is installed and signed in. Follow the patchy skill, or \`patchy --help\` if it isn't loaded. ${where} While you build, run its dev loop and show it; publish when they say so. A published patch is listed under Tools in this app's sidebar, so point them there rather than to its name or address.`,
        ];
  const show = `Show, don't describe: when you use a patch, open it beside the conversation with preview_open (${address})${wording === "door-read" ? "" : "; while you build one, open the dev loop's url"}.`;
  return [
    "<patchy>",
    `You are running inside Patchy, a desktop app, for ${person} at ${company}. They may not be technical: say what you did and what they can do next in plain words, and keep commands, file paths, code and tables of data out of your replies unless they ask.`,
    "",
    `Patchy is where ${company}'s internal tools, called patches, live. ${wording === "door-read" ? "In this conversation you can use them to read." : "In this conversation you can use them and build new ones."}`,
    "",
    using,
    "",
    ...building.flatMap((paragraph) => [paragraph, ""]),
    `${show} Don't draw your own chart, table or page of a patch's data (no html_preview or html_render): the patch itself is the view. Once it is open, reply in two or three plain sentences: what matters or what you changed, and what they might do next. No headings, bullet lists or tables.`,
    "</patchy>",
  ].join("\n");
}
