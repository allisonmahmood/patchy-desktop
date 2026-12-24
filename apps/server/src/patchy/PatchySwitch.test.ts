// One switch, three adapter families: a thread goes on, off, on, and each step checks what the
// adapter would actually configure and spawn.
import type { ThreadToolOverrides } from "@patchy-desktop/contracts/agentTools";
import { EnvironmentId, ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import { ProviderInstanceId } from "@patchy-desktop/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@patchy-desktop/contracts/settings";
import { acpMcpContext } from "@patchy-desktop/provider-acp/server/adapter";
import type { McpProviderSessionConfig } from "@patchy-desktop/provider-core/server/mcpSession";
import * as Patchy from "@patchy-desktop/provider-core/server/patchy";
import { buildRuntimeInstructions } from "@patchy-desktop/provider-core/server/runtimeInstructions";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  claudeMcpQueryOverrides,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  buildCodexTurnStartParams,
  codexThreadRuntimeParams,
} from "../orchestration-v2/Adapters/CodexAdapter.ts";
import { testConnection } from "./Patchy.testkit.ts";
import { resolveAgentTools } from "./PatchyAgentTools.ts";
import { patchySession } from "./PatchyConnection.ts";

const url = testConnection.instanceUrl;
const LOCAL = "http://127.0.0.1:43123/patchy/mcp";
const settings = DEFAULT_SERVER_SETTINGS satisfies ServerSettings;
// The server's environment: the CLI applied process-wide, as at startup.
const server = { PATH: "/opt/patchy/bin:/usr/bin", PATCHY_API_URL: url, PATCHY_STATE_DIR: "/s" };
const steps: ReadonlyArray<readonly [boolean, ThreadToolOverrides | undefined]> = [
  [true, undefined],
  [false, { mcpServers: { patchy: false } }],
  [true, { mcpServers: {} }],
];

// As McpProviderSessions stores it: the session's `patchy` server is the app's own endpoint.
const session = (overrides: ThreadToolOverrides | undefined): McpProviderSessionConfig =>
  Patchy.withLocalPatchy({
    environmentId: EnvironmentId.make("environment-switch"),
    threadId: ThreadId.make("thread-switch"),
    providerSessionId: "mcp-session-switch",
    providerInstanceId: ProviderInstanceId.make("any"),
    endpoint: "http://127.0.0.1:43123/mcp",
    authorizationHeader: "Bearer app-token",
    browserToolsAvailable: true,
    tools: resolveAgentTools(
      settings,
      { projectId: null, toolOverrides: overrides },
      testConnection,
    ),
  });

beforeEach(() =>
  Patchy.setPatchySession({ ...patchySession(testConnection)!, serverEnvironment: () => server }),
);
afterEach(() => Patchy.setPatchySession(undefined));

describe("on, off, on", () => {
  it("Claude: the server, its pre-approval, the instructions and the query's environment", () => {
    for (const [on, overrides] of steps) {
      const mcp = claudeMcpQueryOverrides({
        mcpSession: session(overrides),
        readOnlySandbox: false,
      });
      expect(mcp.mcpServers?.patchy !== undefined).toBe(on);
      expect(mcp.allowedTools?.includes("mcp__patchy__*")).toBe(on);
      // Off, a `patchy` in the person's own Claude config is denied.
      expect(mcp.sdkSettings?.deniedMcpServers).toEqual(
        on ? undefined : [{ serverName: "patchy" }],
      );
      // Claude reaches Patchy at the app's own endpoint with its session's credential, never Patchy's.
      if (on) expect(JSON.stringify(mcp.mcpServers?.patchy)).toContain(LOCAL);
      expect(JSON.stringify(mcp.mcpServers ?? {})).not.toContain(testConnection.mcp.url);
      const query = makeClaudeQueryOptions({
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-haiku-4-5",
        },
        nativeThreadId: "native-switch",
        resume: false,
        cwd: "/work",
        ...(mcp.mcpServers === undefined ? {} : { mcpServers: mcp.mcpServers }),
      });
      const prompt = query.systemPrompt;
      const append =
        typeof prompt === "object" && !Array.isArray(prompt) && prompt.type === "preset"
          ? (prompt.append ?? "")
          : "";
      expect(append?.includes("the `patchy` MCP server acts as Jordan Lee")).toBe(on);
      expect(append?.includes("<patchy>")).toBe(on);
      // What the query runner spawns Claude with: the CLI's variables, and only its folder moved.
      const env = { ...server, ...Patchy.sessionVariables(Patchy.on(mcp.mcpServers), server) };
      expect([env.PATCHY_API_URL, env.PATH]).toEqual(
        on ? [url, "/opt/patchy/bin:/usr/bin"] : ["", "/usr/bin"],
      );
    }
  });

  it.effect("Codex: the thread config's server and shell settings, and the instructions", () =>
    Effect.gen(function* () {
      for (const [on, overrides] of steps) {
        const mcpSession = session(overrides);
        const { config } = codexThreadRuntimeParams({
          threadId: mcpSession.threadId,
          mcpSession,
          backgroundCompaction: false,
          lateBackgroundCompaction: false,
        });
        if (on) expect(JSON.stringify(config["mcp_servers.patchy"])).toContain(LOCAL);
        // A missing config read needs a complete disabled entry. Known servers keep their
        // transport and use the same per-name switch as other servers the person turned off.
        else {
          expect(config["mcp_servers.patchy"]).toEqual({
            url: Patchy.LOCAL_PATCHY_URL,
            enabled: false,
          });
          for (const stdio of [[], ["patchy"]]) {
            const own = codexThreadRuntimeParams({
              threadId: mcpSession.threadId,
              mcpSession,
              backgroundCompaction: false,
              lateBackgroundCompaction: false,
              mcpServerNames: { all: ["patchy", "docs"], stdio, defaultCompactLimit: false },
            }).config;
            expect(own["mcp_servers.patchy"]).toBeUndefined();
            expect(own["mcp_servers.patchy.enabled"]).toBe(false);
            expect(own["mcp_servers.docs.enabled"]).toBeUndefined();
          }
        }
        expect(JSON.stringify(config)).not.toContain(testConnection.mcp.url);
        expect(config["shell_environment_policy.set.PATCHY_API_URL"]).toBe(on ? url : "");
        // Codex shells inherit the app-server's PATH, which already has the CLI first.
        expect(config["shell_environment_policy.set.PATH"]).toBe(on ? undefined : "/usr/bin");
        const turn = yield* buildCodexTurnStartParams({
          nativeThreadId: "native-switch",
          codexInput: [{ type: "text", text: "hi" }],
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          hasPatchyDesktopMcp: true,
          patchy: Patchy.mode(mcpSession.tools?.servers),
        });
        const runtime = turn.additionalContext?.["patchy_instructions_01"]?.value ?? "";
        expect(runtime.includes("the `patchy` MCP server acts as Jordan Lee")).toBe(on);
      }
    }),
  );

  it("ACP: the stdio bridge, the thread's variables, the spawned PATH and the instructions", () => {
    const self = { command: "/usr/bin/node", entrypoint: "/app/bin.mjs" };
    // A registry agent's own install folder leads its PATH; only the CLI's folder may move.
    const registry = { PATH: "/managed/agent/bin:/opt/patchy/bin:/usr/bin", PATCHY_API_URL: url };
    for (const [on, overrides] of steps) {
      const mcpSession = session(overrides);
      const context = acpMcpContext(mcpSession, self, true, undefined, undefined);
      const bridged = context.servers.find((entry) => entry.name === "patchy");
      expect(bridged !== undefined && "command" in bridged && bridged.args).toEqual(
        on ? ["/app/bin.mjs", "acp-mcp-bridge"] : false,
      );
      if (on && bridged && "command" in bridged) {
        expect(bridged.env).toEqual(
          expect.arrayContaining([
            { name: "PATCHY_DESKTOP_ACP_MCP_ENDPOINT", value: LOCAL },
            { name: "PATCHY_DESKTOP_ACP_MCP_AUTHORIZATION", value: mcpSession.authorizationHeader },
          ]),
        );
        expect(bridged.args).not.toContain(mcpSession.authorizationHeader);
      }
      const direct = context.httpServers.find((entry) => entry.name === "patchy");
      expect(direct !== undefined && "url" in direct && direct.url).toBe(on ? LOCAL : false);
      expect(context.processEnvironment?.PATCHY_API_URL).toBe(on ? url : "");
      const spawned = Patchy.acpRuntimeOptions({
        spawn: { command: "agent", args: [], env: registry },
        processEnvironment: context.processEnvironment,
      }).spawn.env;
      expect(spawned?.PATH).toBe(on ? registry.PATH : "/managed/agent/bin:/usr/bin");
      const instructions = buildRuntimeInstructions({
        harness: "Grok",
        patchy: Patchy.mode(mcpSession.tools?.servers),
      });
      expect(instructions.includes("<patchy>")).toBe(on);
    }
  });

  it("Codex with a custom PATH: only the CLI's folder moves on the app-server's own PATH", () => {
    const instance = ProviderInstanceId.make("codex-custom");
    const withInstance = (overrides: ThreadToolOverrides | undefined) => ({
      ...session(overrides),
      providerInstanceId: instance,
    });
    Patchy.rememberEnvironment(instance, { PATH: "/custom/bin:/usr/bin" });
    const settingsFor = (overrides: ThreadToolOverrides | undefined) => {
      const mcpSession = withInstance(overrides);
      return codexThreadRuntimeParams({
        threadId: mcpSession.threadId,
        mcpSession,
        backgroundCompaction: false,
        lateBackgroundCompaction: false,
      }).config;
    };
    expect(settingsFor(undefined)["shell_environment_policy.set.PATH"]).toBe(
      "/opt/patchy/bin:/custom/bin:/usr/bin",
    );
    expect(
      settingsFor({ mcpServers: { patchy: false } })["shell_environment_policy.set.PATH"],
    ).toBe(undefined);
    Patchy.rememberEnvironment(instance, { PATH: "/custom/bin:/opt/patchy/bin:/usr/bin" });
    expect(
      settingsFor({ mcpServers: { patchy: false } })["shell_environment_policy.set.PATH"],
    ).toBe("/custom/bin:/usr/bin");
  });

  it("ACP agents' terminals: the CLI's folder follows the session's switch on what they inherit", () => {
    const inherited = { PATH: "/managed/bin:/opt/patchy/bin:/usr/bin" };
    for (const [on, overrides] of steps) {
      const context = acpMcpContext(
        session(overrides),
        { command: "node", entrypoint: undefined },
        false,
        undefined,
        undefined,
      );
      const terminal = Patchy.terminals(inherited, () => context.processEnvironment)("session-1");
      expect(terminal?.PATH).toBe(on ? undefined : "/managed/bin:/usr/bin");
      expect(terminal?.PATCHY_API_URL).toBe(on ? url : "");
    }
  });
});
