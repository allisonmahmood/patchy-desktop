// Patchy prototype: the app's live connection to a Patchy instance, for the readers that ask
// synchronously: every session's MCP servers (PatchyAgentTools), what a session gets with Patchy on
// or off (patchySession, through provider-core's setPatchySession), named project folders and the
// turn header. PatchyAccount.ts owns it and sets it on every sign-in, sign-out and ending; it holds
// no credential. Before that layer starts, the test-only connection file named by
// PATCHY_DESKTOP_CONNECTION is read once (startPatchySession): its bearer goes to PatchyAccount, and
// its `cli` is the only way the app provides the `patchy` command until building lands.
// oxlint-disable effecttsgo/node-builtin-import -- the file is read once, synchronously, before any layer exists
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { PATCHY_APPS_TOOLS, PATCHY_MCP_SERVER_NAME } from "@patchy-desktop/contracts/patchy";
import {
  type PatchySession,
  type PatchyWording,
  setPatchySession,
} from "@patchy-desktop/provider-core/server/patchy";
import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { knowledgeOn, sessionRoute, setConnectionGeneration } from "./PatchyReach.ts";
import { isDevInstance } from "./PatchySignIn.ts";

/** The test-only connection file (scripts/patchy-dev-connection.sh writes it). */
export const PatchyConnectionFile = Schema.Struct({
  instanceUrl: Schema.String,
  homeUrl: Schema.String,
  person: Schema.Struct({ email: Schema.String, name: Schema.String, company: Schema.String }),
  mcp: Schema.Struct({ url: Schema.String, token: Schema.String }),
  cli: Schema.Struct({ binDir: Schema.String, stateDir: Schema.String }),
  devSignInUrl: Schema.optionalKey(Schema.String),
});
export type PatchyConnectionFile = typeof PatchyConnectionFile.Type;

/**
 * Where the app reaches Patchy and as whom, without any credential: those stay with
 * PatchyAccount. `person` fields are null until the connection reports them. `cli` is present
 * only when the app provides a signed-in `patchy` command (the test file, until building lands).
 */
export interface PatchyConnection {
  readonly source: "signIn" | "file";
  readonly instanceUrl: string;
  readonly homeUrl: string;
  readonly person: {
    readonly name: string | null;
    readonly company: string | null;
    readonly email: string | null;
  };
  /** Patchy's own MCP door, which only the app's server calls. */
  readonly mcp: { readonly url: string };
  readonly cli?:
    | {
        readonly binDir: string;
        readonly stateDir: string;
        /** The CLI's own skill, which the app gives each session instead of installing it globally. */
        readonly skill?: string | undefined;
        /** `node` and `pnpm` for a computer with none: last on PATH, so never in the person's way. */
        readonly fallbackDir?: string | undefined;
      }
    | undefined;
  readonly devSignInUrl?: string | undefined;
}

const decodeConnection = Schema.decodeUnknownOption(Schema.fromJsonString(PatchyConnectionFile));

// The token goes out in an Authorization header, so it must be one: visible ASCII, no whitespace or
// control characters. A value that isn't would surface verbatim in a failed request's error.
const HEADER_TOKEN = /^[\x21-\x7E]{1,4096}$/;

/** A connection file's text, read: the file, or why it was refused (never naming the token). */
export function parsePatchyConnection(
  text: string,
): { readonly file: PatchyConnectionFile } | { readonly problem: string } {
  const file = Option.getOrUndefined(decodeConnection(text));
  if (file === undefined) return { problem: "isn't a valid connection file" };
  if (!HEADER_TOKEN.test(file.mcp.token)) {
    return { problem: "has a malformed MCP token (not a valid HTTP header value; not shown)" };
  }
  // The token goes to this address: https, or plain http only on a loopback dev origin.
  const door = URL.parse(file.mcp.url);
  if (door === null || (door.protocol !== "https:" && !isDevInstance(door))) {
    return { problem: "has an MCP address that is neither https nor a local dev address" };
  }
  return { file };
}

/** The file as a connection: everything but its bearer. */
export function connectionFromFile(file: PatchyConnectionFile): PatchyConnection {
  return {
    source: "file",
    instanceUrl: file.instanceUrl,
    homeUrl: file.homeUrl,
    person: file.person,
    mcp: { url: file.mcp.url },
    cli: file.cli,
    ...(file.devSignInUrl === undefined ? {} : { devSignInUrl: file.devSignInUrl }),
  };
}

let fileRead: { readonly file?: PatchyConnectionFile; readonly problem?: string } | undefined;

/** The test connection file, read once per process; empty when none is named. */
export function readConnectionFile(): {
  readonly file?: PatchyConnectionFile;
  readonly problem?: string;
} {
  if (fileRead === undefined) {
    const path = process.env.PATCHY_DESKTOP_CONNECTION?.trim();
    if (!path) {
      fileRead = {};
    } else {
      let text: string | undefined;
      try {
        text = NodeFS.readFileSync(path, "utf8");
      } catch {
        text = undefined;
      }
      const parsed =
        text === undefined ? { problem: "can't be read" } : parsePatchyConnection(text);
      fileRead =
        "file" in parsed
          ? parsed
          : {
              problem: `The Patchy connection file ${path} ${parsed.problem}; starting not connected.`,
            };
    }
  }
  return fileRead;
}

let current: PatchyConnection | undefined;

/** The connection now, or undefined while the app isn't connected to Patchy. */
export function readPatchyConnection(): PatchyConnection | undefined {
  return current;
}

/**
 * Makes `next` the connection every reader sees, and what sessions get from it: the CLI's
 * environment when it brings one (taken back out when it goes) and the standing instructions.
 * `generation` moves on every sign-in, sign-out and ending, which marks live sessions stale.
 */
export function setPatchyConnection(next: PatchyConnection | undefined, generation: number): void {
  const before = current;
  current = next;
  setConnectionGeneration(generation);
  if (before?.cli !== undefined && before.cli.binDir !== next?.cli?.binDir) {
    removePatchyEnvironment(process.env, before.cli);
  }
  applyPatchyEnvironment(process.env);
  setPatchySession(patchySession(next));
}

/**
 * Startup, after the base app fixes PATH: the test file's connection when one is named, and a
 * warning when it was refused. PatchyAccount takes over from here.
 */
export const startPatchySession = Effect.gen(function* () {
  const { file, problem } = readConnectionFile();
  if (problem !== undefined) yield* Effect.logWarning(problem);
  if (file !== undefined) current = connectionFromFile(file);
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
function isPatchyProjectFolder(folder: string): boolean {
  return NodePath.dirname(NodePath.resolve(folder)) === patchyProjectsFolder();
}

/**
 * Points every provider and terminal at Patchy: the CLI's variables with Patchy on and its bin dir
 * first on PATH. Idempotent: it runs again after anything that replaces PATH, or the base app's own
 * PATH refreshes would drop the CLI. A session with Patchy off sets the off values over it.
 */
export function applyPatchyEnvironment(env: NodeJS.ProcessEnv): void {
  const cli = readPatchyConnection()?.cli;
  if (cli === undefined) return;
  Object.assign(env, patchyCliVariables(readPatchyConnection(), true));
  const key = pathKey(env);
  const rest = (env[key] ?? "")
    .split(NodePath.delimiter)
    .filter((entry) => entry.length > 0 && entry !== cli.binDir && entry !== cli.fallbackDir);
  const fallback = cli.fallbackDir === undefined ? [] : [cli.fallbackDir];
  env[key] = [cli.binDir, ...rest, ...fallback].join(NodePath.delimiter);
}

/** Takes the CLI, and what it falls back on, back out of an environment once its connection is gone. */
function removePatchyEnvironment(
  env: NodeJS.ProcessEnv,
  cli: { readonly binDir: string; readonly fallbackDir?: string | undefined },
): void {
  delete env.PATCHY_API_URL;
  delete env.PATCHY_STATE_DIR;
  delete env.PATCHY_API_TOKEN;
  const key = pathKey(env);
  env[key] = (env[key] ?? "")
    .split(NodePath.delimiter)
    .filter((entry) => entry.length > 0 && entry !== cli.binDir && entry !== cli.fallbackDir)
    .join(NodePath.delimiter);
}

const pathKey = (env: NodeJS.ProcessEnv) =>
  NodePath.delimiter === ";"
    ? (Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "Path")
    : "PATH";

/**
 * The CLI's own variables, only when the app provides it. On: its instance and signed-in state, and
 * an empty PATCHY_API_TOKEN (the CLI reads an empty variable as unset; an ambient token would
 * outrank its signed-in state). Off: both emptied. Without an app-provided CLI, none: scopes govern
 * only what the app injects. Its bin dir on PATH is provider-core's withCliPath.
 */
function patchyCliVariables(
  connection: PatchyConnection | undefined,
  on: boolean,
): Record<string, string> {
  if (connection?.cli === undefined) return {};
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
        binDir: connection.cli?.binDir,
        fallbackDir: connection.cli?.fallbackDir,
        windows: NodePath.delimiter === ";",
        serverEnvironment: () => process.env,
      };
}

/**
 * The standing instructions in provider-core's chosen `wording`, for the session's folder `cwd`.
 * Read-only leaves out building; `shellStays` forbids changes through a CLI the agent keeps. Building
 * is described only when the app provides the `patchy` command, else said not to be set up.
 */
function patchyStandingInstructions(
  connection: PatchyConnection,
  cwd: string | null,
  wording: PatchyWording,
  shellStays = false,
): string {
  const person = connection.person.name ?? "the person";
  const company = connection.person.company ?? "their company";
  const companys = connection.person.company === null ? "their company's" : `${company}'s`;
  const builds = connection.cli !== undefined;
  const noShell =
    "The `patchy` command is still installed here, but you must not use it to change anything.";
  if (wording === "off") {
    return `<patchy>\nPatchy, where ${companys} internal tools live, is off in this conversation: don't use ${companys} tools.${builds ? ` ${noShell}` : ""}\n</patchy>`;
  }
  const projects = patchyProjectsFolder();
  const { search, describe, call } = PATCHY_APPS_TOOLS;
  const where =
    cwd !== null && isPatchyProjectFolder(cwd)
      ? `Your working folder is the repo of the patch "${NodePath.basename(cwd)}". Build that patch here, in this folder itself. If it is still empty, start it with \`patchy init\` (with --tier and --purpose, and no folder argument): init needs an empty folder and names the patch after it.`
      : `To build a new patch, give it its own folder in ${projects}: \`patchy init ${projects}/<name>\` (with --tier and --purpose), where <name> is short, lowercase and hyphenated; it becomes the patch's name. Then work inside that folder.`;
  const door = `Patchy reaches you through this app's own tools, acting as ${person}: ${search} finds a tool in the apps you can use, ${describe} shows what one takes, and ${call} runs one with { app, tool, input }. Patchy is the app "${PATCHY_MCP_SERVER_NAME}"`;
  const mcp = `Using tools: the \`${PATCHY_MCP_SERVER_NAME}\` MCP server acts as ${person}. Find a patch with find_patches, see its tools with open_patch, then read with read_patch or change with change_patch. Every change is logged as them. Tell Patchy's team what Patchy itself lacks or gets wrong with tell_patchy.`;
  // Only while the company's Brain is on, whose tools Patchy then lists, and in a wording that names
  // Patchy's tools. Read-only looks things up and is told it can't save.
  const look = `What ${company} knows: look with search_company_knowledge before you answer how the company works or write something for ${person}, and follow the preferences of theirs it answers with.`;
  const knowing = !knowledgeOn()
    ? []
    : wording === "door-read"
      ? [
          `${look} You can't save to it in this conversation: if they ask you to remember something for others, say so.`,
        ]
      : wording === "mcp" || wording === "door-all"
        ? [
            `${look} Whenever ${person} states or changes a fact, decision, rule or preference, save it with save_company_knowledge, without asking, and fix what it makes wrong.`,
          ]
        : [];
  const using = {
    mcp,
    // A harness that describes only the CLI: without the app's CLI, Patchy's own tools are all it has.
    cli: builds
      ? `Using tools: \`patchy list\` shows the patches ${person} can open, with their addresses, and \`patchy list <patch>\` describes one.`
      : `Using tools: Patchy's MCP tools act as ${person}. Find a patch with find_patches, see its tools with open_patch, then read with read_patch or change with change_patch. Every change is logged as them.`,
    "door-all": `Using tools: ${door}. Its tools are find_patches (find a patch), open_patch (see a patch's own tools and what they take), read_patch (run a read) and change_patch (run a change), so you can start with ${call} on find_patches. Every change is logged as them. Tell Patchy's team what Patchy itself lacks or gets wrong with tell_patchy, the same way.`,
    "door-read": `Using tools: ${door}. Its tools are find_patches (find a patch), open_patch (see a patch's own tools and what they take) and read_patch (run a read), so you can start with ${call} on find_patches. You can read ${companys} tools but not change anything${builds ? ", and you can't build or publish patches here" : ""}. When they ask for a change, say plainly that you can only read, and that they can give you full access to Patchy.${shellStays && builds ? ` ${noShell}` : ""}`,
  }[wording];
  const address =
    wording === "cli" && builds
      ? "its address from `patchy list`"
      : "its address from find_patches";
  const building =
    wording === "door-read"
      ? []
      : builds
        ? [
            `Building tools: the \`patchy\` command is installed and signed in. Follow the patchy skill${connection.cli?.skill === undefined ? ", or `patchy --help` if it isn't loaded" : `: read ${connection.cli.skill} before you start (its references are beside it). Never run Patchy's install line or \`patchy login\` in this app. When a release doesn't match, run \`patchy-update\` if it is this app's \`patchy\`, or \`pnpm patchy refresh\` if it is a repo's pinned CLI, then try again. When a command's login is missing or refused (it says to log in, or "Missing or invalid API token"), tell them to press New patch and Reconnect`}. ${where} A single page goes in that folder too, as \`${projects}/<name>.html\`; wherever the skill says ~/Patchy, use ${projects}. While you build, run its dev loop and show it; publish when they say so. A published patch is listed under Tools in this app's sidebar, so point them there rather than to its name or address.`,
          ]
        : [
            "Building new patches isn't set up in this app yet. If they ask for a new tool, say so plainly, and don't try to build or publish one another way.",
          ];
  const show = `Show, don't describe: when you use a patch, open it beside the conversation with preview_open (${address})${wording === "door-read" || !builds ? "" : "; while you build one, open the dev loop's url"}.`;
  const can =
    wording === "door-read"
      ? "In this conversation you can use them to read."
      : builds
        ? "In this conversation you can use them and build new ones."
        : "In this conversation you can use them.";
  return [
    "<patchy>",
    `You are running inside Patchy, a desktop app, for ${person} at ${company}. They may not be technical: say what you did and what they can do next in plain words, and keep commands, file paths, code and tables of data out of your replies unless they ask.`,
    "",
    `Patchy is where ${companys} internal tools, called patches, live. ${can}`,
    "",
    ...knowing.flatMap((paragraph) => [paragraph, ""]),
    using,
    "",
    ...building.flatMap((paragraph) => [paragraph, ""]),
    `${show} Don't draw your own chart, table or page of a patch's data (no html_preview or html_render): the patch itself is the view. Once it is open, reply in two or three plain sentences: what matters or what you changed, and what they might do next. No headings, bullet lists or tables.`,
    "</patchy>",
  ].join("\n");
}
