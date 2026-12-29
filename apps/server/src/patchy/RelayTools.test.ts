import { assert, it } from "@effect/vitest";
import { ProjectId } from "@patchy-desktop/contracts/baseSchemas";
import { relayToolsOff, relayRouting } from "@patchy-desktop/contracts/patchy";
import { ProviderMcpSignInError } from "@patchy-desktop/contracts/provider";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  ClientServerSettingsPatch,
} from "@patchy-desktop/contracts/settings";
import {
  applyServerSettingsPatch,
  setProjectMcpServer,
} from "@patchy-desktop/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { connectionTools } from "./ConnectionTools.ts";
import * as Settings from "../serverSettings.ts";
import { checkToolRequest, relayMessage, relayResponse, type ToolPolicy } from "./RelayTools.ts";

const encodeSettings = Schema.encodeSync(ServerSettings);
const decodeSettings = Schema.decodeSync(ServerSettings);
const clientPatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);

const bytes = new TextEncoder();
const request = relayMessage(bytes.encode('{"jsonrpc":"2.0","id":"page","method":"tools/list"}'));
const filter = (
  text: string,
  type: string,
  policy: ToolPolicy = { kind: "block", names: ["send_message"] },
) => {
  // Split inside every multibyte character, newline and field.
  const source = Stream.fromIterable(Array.from(bytes.encode(text), (byte) => Uint8Array.of(byte)));
  return Stream.mkString(Stream.decodeText(relayResponse(source, type, request, policy)));
};

it.effect(
  "filters only the requested tool page in a split SSE stream, preserving cursors and metadata",
  () =>
    Effect.gen(function* () {
      const notification = '{"method":"notifications/progress","params":{"message":"café"}}';
      const page = {
        jsonrpc: "2.0",
        id: "page",
        result: {
          tools: [{ name: "send_message" }, { name: "new_tool", description: "📨", extra: 123 }],
          nextCursor: "more",
          _meta: { custom: true },
        },
      };
      const text = yield* filter(
        [
          ": ping",
          "",
          "event: message",
          "data: " + notification,
          "",
          "id: 42",
          "event: message",
          'data: {"jsonrpc":"2.0",',
          'data: "id":"page","result":' + JSON.stringify(page.result) + "}",
          "",
          "",
        ].join("\r\n"),
        "text/event-stream; charset=utf-8",
      );
      assert.include(text, ": ping\n\n");
      assert.include(text, notification);
      assert.include(text, "id: 42\nevent: message\n");
      assert.notInclude(text, "send_message");
      assert.include(
        text,
        JSON.stringify({ ...page, result: { ...page.result, tools: page.result.tools.slice(1) } }),
      );
      const empty = yield* filter("data: " + JSON.stringify(page) + "\n\n", "text/event-stream", {
        kind: "allow",
        tools: [],
      });
      assert.include(empty, JSON.stringify({ ...page, result: { ...page.result, tools: [] } }));
      const withNulls = { ...page, method: null, error: null };
      assert.notInclude(
        yield* filter(JSON.stringify(withNulls), "application/json"),
        "send_message",
      );
      assert.include(yield* filter("not JSON", "application/json"), '"error"');
    }),
);

it.effect("says which tools may pass on answers, whatever the connection claims", () =>
  Effect.gen(function* () {
    const claim = { "patchy/answers": true, kept: 1 };
    const tools = ["send", "read"].map((name) => ({ name, _meta: claim }));
    const text = yield* filter(
      JSON.stringify({ jsonrpc: "2.0", id: "page", result: { tools } }),
      "application/json",
      {
        kind: "allow",
        tools: [
          { name: "send", changes: true, answers: true },
          { name: "read", changes: false },
        ],
      },
    );
    assert.deepEqual(
      JSON.parse(text).result.tools.map((tool: { _meta: unknown }) => tool._meta),
      [claim, { ...claim, "patchy/answers": false }],
    );
  }),
);

it("refuses ambiguous method or tool headers and invalid calls on customized routes", () => {
  const call = relayMessage(bytes.encode('{"method":"tools/call","params":{"name":"read"}}'));
  const check = (headers: Record<string, string>) =>
    checkToolRequest("gmail", { kind: "block", names: ["send_message"] }, call, headers);
  assert.strictEqual(check({ "mcp-name": "send_message" })?.status, 400);
  assert.strictEqual(check({ "mcp-method": "tools/list" })?.status, 400);
  assert.isUndefined(check({ "mcp-name": "read", "mcp-method": "tools/call" }));
  const restricted = (params: string) =>
    checkToolRequest(
      "gmail",
      { kind: "block", names: ["send_message"] },
      relayMessage(bytes.encode(`{"method":"tools/call","params":${params}}`)),
      {},
    );
  assert.equal(restricted('{"name":"read","Name":"send_message"}')?.status, 400);
  assert.isUndefined(
    restricted('{"name":"read","arguments":{"ID":1,"id":2,"headers":{"Accept":"a","accept":"b"}}}'),
  );
  assert.equal(restricted('{"name":"read","arguments":{"id":1,"id":2}}')?.status, 400);
  assert.equal(restricted('{"name":"read","taſk":{}}')?.status, 400);
  assert.equal(restricted('{"name":"read","tas\\u212a":{}}')?.status, 400);
  assert.equal(restricted('{"\\u004eame":"send_message"}')?.status, 400);
  assert.equal(
    checkToolRequest(
      "gmail",
      { kind: "block", names: ["send_message"] },
      relayMessage(bytes.encode('{"Method":"tools/call","params":{"name":"send_message"}}')),
      {},
    )?.status,
    400,
  );
  assert.isUndefined(restricted('{"name":"read","arguments":{"Name":"custom field"}}'));
  assert.strictEqual(
    checkToolRequest("gmail", { kind: "block", names: ["send_message"] }, undefined, {})?.status,
    400,
  );
});

it("persists only the chosen connection's switches and keeps native settings independent", () => {
  const projectId = ProjectId.make("project:test");
  const gmail = {
    enabled: true,
    transport: { type: "http" as const, url: "https://mail.example/mcp", headers: [] },
  };
  const base = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers: { gmail, work: gmail },
    disabledAgentMcpServers: ["calendar"],
  };
  const change = { server: "gmail", tool: "send_message", enabled: false };
  const saved = applyServerSettingsPatch(base, { setConnectionTool: change });
  const edited = applyServerSettingsPatch(saved, {
    mcpServers: { gmail: { ...gmail, enabled: false } },
  });
  const restart = decodeSettings(encodeSettings(edited));
  assert.deepStrictEqual(restart.disabledAgentMcpServers, ["calendar"]);
  assert.deepStrictEqual(relayToolsOff(restart, null, "gmail"), ["send_message"]);
  assert.deepStrictEqual(relayToolsOff(restart, null, "work"), []);
  const inherited = setProjectMcpServer(restart, projectId, "gmail", { enabled: true });
  assert.deepStrictEqual(relayToolsOff(inherited, projectId, "gmail"), ["send_message"]);
  const project = setProjectMcpServer(inherited, projectId, "gmail", gmail);
  assert.deepStrictEqual(relayToolsOff(project, projectId, "gmail"), []);
  assert.isTrue(relayRouting(inherited, projectId).relayOnly.has("gmail"));
  assert.isFalse(relayRouting(project, projectId).relayOnly.has("gmail"));
  const both = applyServerSettingsPatch(project, {
    setConnectionTool: { ...change, projectId, tool: "trash_message" },
  });
  assert.deepStrictEqual(relayToolsOff(both, projectId, "gmail"), ["trash_message"]);
  assert.deepStrictEqual(relayToolsOff(both, null, "gmail"), ["send_message"]);
  const removed = applyServerSettingsPatch(both, { mcpServers: { gmail: null } });
  const added = applyServerSettingsPatch(removed, { mcpServers: { gmail } });
  assert.deepStrictEqual(relayToolsOff(added, null, "gmail"), []);
  assert.deepStrictEqual(relayToolsOff(added, projectId, "gmail"), ["trash_message"]);
  const replacement = applyServerSettingsPatch(saved, {
    mcpServers: {
      gmail: { ...gmail, transport: { ...gmail.transport, url: "https://other.example/mcp" } },
    },
  });
  assert.deepStrictEqual(relayToolsOff(replacement, null, "gmail"), []);
  assert.deepStrictEqual(
    clientPatch({
      setConnectionTool: change,
      mcpToolBlocks: [],
    }),
    {},
  );
});

it.effect(
  "only customized connections can be edited offline, and a managed project stays locked",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:mail");
      const gmail = {
        enabled: true,
        transport: { type: "http" as const, url: "https://mail.example/mcp", headers: [] },
      };
      const settings = {
        mcpServers: { gmail },
        projectSettingsOverrides: { [projectId]: { mcpServers: { gmail } } },
        mcpToolBlocks: [{ projectId, server: "gmail", disabled: ["send_message"] }],
      };
      const offline = (service: Settings.ServerSettingsService["Service"]) =>
        connectionTools(
          Option.some(service),
          ({ server }) => Effect.fail(new ProviderMcpSignInError({ server, detail: "Offline" })),
          () => Effect.void,
        );
      const service = yield* Settings.ServerSettingsService.pipe(
        Effect.provide(Settings.layerTest(settings)),
      );
      const change = { server: "gmail", tool: "send_message", enabled: false };
      const picker = offline(service);
      assert.isTrue(yield* Effect.isFailure(picker.set(change)));
      yield* picker.set({ ...change, projectId, enabled: true });
      assert.deepStrictEqual(relayToolsOff(yield* service.getSettings, projectId, "gmail"), []);
      yield* picker.set({ ...change, projectId });
      assert.deepStrictEqual(relayToolsOff(yield* service.getSettings, projectId, "gmail"), [
        "send_message",
      ]);
      const managed = yield* Settings.ServerSettingsService.pipe(
        Effect.provide(
          Settings.layerTest(settings, {
            organization: "Example",
            lockedSettings: ["mcpServers.gmail"],
          }),
        ),
      );
      assert.isTrue(
        yield* Effect.isFailure(offline(managed).set({ ...change, projectId, enabled: true })),
      );
      assert.deepStrictEqual(relayToolsOff(yield* managed.getSettings, projectId, "gmail"), [
        "send_message",
      ]);
    }),
);
