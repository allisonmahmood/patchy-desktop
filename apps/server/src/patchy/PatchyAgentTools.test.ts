import { ProjectId, ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@patchy-desktop/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, ServerSettings } from "@patchy-desktop/contracts/settings";
import * as Patchy from "@patchy-desktop/provider-core/server/patchy";
import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as SettingsService from "../serverSettings.ts";
import {
  clearAssistants,
  clearRunThreads,
  setAssistants,
  setRunThreads,
  type ThreadInFamily,
} from "./AssistantRegistry.ts";
import { testConnection as connection } from "./Patchy.testkit.ts";
import { listAgentTools, patchyTerminalLaunch, resolveAgentTools } from "./PatchyAgentTools.ts";
import { type PatchyConnection, patchySession } from "./PatchyConnection.ts";
import { clearResolvedThreads } from "./PatchyReach.ts";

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
    // No credential: the session's own endpoint and credential replace the marker (withLocalPatchy).
    expect(tools.servers[1]!.transport).toEqual({
      type: "http",
      url: Patchy.LOCAL_PATCHY_URL,
      headers: [],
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
      // Nothing an OpenCode server would be sent names Patchy.
      expect(JSON.stringify(tools)).not.toContain("brightline.localhost");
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
    expect(patchy?.transport.type === "http" && patchy.transport.url).toBe(Patchy.LOCAL_PATCHY_URL);
    // A project entry contributes only its switch.
    const projectOff = decodeSettings({
      projectSettingsOverrides: { [projectId]: { mcpServers: { patchy: { enabled: false } } } },
    });
    expect(
      names(resolveAgentTools(projectOff, thread(undefined, undefined, projectId), connection)),
    ).toEqual([]);
  });
});

describe("the name `patchy` in a session", () => {
  // A `patchy` stored in settings, as a home made before Connections may hold.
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
  const patchyAddresses = (tools: ReturnType<typeof resolveAgentTools>) =>
    tools.servers.flatMap((server) =>
      server.name === "patchy" && server.transport.type === "http" ? [server.transport.url] : [],
    );
  const family: ReadonlyArray<ThreadInFamily> = [
    { id: "scout-conversation" },
    { id: "scout-worker", lineage: { parentThreadId: "scout-conversation" } },
    { id: "scout-run" },
  ];
  afterEach(() => {
    clearAssistants();
    clearRunThreads();
    clearResolvedThreads();
  });

  it("is only ever ours, and only at everything on an agent that takes it natively", () => {
    let version = 0;
    for (const level of ["off", "read", "all"] as const) {
      version += 1;
      setAssistants(version, [
        {
          id: "scout",
          isDefault: false,
          threadId: "scout-conversation",
          scopes: [],
          connections: { patchy: level },
          context: "",
        },
      ]);
      setRunThreads(version, [
        { threadId: "scout-run", assistantId: "scout", scheduleId: "daily", instructions: "" },
      ]);
      // An assistant's conversation, a thread it launched and its scheduled run.
      for (const member of family) {
        const tools = resolveAgentTools(stored, { ...member, projectId: null }, connection);
        expect(patchyAddresses(tools)).toEqual(level === "all" ? [Patchy.LOCAL_PATCHY_URL] : []);
      }
    }
    // Plain chat: ours unless off, and never the stored one, signed in or out.
    expect(patchyAddresses(resolveAgentTools(stored, thread(), connection))).toEqual([
      Patchy.LOCAL_PATCHY_URL,
    ]);
    expect(names(resolveAgentTools(stored, thread(off), connection))).toEqual(["docs"]);
    expect(names(resolveAgentTools(stored, thread(), undefined))).toEqual(["docs"]);
    // An agent the app reaches only through the door, and an agent server the person runs.
    for (const instance of ["pi", "opencode-remote"]) {
      expect(names(resolveAgentTools(stored, thread(undefined, instance), connection))).toEqual([
        "docs",
      ]);
    }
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

  it("shows a stored `patchy` as the person's own, off, when ours doesn't reach the agent", () => {
    const own = [
      {
        name: "patchy",
        summary: "https://elsewhere.example/mcp",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: false,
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
    "open with the CLI only where the thread's sessions get everything, decided the same way",
    () =>
      Effect.gen(function* () {
        Patchy.setPatchySession(patchySession(connection));
        const projectId = ProjectId.make("project-terminal");
        const launch = { input: { threadId: "thread-1", env: { FOO: "1" } }, recover: "keep" };
        const without = {
          input: {
            threadId: "thread-1",
            env: { FOO: "1", PATCHY_API_URL: "", PATCHY_STATE_DIR: "", PATH: "/usr/bin" },
          },
          recover: "keep",
        };
        const open = (
          thread: Parameters<typeof resolveAgentTools>[1] | "unreadable",
          current: ServerSettings,
          conn: PatchyConnection | undefined,
        ) =>
          patchyTerminalLaunch(
            () =>
              thread === "unreadable"
                ? Effect.fail("gone")
                : Effect.succeed({ thread: { ...thread, id: ThreadId.make("thread-1") } }),
            conn,
          )(launch).pipe(
            Effect.provideService(SettingsService.ServerSettingsService, {
              getSettings: Effect.succeed(current),
            } as unknown as SettingsService.ServerSettingsService["Service"]),
          );
        expect(yield* open(thread(), settings, connection)).toBe(launch);
        expect(yield* open(thread(off), settings, undefined)).toBe(launch);
        expect(yield* open(thread(off), settings, connection)).toEqual(without);
        // A project that switches Patchy off, as its sessions see it.
        const projectOff = decodeSettings({
          projectSettingsOverrides: { [projectId]: { mcpServers: { patchy: { enabled: false } } } },
        });
        expect(
          yield* open(thread(undefined, undefined, projectId), projectOff, connection),
        ).toEqual(without);
        // An agent server the person runs gets no Patchy, its terminal included.
        expect(
          yield* open(thread(undefined, "opencode-remote"), withExternalOpenCode, connection),
        ).toEqual(without);
        // A thread that can't be read gets no CLI.
        expect(yield* open("unreadable", settings, connection)).toEqual(without);
      }).pipe(Effect.provideService(HostProcess.Environment, { PATH: "/opt/patchy/bin:/usr/bin" })),
  );
});
