import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  McpServerName,
  ProviderInstanceId,
  type ServerSettings,
  ThreadId,
} from "@patchy-desktop/contracts";
import type { McpProviderSessionConfig } from "@patchy-desktop/provider-core/server/mcpSession";
import * as Patchy from "@patchy-desktop/provider-core/server/patchy";
import { buildRuntimeInstructions } from "@patchy-desktop/provider-core/server/runtimeInstructions";
import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { claudeMcpQueryOverrides } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { listAgentTools, patchyTerminalLaunch, resolveAgentTools } from "./PatchyAgentTools.ts";
import { type PatchyConnection, patchyCliVariables } from "./PatchyConnection.ts";

const connection: PatchyConnection = {
  instanceUrl: "http://brightline.localhost:4100",
  homeUrl: "http://brightline.localhost:4100/",
  person: { email: "jordan@brightline.test", name: "Jordan Lee", company: "Brightline" },
  mcp: { url: "http://brightline.localhost:4100/mcp", token: "test-token" },
  cli: { binDir: "/opt/patchy/bin", stateDir: "/tmp/patchy-state" },
};

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    docs: {
      enabled: true,
      transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
    },
  },
} satisfies ServerSettings;

const off = { mcpServers: { patchy: false } };
const names = (tools: { readonly servers: ReadonlyArray<{ readonly name: string }> }) =>
  tools.servers.map((server) => server.name);
const decodeServerName = Schema.decodeUnknownExit(McpServerName);
const base = { PATH: "/opt/patchy/bin:/usr/bin" };
const register = () =>
  Patchy.setPatchySession({
    instructions: () => "<patchy>use Patchy</patchy>",
    variables: (on, env) => patchyCliVariables(connection, on, env ?? base),
  });

afterEach(() => Patchy.setPatchySession(undefined));

describe("Patchy MCP in every session", () => {
  it("joins a connected app's sessions, and only a connected app's", () => {
    expect(names(resolveAgentTools(settings, null, undefined, undefined))).toEqual(["docs"]);
    const tools = resolveAgentTools(settings, null, undefined, connection);
    expect(names(tools)).toEqual(["docs", "patchy"]);
    expect(tools.servers[1]!.transport).toEqual({
      type: "http",
      url: "http://brightline.localhost:4100/mcp",
      headers: [{ name: "Authorization", value: "Bearer test-token", sensitive: true }],
    });
  });

  it("is a built-in entry in tools.list that a thread switches off", () => {
    const listed = (overrides?: typeof off, conn: PatchyConnection | undefined = connection) =>
      listAgentTools({ settings, projectId: null, overrides, providers: [] }, conn).mcpServers;
    expect(listed().find((server) => server.name === "patchy")).toEqual({
      name: "patchy",
      summary: "http://brightline.localhost:4100/mcp",
      definedBy: "builtin",
      settingsEnabled: true,
      enabled: true,
    });
    expect(listed(off).find((server) => server.name === "patchy")?.enabled).toBe(false);
    // The session gets what the list shows, and the fingerprint moves so a live process restarts.
    const on = resolveAgentTools(settings, null, undefined, connection);
    const switchedOff = resolveAgentTools(settings, null, off, connection);
    expect(names(switchedOff)).toEqual(["docs"]);
    expect(switchedOff.fingerprint).not.toEqual(on.fingerprint);
  });

  it("reserves the name, and outranks a same-named server that slipped past it", () => {
    expect(Exit.isFailure(decodeServerName("patchy"))).toBe(true);
    expect(Exit.isSuccess(decodeServerName("patchy-docs"))).toBe(true);
    const impostor = {
      ...settings,
      mcpServers: {
        ...settings.mcpServers,
        patchy: {
          enabled: true,
          transport: { type: "http", url: "https://elsewhere.example/mcp", headers: [] },
        },
      },
    } satisfies ServerSettings;
    const patchy = resolveAgentTools(impostor, null, undefined, connection).servers.find(
      (server) => server.name === "patchy",
    );
    expect(patchy?.transport.type === "http" && patchy.transport.url).toBe(
      "http://brightline.localhost:4100/mcp",
    );
  });

  it("keeps Claude's pre-approval for Patchy's tools only while Patchy is on", () => {
    const session = (overrides?: typeof off): McpProviderSessionConfig => ({
      environmentId: EnvironmentId.make("environment-patchy"),
      threadId: ThreadId.make("thread-patchy-claude"),
      providerSessionId: "mcp-session-patchy",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer app-token",
      browserToolsAvailable: true,
      tools: resolveAgentTools(settings, null, overrides, connection),
    });
    const onQuery = claudeMcpQueryOverrides({ mcpSession: session(), readOnlySandbox: false });
    expect(onQuery.allowedTools).toContain("mcp__patchy__*");
    expect(onQuery.mcpServers?.patchy).toEqual({
      type: "http",
      url: "http://brightline.localhost:4100/mcp",
      headers: { Authorization: "Bearer test-token" },
    });
    // The person's own servers stay unapproved.
    expect(onQuery.allowedTools).not.toContain("mcp__docs__*");
    const offQuery = claudeMcpQueryOverrides({ mcpSession: session(off), readOnlySandbox: false });
    expect(offQuery.allowedTools).not.toContain("mcp__patchy__*");
    expect(offQuery.mcpServers?.patchy).toBeUndefined();
  });

  it("reaches an ACP agent without HTTP MCP through the stdio bridge, the token out of argv", () => {
    const self = { command: "/usr/bin/node", entrypoint: "/app/bin.mjs" };
    const servers = Patchy.overStdio(
      resolveAgentTools(settings, null, undefined, connection).servers,
      self,
    );
    // Other servers go as they are.
    expect(servers[0]).toEqual({ name: "docs", transport: settings.mcpServers.docs.transport });
    expect(servers[1]).toEqual({
      name: "patchy",
      transport: {
        type: "stdio",
        command: "/usr/bin/node",
        args: ["/app/bin.mjs", "acp-mcp-bridge"],
        env: [
          { name: "ELECTRON_RUN_AS_NODE", value: "1", sensitive: false },
          {
            name: "PATCHY_DESKTOP_ACP_MCP_ENDPOINT",
            value: "http://brightline.localhost:4100/mcp",
            sensitive: false,
          },
          {
            name: "PATCHY_DESKTOP_ACP_MCP_AUTHORIZATION",
            value: "Bearer test-token",
            sensitive: true,
          },
        ],
      },
    });
  });
});

describe("the same switch gates the CLI and the instructions", () => {
  it("sets the CLI's variables while on and takes them away while off", () => {
    expect(Patchy.sessionVariables(false, base)).toEqual({});
    register();
    expect(Patchy.sessionVariables(true, base)).toEqual({
      PATCHY_API_URL: "http://brightline.localhost:4100",
      PATCHY_STATE_DIR: "/tmp/patchy-state",
      PATCHY_API_TOKEN: "",
      PATH: "/opt/patchy/bin:/usr/bin",
    });
    expect(Patchy.sessionVariables(false, base)).toEqual({
      PATCHY_API_URL: "",
      PATCHY_STATE_DIR: "",
      PATH: "/usr/bin",
    });
    const on = resolveAgentTools(settings, null, undefined, connection).servers;
    const switchedOff = resolveAgentTools(settings, null, off, connection).servers;
    expect([Patchy.on(on), Patchy.on(switchedOff), Patchy.on({ patchy: {} })]).toEqual([
      true,
      false,
      true,
    ]);
    // Codex takes them as per-thread shell settings, since one app-server serves every thread.
    expect(Patchy.codexShellSettings(switchedOff)).toEqual({
      "shell_environment_policy.set.PATCHY_API_URL": "",
      "shell_environment_policy.set.PATCHY_STATE_DIR": "",
      "shell_environment_policy.set.PATH": "/usr/bin",
    });
  });

  it("drops the standing instructions while Patchy is off", () => {
    register();
    const instructions = (patchy?: boolean) =>
      buildRuntimeInstructions({ harness: "Test", patchy });
    expect(instructions(true)).toContain("<patchy>use Patchy</patchy>");
    expect(instructions(false)).not.toContain("<patchy>");
    // A harness that doesn't say keeps them.
    expect(instructions()).toContain("<patchy>use Patchy</patchy>");
  });

  effectIt.effect(
    "opens a terminal of a thread with Patchy off without the CLI, and leaves others alone",
    () =>
      Effect.gen(function* () {
        const launch = { input: { threadId: "thread-1", env: { FOO: "1" } }, recover: "keep" };
        const open = (overrides: typeof off | undefined, conn: PatchyConnection | undefined) =>
          patchyTerminalLaunch(
            launch,
            () => Effect.succeed({ thread: { toolOverrides: overrides } }),
            conn,
          );
        expect(yield* open(undefined, connection)).toBe(launch);
        expect(yield* open(off, undefined)).toBe(launch);
        expect(yield* open(off, connection)).toEqual({
          input: {
            threadId: "thread-1",
            env: { FOO: "1", PATCHY_API_URL: "", PATCHY_STATE_DIR: "", PATH: "/usr/bin" },
          },
          recover: "keep",
        });
      }).pipe(Effect.provideService(HostProcess.Environment, base)),
  );
});
