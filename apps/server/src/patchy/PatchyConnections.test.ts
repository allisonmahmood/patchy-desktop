// The app's own Patchy connection owns the name `patchy`: a person's own server called that is never
// offered for import or saved, and a conversation offers a sign-in only to a server it gets.
import { offersSignIn, setThreadServersLookup } from "@patchy-desktop/provider-core/server/patchy";
import * as Sessions from "@patchy-desktop/provider-core/server/McpProviderSessions";
import { ProjectId, ThreadId, ProviderThreadId } from "@patchy-desktop/contracts/baseSchemas";
import { ProviderInstanceId } from "@patchy-desktop/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { refuseOwnPatchyServer, serversDefinedBy, withoutOwnPatchy } from "./PatchyConnections.ts";

describe("the import list", () => {
  it("leaves out a server called patchy, however it is spelt, and keeps the rest", () => {
    const found = withoutOwnPatchy({
      servers: [
        { name: "patchy" },
        { name: "Patchy " },
        { name: "patchy-staging" },
        { name: "linear" },
      ],
    });
    assert.deepEqual(
      found.servers.map((server) => server.name),
      ["patchy-staging", "linear"],
    );
  });
});

describe("saving a server", () => {
  const http = { type: "http" as const, url: "https://example.test/mcp", headers: [] };

  it.effect("refuses an address for patchy, never its removal or a project's switch", () =>
    Effect.gen(function* () {
      const save = (patch: Parameters<typeof serversDefinedBy>[0]) =>
        Effect.exit(refuseOwnPatchyServer("settings.json", serversDefinedBy(patch)));
      assert.isTrue(
        Exit.isFailure(yield* save({ mcpServers: { patchy: { enabled: true, transport: http } } })),
      );
      assert.isTrue(Exit.isSuccess(yield* save({ mcpServers: { patchy: null } })));
      assert.isTrue(
        Exit.isSuccess(yield* save({ mcpServers: { linear: { enabled: true, transport: http } } })),
      );
      const project = (entry: { enabled: boolean; transport?: typeof http }) =>
        save({
          projectSettingsOverrides: { [ProjectId.make("p")]: { mcpServers: { patchy: entry } } },
        });
      assert.isTrue(Exit.isSuccess(yield* project({ enabled: false })));
      assert.isTrue(Exit.isFailure(yield* project({ enabled: true, transport: http })));
    }),
  );
});

describe("sign-in cards", () => {
  // `linear` and `notes` are the app's; this conversation gets `linear` only.
  const servers = { configured: ["linear", "notes"], resolved: ["linear"] };

  it("offer a server the conversation gets, or one only the agent's own config names", () => {
    assert.isTrue(offersSignIn("linear", servers));
    assert.isTrue(offersSignIn("figma", servers));
    // A thread that couldn't be read keeps the base's card.
    assert.isTrue(offersSignIn("notes", undefined));
  });

  it("never offer a personal patchy, nor a server an assistant switched off", () => {
    assert.isFalse(offersSignIn("patchy", servers));
    assert.isFalse(offersSignIn("patchy", undefined));
    assert.isFalse(offersSignIn("notes", servers));
  });
});

it.effect("only offers startup sign-in for third-party servers this assistant can use", () =>
  Effect.gen(function* () {
    const sessions = yield* Sessions.McpProviderSessions;
    const threadId = ThreadId.make("assistant");
    const instance = ProviderInstanceId.make("claude");
    const signIn = { threadId, providerThreadId: ProviderThreadId.make("provider") };
    setThreadServersLookup(() =>
      Effect.succeed({ configured: ["notes", "docs"], resolved: ["docs"] }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => setThreadServersLookup(undefined)));
    for (const name of ["Patchy ", "notes", "docs", "agent-only"]) {
      yield* sessions.reportStartup(threadId, instance, name, { canDisable: true, signIn });
    }
    assert.deepEqual(
      (yield* sessions.startupFailures).map((entry) => entry.name),
      ["docs", "agent-only"],
    );
  }).pipe(Effect.provide(Sessions.layer)),
);
