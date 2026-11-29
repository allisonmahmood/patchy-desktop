import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettings,
  type ServerProvider,
} from "@patchy-desktop/contracts";
import * as Patchy from "@patchy-desktop/provider-core/server/patchy";
import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { listAgentTools, patchyTerminalLaunch, resolveAgentTools } from "./PatchyAgentTools.ts";
import { testConnection } from "./Patchy.testkit.ts";
import { type PatchyConnection, patchySession } from "./PatchyConnection.ts";

const connection = testConnection;

const docs = {
  enabled: true,
  transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
} as const;
const settings = { ...DEFAULT_SERVER_SETTINGS, mcpServers: { docs } } satisfies ServerSettings;
const off = { mcpServers: { patchy: false } };
const names = (tools: { readonly servers: ReadonlyArray<{ readonly name: string }> }) =>
  tools.servers.map((server) => server.name);
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);

const provider = (instanceId: string, driver: string): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    skills: [],
  }) as unknown as ServerProvider;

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
    const listed = (overrides?: typeof off) =>
      listAgentTools({ settings, projectId: null, overrides, providers: [] }, connection)
        .mcpServers;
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

  it("leaves Patchy out of tools.list for a thread whose agent can't receive it", () => {
    const external = {
      ...settings,
      providerInstances: {
        [ProviderInstanceId.make("opencode-remote")]: {
          driver: ProviderDriverKind.make("opencode"),
          config: { serverUrl: "https://opencode.example" },
        },
      },
    } satisfies ServerSettings;
    const providers = [
      provider("pi", "pi"),
      provider("muse", "muse"),
      provider("opencode", "opencode"),
      provider("opencode-remote", "opencode"),
      provider("grok", "grok"),
    ];
    const lists = (instanceId: string) =>
      listAgentTools(
        {
          settings: external,
          projectId: null,
          overrides: undefined,
          providers,
          providerInstanceId: ProviderInstanceId.make(instanceId),
        },
        connection,
      ).mcpServers.some((server) => server.name === "patchy");
    expect(["pi", "muse", "opencode-remote"].map(lists)).toEqual([false, false, false]);
    expect(["opencode", "grok"].map(lists)).toEqual([true, true]);
  });

  it("decodes stored settings that hold a `patchy` server whole, and Patchy MCP outranks it", () => {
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
    const tools = resolveAgentTools(stored, projectId, undefined, connection);
    expect(names(tools)).toEqual(["docs", "patchy", "tracker"]);
    const patchy = tools.servers.find((server) => server.name === "patchy");
    expect(patchy?.transport.type === "http" && patchy.transport.url).toBe(
      "http://brightline.localhost:4100/mcp",
    );
    // Not connected, the person's own entry is just one of their servers.
    const own = resolveAgentTools(stored, null, undefined, undefined).servers.find(
      (server) => server.name === "patchy",
    );
    expect(own?.transport).toEqual({
      type: "http",
      url: "https://elsewhere.example/mcp",
      headers: [],
    });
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
