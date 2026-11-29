// Patchy prototype: the connection to a Patchy instance, read once from the JSON file named by
// PATCHY_DESKTOP_CONNECTION. Missing or invalid means "not connected" and every hook is a no-op.
//
// Hooks that use it: server startup and every later PATH rewrite (applyPatchyEnvironment, from
// os-jank's login-shell re-read and the desktop's shell snapshot), every session's MCP servers
// (PatchyAgentTools), what a session gets with Patchy on or off (patchySession, registered at
// startup through provider-core's setPatchySession) and named project folders (patchyProjectsFolder).
// @effect-diagnostics nodeBuiltinImport:off -- read once, synchronously, before any layer exists
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { PATCHY_MCP_SERVER_NAME } from "@patchy-desktop/contracts";
import type { PatchySession } from "@patchy-desktop/provider-core/server/patchy";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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

let cached: Option.Option<PatchyConnection> | undefined;

/** The connection, or undefined when the app is not connected to Patchy. Read once per process. */
export function readPatchyConnection(): PatchyConnection | undefined {
  if (cached === undefined) {
    const file = process.env.PATCHY_DESKTOP_CONNECTION?.trim();
    let text: string | undefined;
    if (file) {
      try {
        text = NodeFS.readFileSync(file, "utf8");
      } catch {
        text = undefined;
      }
    }
    cached = text === undefined ? Option.none() : decodeConnection(text);
  }
  return Option.getOrUndefined(cached);
}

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
 * Points every provider and terminal at Patchy (the CLI's variables with Patchy on). Idempotent: it
 * runs again after anything that replaces PATH, or the base app's own PATH refreshes would drop the
 * CLI. A session with Patchy switched off sets the off values over it (patchySession).
 */
export function applyPatchyEnvironment(env: NodeJS.ProcessEnv): void {
  const connection = readPatchyConnection();
  if (connection !== undefined) Object.assign(env, patchyCliVariables(connection, true, env));
}

/**
 * The CLI's variables over `base`. On: its instance and signed-in state, its bin dir first on PATH,
 * and an empty PATCHY_API_TOKEN (the CLI reads an empty variable as unset; an ambient token would
 * outrank its signed-in state). Off: its variables empty and its bin dir off PATH.
 */
export function patchyCliVariables(
  connection: PatchyConnection,
  on: boolean,
  base: NodeJS.ProcessEnv,
): Record<string, string> {
  const rest = (base.PATH ?? "")
    .split(NodePath.delimiter)
    .filter((entry) => entry.length > 0 && entry !== connection.cli.binDir);
  return on
    ? {
        PATCHY_API_URL: connection.instanceUrl,
        PATCHY_STATE_DIR: connection.cli.stateDir,
        PATCHY_API_TOKEN: "",
        PATH: [connection.cli.binDir, ...rest].join(NodePath.delimiter),
      }
    : { PATCHY_API_URL: "", PATCHY_STATE_DIR: "", PATH: rest.join(NodePath.delimiter) };
}

/** What sessions get from Patchy, for provider-core's setPatchySession; undefined while not connected. */
export function patchySession(): PatchySession | undefined {
  const connection = readPatchyConnection();
  return connection === undefined
    ? undefined
    : {
        instructions: patchyStandingInstructions,
        variables: (on, base) => patchyCliVariables(connection, on, base ?? process.env),
      };
}

/**
 * The standing instructions every session gets while connected; empty when not connected. `cwd` is
 * the session's working folder when the harness passes it, so the text says where the agent is.
 */
export function patchyStandingInstructions(cwd: string | null): string {
  const connection = readPatchyConnection();
  if (connection === undefined) return "";
  const person = connection.person.name;
  const company = connection.person.company;
  const projects = patchyProjectsFolder();
  const where =
    cwd !== null && isPatchyProjectFolder(cwd)
      ? `Your working folder is the repo of the patch "${NodePath.basename(cwd)}". Build that patch here, in this folder itself. If it is still empty, start it with \`patchy init\` (with --tier and --purpose, and no folder argument): init needs an empty folder and names the patch after it.`
      : `To build a new patch, give it its own folder in ${projects}: \`patchy init ${projects}/<name>\` (with --tier and --purpose), where <name> is short, lowercase and hyphenated; it becomes the patch's name. Then work inside that folder.`;
  return `<patchy>
You are running inside Patchy, a desktop app, for ${person} at ${company}. They may not be technical: say what you did and what they can do next in plain words, and keep commands, file paths, code and tables of data out of your replies unless they ask.

Patchy is where ${company}'s internal tools, called patches, live. In this conversation you can use them and build new ones.

Using tools: the \`${PATCHY_MCP_SERVER_NAME}\` MCP server acts as ${person}. Find a patch with find_patches, see its tools with open_patch, then read with read_patch or change with change_patch. Every change is logged as them. Tell Patchy's team what Patchy itself lacks or gets wrong with tell_patchy.

Building tools: the \`patchy\` command is installed and signed in. Follow the patchy skill, or \`patchy --help\` if it isn't loaded. ${where} While you build, run its dev loop and show it; publish when they say so. A published patch is listed under Tools in this app's sidebar, so point them there rather than to its name or address.

Show, don't describe: when you use a patch, open it beside the conversation with preview_open (its address from find_patches); while you build one, open the dev loop's url. Don't draw your own chart, table or page of a patch's data (no html_preview or html_render): the patch itself is the view. Once it is open, reply in two or three plain sentences: what matters or what you changed, and what they might do next. No headings, bullet lists or tables.
</patchy>`;
}
