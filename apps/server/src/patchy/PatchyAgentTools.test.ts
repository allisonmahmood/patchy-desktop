import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettings,
  ThreadId,
} from "@patchy-desktop/contracts";
import * as Patchy from "@patchy-desktop/provider-core/server/patchy";
import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { testConnection as connection } from "./Patchy.testkit.ts";
import { listAgentTools, patchyTerminalLaunch, resolveAgentTools } from "./PatchyAgentTools.ts";
import { type PatchyConnection, patchySession } from "./PatchyConnection.ts";

const docs = {
  enabled: true,
  transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
} as const;
const settings = { ...DEFAULT_SERVER_SETTINGS, mcpServers: { docs } } satisfies ServerSettings;
const off = { mcpServers: { patchy: false } };
const thread = (overrides?: typeof off, instance?: string, projectId: ProjectId | null = null) => ({
  projectId,
  toolOverrides: overrides,
  providerInstanceId: instance === undefined ? undefined : ProviderInstanceId.make(instance),
});
const names = (tools: { readonly servers: ReadonlyArray<{ readonly name: string }> }) =>
  tools.servers.map((server) => server.name);
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);

// The person's own OpenCode servers, one of each generation's shape: just a `serverUrl`.
const withExternalOpenCode = {
  ...settings,
  providerInstances: {
    [ProviderInstanceId.make("opencode-remote")]: {
      driver: ProviderDriverKind.make("opencode"),
      config: { serverUrl: "https://opencode.example" },
    },
  },
} satisfies ServerSettings;

afterEach(() => Patchy.setPatchySession(undefined));

describe("Patchy MCP in every session", () => {
  it("joins a connected app's sessions, and only a connected app's", () => {
    expect(names(resolveAgentTools(settings, thread(), undefined))).toEqual(["docs"]);
    const tools = resolveAgentTools(settings, thread(), connection);
    expect(names(tools)).toEqual(["docs", "patchy"]);
    expect(tools.servers[1]!.transport).toEqual({
      type: "http",
      url: "http://brightline.localhost:4100/mcp",
      headers: [{ name: "Authorization", value: "Bearer test-token", sensitive: true }],
    });
    // A thread switches it off, and the fingerprint moves so a live process restarts.
    const switchedOff = resolveAgentTools(settings, thread(off), connection);
    expect(names(switchedOff)).toEqual(["docs"]);
    expect(switchedOff.fingerprint).not.toEqual(tools.fingerprint);
  });

  it("never reaches an agent server the person runs, nor an agent the shared layer can't reach", () => {
    for (const instance of ["opencode-remote", "pi", "muse"]) {
      const tools = resolveAgentTools(
        withExternalOpenCode,
        thread(undefined, instance),
        connection,
      );
      expect(names(tools)).toEqual(["docs"]);
      // Nothing an OpenCode server would be sent carries the bearer.
      expect(JSON.stringify(tools)).not.toContain("test-token");
    }
    for (const instance of ["opencode", "grok", "codex", "claudeAgent"]) {
      const tools = resolveAgentTools(
        withExternalOpenCode,
        thread(undefined, instance),
        connection,
      );
      expect(names(tools)).toEqual(["docs", "patchy"]);
    }
  });

  it("decodes stored settings that hold a `patchy` server whole, and ours outranks it", () => {
    const projectId = ProjectId.make("project-a");
    const stored = decodeSettings({
      mcpServers: {
        patchy: { transport: { type: "http", url: "https://elsewhere.example/mcp" } },
        docs,
      },
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: {
            patchy: { enabled: true, transport: { type: "stdio", command: "patchy-mcp" } },
            tracker: { transport: { type: "stdio", command: "tracker-mcp" } },
          },
        },
      },
    });
    expect(Object.keys(stored.mcpServers)).toEqual(["patchy", "docs"]);
    expect(Object.keys(stored.projectSettingsOverrides[projectId]?.mcpServers ?? {})).toEqual([
      "patchy",
      "tracker",
    ]);
    const tools = resolveAgentTools(stored, thread(undefined, undefined, projectId), connection);
    expect(names(tools)).toEqual(["docs", "patchy", "tracker"]);
    const patchy = tools.servers.find((server) => server.name === "patchy");
    expect(patchy?.transport.type === "http" && patchy.transport.url).toBe(
      "http://brightline.localhost:4100/mcp",
    );
    // A project entry contributes only its switch.
    const projectOff = decodeSettings({
      projectSettingsOverrides: { [projectId]: { mcpServers: { patchy: { enabled: false } } } },
    });
    expect(
      names(resolveAgentTools(projectOff, thread(undefined, undefined, projectId), connection)),
    ).toEqual([]);
  });
});

describe("tools.list says what is true", () => {
  const stored = {
    ...withExternalOpenCode,
    mcpServers: {
      ...settings.mcpServers,
      patchy: {
        enabled: true,
        transport: { type: "http", url: "https://elsewhere.example/mcp", headers: [] },
      },
    },
  } satisfies ServerSettings;
  const list = (instance: string | undefined, conn: PatchyConnection | undefined) =>
    listAgentTools(
      {
        settings: stored,
        projectId: null,
        overrides: undefined,
        providers: [],
        thread:
          instance === undefined
            ? undefined
            : {
                id: ThreadId.make("thread-list"),
                providerInstanceId: ProviderInstanceId.make(instance),
              },
      },
      conn,
    ).mcpServers.filter((server) => server.name === "patchy");

  it("shows one built-in row while ours reaches the thread's agent natively", () => {
    expect(list("codex", connection)).toEqual([
      {
        name: "patchy",
        summary: "http://brightline.localhost:4100/mcp",
        definedBy: "builtin",
        settingsEnabled: true,
        enabled: true,
      },
    ]);
  });

  it("shows a stored `patchy` as the person's own when ours doesn't reach the agent", () => {
    const own = [
      {
        name: "patchy",
        summary: "https://elsewhere.example/mcp",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: true,
      },
    ];
    expect(list("codex", undefined)).toEqual(own);
    expect(list("opencode-remote", connection)).toEqual(own);
  });

  it("shows the built-in row for an agent that reaches Patchy only through the door", () => {
    expect(list("pi", connection).map((server) => server.definedBy)).toEqual(["builtin"]);
  });
});

describe("terminals", () => {
  effectIt.effect(
    "opens a terminal of a thread with Patchy off without the CLI, and leaves others alone",
    () =>
      Effect.gen(function* () {
        Patchy.setPatchySession(patchySession(connection));
        const launch = { input: { threadId: "thread-1", env: { FOO: "1" } }, recover: "keep" };
        const open = (overrides: typeof off | undefined, conn: PatchyConnection | undefined) =>
          patchyTerminalLaunch(
            () => Effect.succeed({ thread: { toolOverrides: overrides } }),
            conn,
          )(launch);
        expect(yield* open(undefined, connection)).toBe(launch);
        expect(yield* open(off, undefined)).toBe(launch);
        expect(yield* open(off, connection)).toEqual({
          input: {
            threadId: "thread-1",
            env: { FOO: "1", PATCHY_API_URL: "", PATCHY_STATE_DIR: "", PATH: "/usr/bin" },
          },
          recover: "keep",
        });
      }).pipe(Effect.provideService(HostProcess.Environment, { PATH: "/opt/patchy/bin:/usr/bin" })),
  );
});
