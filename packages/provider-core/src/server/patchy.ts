// Patchy prototype: what a session gets from Patchy, registered by the server at startup while it is
// connected (setPatchySession); a no-op otherwise. A session has Patchy on when its tools carry the
// `patchy` server (apps/server/src/patchy/PatchyAgentTools.ts adds it unless the thread turns it
// off), and its standing instructions and the `patchy` CLI follow that one switch.
import {
  type McpServerVariable,
  PATCHY_MCP_SERVER_NAME,
  type ResolvedMcpServer,
} from "@patchy-desktop/contracts";
import { type SelfInvocation, selfInvocationArgs } from "@patchy-desktop/shared/nodeRuntime";

export interface PatchySession {
  /** The standing instructions; without the MCP paragraph for a session that has no Patchy MCP. */
  readonly instructions: (cwd: string | null, mcp: boolean) => string;
  /** The CLI's own variables with Patchy on or off. PATH is withCliPath's. */
  readonly variables: (on: boolean) => Record<string, string>;
  /** The folder holding the `patchy` CLI. */
  readonly binDir: string;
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
 * What a session's instructions say about Patchy: `mcp` when it has Patchy MCP, `off` when Patchy is
 * switched off for it, `cli` when it has the CLI but not the server. A harness that doesn't say gets
 * `cli`, so the instructions never name a server the agent may not have.
 */
export type PatchyInstructionsMode = "mcp" | "cli" | "off";

/** The mode for a session whose MCP servers the harness passes: `mcp` while on, `off` otherwise. */
export function mode(
  servers: ReadonlyArray<{ readonly name: string }> | Readonly<Record<string, unknown>> | undefined,
): PatchyInstructionsMode {
  return on(servers) ? "mcp" : "off";
}

/** The standing instructions for a session; empty while not connected or while Patchy is off. */
export function instructions(runtime: {
  readonly runtimePolicy?: { readonly cwd: string | null } | undefined;
  readonly cwd?: string | null | undefined;
  readonly patchy?: PatchyInstructionsMode | undefined;
}): string {
  const patchy = runtime.patchy ?? "cli";
  if (registered === undefined || patchy === "off") return "";
  const cwd = runtime.runtimePolicy?.cwd ?? runtime.cwd ?? null;
  return registered.instructions(cwd, patchy === "mcp").trim();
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
  const url = env.PATCHY_API_URL;
  if (session === undefined || url === undefined) return env;
  const key = pathKey(env, session.windows);
  const delimiter = session.windows ? ";" : ":";
  const entries = (env[key] ?? "").split(delimiter).filter((entry) => entry.length > 0);
  const present = entries.includes(session.binDir);
  if (url === "" && !present) return env;
  if (url !== "" && present) return env;
  const path =
    url === "" ? entries.filter((entry) => entry !== session.binDir) : [session.binDir, ...entries];
  return { ...env, [key]: path.join(delimiter) };
}

/**
 * What a session sets over `base`, the environment it would inherit, for its switch: the CLI's
 * variables, and `base`'s PATH with only the CLI's folder added or removed.
 */
export function sessionVariables(on: boolean, base: NodeJS.ProcessEnv): Record<string, string> {
  const variables = cliVariables(on);
  if (registered === undefined) return variables;
  const env = withCliPath({ ...base, ...variables });
  const key = pathKey(env, registered.windows);
  return env[key] === undefined ? variables : { ...variables, [key]: env[key] };
}

/**
 * The same as Codex's per-thread shell settings, since one app-server serves every thread. Its
 * shells inherit the app-server's PATH, which already has the CLI first, so only off sets PATH.
 */
export function codexShellSettings(
  servers: ReadonlyArray<{ readonly name: string }>,
): Record<string, string> {
  const isOn = on(servers);
  const settings = isOn
    ? cliVariables(true)
    : sessionVariables(false, registered?.serverEnvironment() ?? {});
  return Object.fromEntries(
    Object.entries(settings).map(([name, value]) => [
      `shell_environment_policy.set.${name}`,
      value,
    ]),
  );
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

/**
 * A session's servers with Patchy MCP over the app's own `acp-mcp-bridge` (stdio in, Patchy's HTTP
 * endpoint out), for the lists an ACP agent may take without HTTP MCP support. The endpoint and the
 * Authorization header ride in the bridge's environment, never in its argv.
 */
export function overStdio(
  servers: ReadonlyArray<ResolvedMcpServer>,
  self: SelfInvocation,
): ReadonlyArray<ResolvedMcpServer> {
  return servers.map((server) => {
    const transport = server.transport;
    if (server.name !== PATCHY_MCP_SERVER_NAME || transport.type !== "http") return server;
    const authorization = transport.headers.find((h) => h.name.toLowerCase() === "authorization");
    const variable = (name: string, value: string): McpServerVariable => ({
      name,
      value,
      sensitive: name.endsWith("AUTHORIZATION"),
    });
    return {
      name: server.name,
      transport: {
        type: "stdio",
        command: self.command,
        args: [...selfInvocationArgs(self, ["acp-mcp-bridge"])],
        env: [
          variable("ELECTRON_RUN_AS_NODE", "1"),
          variable("PATCHY_DESKTOP_ACP_MCP_ENDPOINT", transport.url),
          variable("PATCHY_DESKTOP_ACP_MCP_AUTHORIZATION", authorization?.value ?? ""),
        ],
      },
    };
  });
}
