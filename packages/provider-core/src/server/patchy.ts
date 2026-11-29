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
  /** The standing instructions, for the session's working folder when the harness passes it. */
  readonly instructions: (cwd: string | null) => string;
  /**
   * The CLI's variables for a session with Patchy on or off, over `base` (the server's own
   * environment when absent). Plain values, so Codex can take them as per-thread shell settings.
   */
  readonly variables: (on: boolean, base: NodeJS.ProcessEnv | undefined) => Record<string, string>;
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
 * The standing instructions for a session; empty while not connected or when the caller says
 * Patchy is off (`patchy: false`). A caller that doesn't say gets them.
 */
export function instructions(runtime: {
  readonly runtimePolicy?: { readonly cwd: string | null } | undefined;
  readonly cwd?: string | null | undefined;
  readonly patchy?: boolean | undefined;
}): string {
  if (registered === undefined || runtime.patchy === false) return "";
  return registered.instructions(runtime.runtimePolicy?.cwd ?? runtime.cwd ?? null).trim();
}

/** The CLI's variables a session sets for its switch, beside the thread id it already sets. */
export function sessionVariables(on: boolean, base?: NodeJS.ProcessEnv): Record<string, string> {
  return registered?.variables(on, base) ?? {};
}

/** The same, as Codex's per-thread shell settings: one app-server serves every thread. */
export function codexShellSettings(
  servers: ReadonlyArray<{ readonly name: string }>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(sessionVariables(on(servers))).map(([name, value]) => [
      `shell_environment_policy.set.${name}`,
      value,
    ]),
  );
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
