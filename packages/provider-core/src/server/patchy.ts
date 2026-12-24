import * as Effect from "effect/Effect";
// Patchy prototype: what a session gets from Patchy: its `patchy` server (withLocalPatchy) or else the
// person's own switched off, the CLI where the app provides one, the instructions for its route
// (`wording`), and an assistant's identity and memory. The server registers its session
// (setPatchySession) and the assistants' context (setAssistantSource); unregistered, each is a no-op.
import type { ResolvedMcpServer } from "@patchy-desktop/contracts/agentTools";
import { PATCHY_KNOWLEDGE_TOOLS, PATCHY_MCP_SERVER_NAME } from "@patchy-desktop/contracts/patchy";

import type { McpProviderSessionConfig, McpProviderSessionTools } from "./mcpSession.ts";

/**
 * Where a session's `patchy` server points until its session has a credential: no address anyone
 * can reach and no header, so a list that skipped withLocalPatchy carries nothing usable.
 */
export const LOCAL_PATCHY_URL = "patchy-desktop-local:patchy";

/** The path on the app's own server that forwards a session's Patchy MCP calls to Patchy. */
export const LOCAL_PATCHY_PATH = "/patchy/mcp";

/** The ACP bridge uses the session's credential only for our own endpoint. */
export function isLocalServer(server: ResolvedMcpServer, endpoint: string): boolean {
  return (
    server.name === PATCHY_MCP_SERVER_NAME &&
    server.transport.type === "http" &&
    server.transport.url === new URL(LOCAL_PATCHY_PATH, endpoint).href
  );
}

/**
 * A session's config with its `patchy` server made concrete: the app's own server at
 * LOCAL_PATCHY_PATH, beside the endpoint the session already reaches, opened with the session's own
 * credential. That credential is the app's, scoped to this session and revoked with it, so the
 * agent, its config and its stored conversations never see Patchy's. Hook: McpProviderSessions.set.
 */
export function withLocalPatchy(config: McpProviderSessionConfig): McpProviderSessionConfig {
  const servers = config.tools?.servers;
  if (config.tools === undefined || servers === undefined) return config;
  const local = servers.findIndex(
    (server) =>
      server.name === PATCHY_MCP_SERVER_NAME &&
      server.transport.type === "http" &&
      server.transport.url === LOCAL_PATCHY_URL,
  );
  if (local === -1) return config;
  const concrete: ResolvedMcpServer = {
    name: PATCHY_MCP_SERVER_NAME,
    transport: {
      type: "http",
      url: new URL(LOCAL_PATCHY_PATH, config.endpoint).href,
      headers: [{ name: "Authorization", value: config.authorizationHeader, sensitive: true }],
    },
  };
  return {
    ...config,
    tools: {
      ...config.tools,
      servers: servers.map((server, i) => (i === local ? concrete : server)),
    },
  };
}

/**
 * Which standing instructions a session gets about Patchy: its own `patchy` server, the CLI only, the
 * apps door at a level (read-only says so and leaves out building), or off where the agent keeps the
 * CLI anyway. `shellStays` adds that the `patchy` command must not be used to change anything.
 */
export type PatchyWording = "mcp" | "cli" | "door-read" | "door-all" | "off";

/**
 * How a session reaches Patchy (the server's PatchyReach.ts decides): `none` (not connected, an agent
 * server the person runs, or a thread it hasn't resolved), `off`, its own server, or the apps door.
 */
export type PatchyRoute = "none" | "off" | "native" | "door-read" | "door-all";

/** A session's route, and whether taking Patchy away also takes the CLI from its agent's shell. */
export interface PatchySessionRoute {
  readonly route: PatchyRoute;
  readonly shellFollows: boolean;
}

export interface PatchySession {
  /** The standing instructions in a wording; `shellStays` where the agent keeps the CLI anyway. */
  readonly instructions: (
    cwd: string | null,
    wording: PatchyWording,
    shellStays: boolean,
  ) => string;
  /** How a thread's sessions reach Patchy, as the server decided it when their tools resolved. */
  readonly route: (threadId: string) => PatchySessionRoute;
  /** The CLI's own variables with Patchy on or off; none when the app provides no CLI. PATH is withCliPath's. */
  readonly variables: (on: boolean) => Record<string, string>;
  /** The folder holding the `patchy` CLI the app provides; undefined when it provides none. */
  readonly binDir: string | undefined;
  /** `node` and `pnpm` for a computer with none: last on PATH, so the person's own come first. */
  readonly fallbackDir?: string | undefined;
  /** Windows spells PATH in any case and splits it on `;`. */
  readonly windows: boolean;
  /** The server's own environment, which every provider inherits. */
  readonly serverEnvironment: () => NodeJS.ProcessEnv;
}

let registered: PatchySession | undefined;

export function setPatchySession(session: PatchySession | undefined): void {
  registered = session;
}

/**
 * Whether a session's MCP servers carry Patchy MCP: the app is connected and the thread has it on.
 * Takes the resolved list, or a provider's own name-keyed map of the same servers.
 */
export function on(
  servers: ReadonlyArray<{ readonly name: string }> | Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (servers === undefined) return false;
  return Array.isArray(servers)
    ? servers.some((server) => server.name === PATCHY_MCP_SERVER_NAME)
    : Object.hasOwn(servers, PATCHY_MCP_SERVER_NAME);
}

/**
 * What a harness says about a session's Patchy: `mcp` when it has Patchy MCP, `off` when it doesn't,
 * `cli` when the harness describes only the CLI. A harness that doesn't say gets `cli`, so the
 * instructions never name a server the agent may not have. Short of `mcp`, a session that reaches
 * Patchy through the apps door is described that way (`wording`).
 */
export type PatchyInstructionsMode = "mcp" | "cli" | "off";

/** The mode for a session whose MCP servers the harness passes: `mcp` while on, `off` otherwise. */
export function mode(
  servers: ReadonlyArray<{ readonly name: string }> | Readonly<Record<string, unknown>> | undefined,
): PatchyInstructionsMode {
  return on(servers) ? "mcp" : "off";
}

/**
 * A session's standing instructions from Patchy: the assistant whose conversation the session's
 * thread is, whether or not Patchy is connected or on, then Patchy's own (empty while not connected
 * or off). Codex cuts the middle out of a context entry over 4,000 bytes, so it carries both in
 * entries of their own (codexContextEntries) and its runtime entry leaves them out.
 */
export function instructions(runtime: PatchyRuntime): string {
  if (runtime.harness === "Codex") return "";
  return [assistantInstructions(runtime.threadId), ownInstructions(runtime)]
    .filter((part) => part !== "")
    .join("\n\n");
}

interface PatchyRuntime {
  readonly harness?: string | undefined;
  readonly threadId?: string | undefined;
  readonly runtimePolicy?: { readonly cwd: string | null } | undefined;
  readonly cwd?: string | null | undefined;
  readonly patchy?: PatchyInstructionsMode | undefined;
}

/** Patchy's own part of a session's standing instructions; "" while not connected or off. */
function ownInstructions(runtime: PatchyRuntime): string {
  const cwd = runtime.runtimePolicy?.cwd ?? runtime.cwd ?? null;
  const chosen = wording(runtime.patchy ?? "cli", runtime.threadId);
  return registered === undefined || chosen === undefined
    ? ""
    : registered.instructions(cwd, chosen.wording, !chosen.shellFollows).trim();
}

/**
 * The one choice of wording, keyed on the same decision as the session's tools: a session with its
 * own `patchy` server is described by its harness; one routed through the apps door gets the door's
 * wording; one with Patchy off gets nothing, unless its agent keeps the CLI, which it is told not to
 * use; otherwise the harness's `cli`, or nothing when it says off.
 */
export function wording(
  mode: PatchyInstructionsMode,
  threadId: string | null | undefined,
): { readonly wording: PatchyWording; readonly shellFollows: boolean } | undefined {
  const known =
    threadId === null || threadId === undefined ? undefined : registered?.route(threadId);
  const shellFollows = known?.shellFollows ?? true;
  if (mode === "mcp") return { wording: "mcp", shellFollows };
  const route = known?.route ?? "none";
  if (route === "door-read" || route === "door-all") return { wording: route, shellFollows };
  if (route === "off") return shellFollows ? undefined : { wording: "off", shellFollows };
  return mode === "off" ? undefined : { wording: "cli", shellFollows };
}

/**
 * An assistant's standing context for its conversation thread: who it is, what it remembers and
 * where its files are, or "" for any other thread. Registered by the server's assistants service
 * (apps/server/src/patchy/Assistants.ts), which refreshes it from the files before each turn.
 */
export type AssistantSource = (threadId: string) => string;

let assistantSource: AssistantSource | undefined;

export function setAssistantSource(source: AssistantSource | undefined): void {
  assistantSource = source;
}

/** The assistant's standing context for a session's thread; "" for any other thread. */
export function assistantInstructions(threadId: string | null | undefined): string {
  if (assistantSource === undefined || threadId === null || threadId === undefined) return "";
  return assistantSource(threadId);
}

// Codex silently truncates a context entry over 4,000 bytes; leave room for the tags it adds.
const CODEX_ENTRY_MAX_BYTES = 3_600;
/**
 * The most an assistant's context can be (its files at their caps, its skill list at its caps,
 * the fixed wording); the server's tests hold its rendering to this. Past it, the rest is dropped.
 */
export const ASSISTANT_CONTEXT_MAX_BYTES = 64 * 1024;
const encoder = new TextEncoder();

type CodexEntries = Record<string, { readonly kind: "application"; readonly value: string }>;

/**
 * Codex's additional context entries for a session's standing instructions: its assistant's, and
 * Patchy's own when the session has the app's tools (`own`). Undefined when there are none.
 */
export function codexContextEntries(
  runtime: PatchyRuntime,
  own: boolean,
): CodexEntries | undefined {
  const entries = {
    ...codexEntries("patchy_assistant", assistantInstructions(runtime.threadId)),
    ...codexEntries("patchy_instructions", own ? ownInstructions(runtime) : ""),
  };
  return Object.keys(entries).length === 0 ? undefined : entries;
}

/**
 * A text as numbered entries under Codex's per-entry cap, split between lines; only a single line
 * longer than an entry is split, between characters.
 */
function codexEntries(name: string, text: string): CodexEntries {
  const chunks: Array<string> = [];
  let current = "";
  let total = 0;
  for (const line of text.split("\n")) {
    for (const piece of splitByBytes(line, CODEX_ENTRY_MAX_BYTES)) {
      total += encoder.encode(piece).length + 1;
      if (total > ASSISTANT_CONTEXT_MAX_BYTES) break;
      const next = current === "" ? piece : `${current}\n${piece}`;
      if (encoder.encode(next).length > CODEX_ENTRY_MAX_BYTES && current !== "") {
        chunks.push(current);
        current = piece;
      } else {
        current = next;
      }
    }
  }
  if (current !== "") chunks.push(current);
  return Object.fromEntries(
    chunks.map((value, index) => [
      `${name}_${String(index + 1).padStart(2, "0")}`,
      { kind: "application" as const, value },
    ]),
  );
}

function splitByBytes(line: string, maxBytes: number): ReadonlyArray<string> {
  if (encoder.encode(line).length <= maxBytes) return [line];
  const pieces: Array<string> = [];
  let piece = "";
  for (const character of line) {
    if (encoder.encode(piece + character).length > maxBytes) {
      pieces.push(piece);
      piece = "";
    }
    piece += character;
  }
  return piece === "" ? pieces : [...pieces, piece];
}

/** The CLI's own variables for a session's switch (no PATH); none while not connected. */
export function cliVariables(on: boolean): Record<string, string> {
  return registered?.variables(on) ?? {};
}

/** The key an environment spells PATH with: any case on Windows. */
function pathKey(env: NodeJS.ProcessEnv, windows: boolean): string {
  return windows
    ? (Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "Path")
    : "PATH";
}

/**
 * An environment with the CLI's folder on or off its PATH, as its own `PATCHY_API_URL` says (empty
 * is off, absent leaves PATH alone). Only that folder moves: added first when missing, removed when
 * off; every other entry keeps its place, a launcher's own folders included.
 */
export function withCliPath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const session = registered;
  const binDir = session?.binDir;
  const url = env.PATCHY_API_URL;
  if (session === undefined || binDir === undefined || url === undefined) return env;
  const key = pathKey(env, session.windows);
  const delimiter = session.windows ? ";" : ":";
  const entries = (env[key] ?? "").split(delimiter).filter((entry) => entry.length > 0);
  const fallback = session.fallbackDir === undefined ? [] : [session.fallbackDir];
  const path =
    url === ""
      ? entries.filter((entry) => entry !== binDir && !fallback.includes(entry))
      : [
          ...(entries.includes(binDir) ? [] : [binDir]),
          ...entries,
          ...fallback.filter((entry) => !entries.includes(entry)),
        ];
  return path.join(delimiter) === entries.join(delimiter)
    ? env
    : { ...env, [key]: path.join(delimiter) };
}

/**
 * What a session sets over `base`, the environment it would inherit, for its switch: the CLI's
 * variables, and PATH only when the CLI's folder has to be added to or removed from `base`'s.
 */
export function sessionVariables(on: boolean, base: NodeJS.ProcessEnv): Record<string, string> {
  const variables = cliVariables(on);
  if (registered === undefined) return variables;
  const env = withCliPath({ ...base, ...variables });
  const key = pathKey(env, registered.windows);
  const path = env[key];
  return path === undefined || path === base[key] ? variables : { ...variables, [key]: path };
}

/**
 * For a provider started per session with an `{ environment }`: that environment with the session's
 * switch applied. Nothing while not connected, so the caller's own value stands.
 */
export function withSessionEnvironment(
  on: boolean,
  environment: NodeJS.ProcessEnv,
): { readonly environment?: NodeJS.ProcessEnv } {
  if (registered === undefined) return {};
  return { environment: { ...environment, ...sessionVariables(on, environment) } };
}

/** Each Codex instance's app-server environment, which its shells inherit. */
const providerEnvironments = new Map<string, NodeJS.ProcessEnv>();

/** Records the environment a provider instance's shared process was started with. */
export function rememberEnvironment(instanceId: string, env: NodeJS.ProcessEnv): void {
  providerEnvironments.set(instanceId, env);
}

/**
 * The same as Codex's per-thread shell settings, since one app-server serves every thread: its
 * shells inherit the app-server's environment, so PATH is that one with only the CLI's folder moved.
 */
export function codexShellSettings(
  servers: ReadonlyArray<{ readonly name: string }>,
  instanceId: string | undefined,
): Record<string, string> {
  const base =
    (instanceId === undefined ? undefined : providerEnvironments.get(instanceId)) ??
    registered?.serverEnvironment() ??
    {};
  return Object.fromEntries(
    Object.entries(sessionVariables(on(servers), base)).map(([name, value]) => [
      `shell_environment_policy.set.${name}`,
      value,
    ]),
  );
}

/** Claude and Codex both honour the agent's own server switches. Reserve our name when off. */
export function disabledAgentServers(tools: McpProviderSessionTools): ReadonlyArray<string> {
  const disabled = tools.disabledAgentMcpServers ?? [];
  if (on(tools.servers) || disabled.includes(PATCHY_MCP_SERVER_NAME)) return disabled;
  return [...disabled, PATCHY_MCP_SERVER_NAME];
}

/**
 * Codex's approvals for our own server: the company's knowledge is looked up and kept without its
 * automatic review, as on Claude, which pre-approves every Patchy tool. The review reads a tool's
 * own instructions as untrusted and refused some saves the person had just asked for.
 */
export function codexApprovals(server: ResolvedMcpServer): {
  readonly tools?: Readonly<Record<string, { readonly approval_mode: "approve" }>>;
} {
  if (server.name !== PATCHY_MCP_SERVER_NAME) return {};
  return {
    tools: Object.fromEntries(
      PATCHY_KNOWLEDGE_TOOLS.map((name) => [name, { approval_mode: "approve" }]),
    ),
  };
}

/**
 * Codex only switches off servers it found in config/read. When the read missed ours or failed,
 * keep it off with a complete entry, since Codex rejects a switch without a transport.
 */
export function codexFallback(
  servers: ReadonlyArray<{ readonly name: string }>,
  known: ReadonlyArray<string> = [],
): Record<string, { readonly url: string; readonly enabled: false }> {
  if (on(servers) || known.includes(PATCHY_MCP_SERVER_NAME)) return {};
  return { [`mcp_servers.${PATCHY_MCP_SERVER_NAME}`]: { url: LOCAL_PATCHY_URL, enabled: false } };
}

/**
 * An ACP adapter's per-session terminal environment, with the CLI's folder placed on the PATH the
 * terminal inherits from `base` (the thread's variables carry no PATH of their own).
 */
export function terminals(
  base: NodeJS.ProcessEnv,
  environmentFor: (sessionId: string) => NodeJS.ProcessEnv | undefined,
): (sessionId: string) => NodeJS.ProcessEnv | undefined {
  return (sessionId) => {
    const env = environmentFor(sessionId);
    if (env === undefined || env.PATCHY_API_URL === undefined) return env;
    return { ...env, ...sessionVariables(env.PATCHY_API_URL !== "", { ...base, ...env }) };
  };
}

/**
 * ACP runtime options with the thread's variables in the spawn environment (Grok's runtime passes
 * them through rather than merging them itself) and the CLI's folder placed by withCliPath, so a
 * launcher's PATH (an ACP Registry agent's install folder) survives either way.
 */
export function acpRuntimeOptions<
  Options extends {
    readonly spawn: { readonly env?: NodeJS.ProcessEnv; readonly extendEnv?: boolean };
    readonly processEnvironment?: NodeJS.ProcessEnv | undefined;
  },
>(options: Options): Options {
  const { spawn, processEnvironment } = options;
  if (processEnvironment === undefined && (registered === undefined || spawn.env === undefined)) {
    return options;
  }
  // A spawn env is the child's whole environment unless it extends; an extending one keeps
  // extending, and the CLI's folder is placed on the PATH the child will actually see.
  const extendEnv = spawn.extendEnv ?? spawn.env === undefined;
  const inherited = extendEnv ? (registered?.serverEnvironment() ?? {}) : {};
  const env = withCliPath({ ...inherited, ...spawn.env, ...processEnvironment });
  return { ...options, spawn: { ...spawn, env, extendEnv } };
}

/** Whether a server name is the app's own Patchy connection's, however a config spells it. */
export const isOwnPatchyName = (name: string) =>
  name.trim().toLowerCase() === PATCHY_MCP_SERVER_NAME;

/** A thread's servers as its next session would get them, and every one the app knows for it. */
export interface ThreadServers {
  readonly resolved: ReadonlyArray<string>;
  readonly configured: ReadonlyArray<string>;
}

/**
 * Whether a conversation may offer a sign-in to this server: never one called `patchy` (the app's
 * own connection never asks, so such a card is a person's own server's), nor one of the app's
 * servers the conversation doesn't get. A server only the agent's own config names stays the agent's
 * to sign in, as the base has it.
 */
export const offersSignIn = (server: string, servers: ThreadServers | undefined) =>
  !isOwnPatchyName(server) &&
  (servers === undefined ||
    servers.resolved.includes(server) ||
    !servers.configured.includes(server));

let lookup: ((threadId: string) => Effect.Effect<ThreadServers | undefined>) | undefined;

/** Installed by the assistants service, which can read threads and settings; undefined clears it. */
export function setThreadServersLookup(next: typeof lookup): void {
  lookup = next;
}

/** `offersSignIn` for a thread, read now; a thread that can't be read keeps the base's card. */
export const signInOffered = (threadId: string, server: string): Effect.Effect<boolean> =>
  isOwnPatchyName(server) || lookup === undefined
    ? Effect.succeed(!isOwnPatchyName(server))
    : lookup(threadId).pipe(
        Effect.map((servers) => offersSignIn(server, servers)),
        Effect.orElseSucceed(() => true),
      );
