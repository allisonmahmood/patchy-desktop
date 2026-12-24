import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@patchy-desktop/contracts/settings";
import * as Effect from "effect/Effect";
import { afterEach } from "vite-plus/test";

import { testConnection } from "./Patchy.testkit.ts";
import { refreshedAgentTools, resolveAgentTools, routeNow } from "./PatchyAgentTools.ts";
import { followConnection } from "./PatchyFollow.ts";
import {
  clearResolvedThreads,
  credentialStamp,
  noteListedTools,
  reachesPatchy,
  setConnectionGeneration,
} from "./PatchyReach.ts";

afterEach(() => {
  clearResolvedThreads();
  setConnectionGeneration(0);
});

const chat = { id: "chat", projectId: null };
const offChat = { id: "chat", projectId: null, toolOverrides: { mcpServers: { patchy: false } } };

/**
 * Follows a thread, counting each one-step detach it asks of the base; `busy` refuses them. Whether
 * it would reach Patchy now is read as the app reads it, with `connected` deciding the connection.
 */
const follower = (thread: typeof chat, options: { connected: boolean; busy?: boolean }) => {
  const detaches: Array<string> = [];
  return {
    detaches,
    follow: () =>
      followConnection({
        threadId: thread.id,
        gainsAccess: Effect.sync(() =>
          reachesPatchy(
            routeNow(
              DEFAULT_SERVER_SETTINGS,
              thread,
              options.connected ? testConnection : undefined,
            ),
          ),
        ),
        detach: options.busy
          ? Effect.fail("busy" as const)
          : Effect.sync(() => void detaches.push(thread.id)),
      }),
  };
};

describe("a conversation follows the Patchy connection", () => {
  it.effect("one opened before sign-in gains Patchy in one detach, stamped only at its setup", () =>
    Effect.gen(function* () {
      // Its session was set up signed out: no Patchy, so its credential carries no sign-in.
      resolveAgentTools(DEFAULT_SERVER_SETTINGS, chat, undefined);
      assert.isUndefined(credentialStamp(chat.id));
      assert.strictEqual(yield* follower(chat, { connected: false }).follow(), "current");
      setConnectionGeneration(1);
      const quiet = follower(chat, { connected: true });
      assert.strictEqual(yield* quiet.follow(), "detached");
      assert.deepStrictEqual(quiet.detaches, ["chat"]);
      // Its next session is set up as the connection now, stamped with it.
      resolveAgentTools(DEFAULT_SERVER_SETTINGS, chat, testConnection);
      assert.strictEqual(credentialStamp(chat.id), 1);
      assert.strictEqual(yield* quiet.follow(), "current");
    }),
  );

  it.effect("one that had Patchy loses it after sign-out; a busy one waits for a quiet turn", () =>
    Effect.gen(function* () {
      setConnectionGeneration(1);
      resolveAgentTools(DEFAULT_SERVER_SETTINGS, chat, testConnection);
      setConnectionGeneration(2);
      assert.strictEqual(yield* follower(chat, { connected: false, busy: true }).follow(), "busy");
      const quiet = follower(chat, { connected: false });
      assert.strictEqual(yield* quiet.follow(), "detached");
      assert.deepStrictEqual(quiet.detaches, ["chat"]);
    }),
  );

  it.effect("one refreshed mid-session after an account change still follows it afterwards", () =>
    Effect.gen(function* () {
      setConnectionGeneration(1);
      const setUp = resolveAgentTools(DEFAULT_SERVER_SETTINGS, chat, testConnection);
      setConnectionGeneration(2);
      // The next message is already queued, so the live session refreshes its tools first.
      const refreshed = refreshedAgentTools(DEFAULT_SERVER_SETTINGS, chat, testConnection);
      assert.strictEqual(refreshed.fingerprint, setUp.fingerprint);
      assert.strictEqual(credentialStamp(chat.id), 1);
      assert.strictEqual(yield* follower(chat, { connected: true }).follow(), "detached");
    }),
  );

  it.effect("one with Patchy off is left alone by a sign-in change, its credential unstamped", () =>
    Effect.gen(function* () {
      setConnectionGeneration(1);
      resolveAgentTools(DEFAULT_SERVER_SETTINGS, offChat, testConnection);
      assert.isUndefined(credentialStamp(offChat.id));
      // Someone else signs in: still off, it neither had Patchy nor gains it.
      setConnectionGeneration(3);
      const quiet = follower(offChat, { connected: true });
      assert.strictEqual(yield* quiet.follow(), "current");
      assert.deepStrictEqual(quiet.detaches, []);
    }),
  );

  it.effect("one that has Patchy follows the company's Brain on and off, once each", () =>
    Effect.gen(function* () {
      const five = ["find_patches", "open_patch", "read_patch", "change_patch", "tell_patchy"];
      const list = (generation: number, ...more: Array<string>) =>
        noteListedTools(
          [...five, ...more].map((name) => ({ name })),
          { generation, at: 0 },
        );
      const on = ["search_company_knowledge", "save_company_knowledge"];
      setConnectionGeneration(1);
      list(1);
      resolveAgentTools(DEFAULT_SERVER_SETTINGS, chat, testConnection);
      const quiet = follower(chat, { connected: true });
      assert.strictEqual(yield* quiet.follow(), "current");
      for (const tools of [on, []]) {
        list(1, ...tools);
        assert.strictEqual(yield* quiet.follow(), "detached");
        resolveAgentTools(DEFAULT_SERVER_SETTINGS, chat, testConnection);
        // The same answer again, as the app asks every few minutes, moves nothing.
        list(1, ...tools);
        assert.strictEqual(yield* quiet.follow(), "current");
      }
      // A late answer for an earlier sign-in says nothing about this one's company.
      setConnectionGeneration(2);
      resolveAgentTools(DEFAULT_SERVER_SETTINGS, chat, testConnection);
      list(1, ...on);
      assert.strictEqual(yield* quiet.follow(), "current");
      list(2, ...on);
      assert.strictEqual(yield* quiet.follow(), "detached");
      resolveAgentTools(DEFAULT_SERVER_SETTINGS, chat, testConnection);
      list(1);
      assert.strictEqual(yield* quiet.follow(), "current");
      // Nor does a cached list from before the last one.
      noteListedTools([], { generation: 2, at: -1 });
      assert.strictEqual(yield* quiet.follow(), "current");
      // Nor is it anything to a conversation with Patchy off.
      resolveAgentTools(DEFAULT_SERVER_SETTINGS, offChat, testConnection);
      list(2, ...on);
      assert.strictEqual(yield* follower(offChat, { connected: true }).follow(), "current");
    }),
  );

  it.effect("a thread no session was ever set up for has nothing to follow", () =>
    Effect.gen(function* () {
      setConnectionGeneration(3);
      const fresh = follower(chat, { connected: true });
      assert.strictEqual(yield* fresh.follow(), "current");
      assert.strictEqual(fresh.detaches.length, 0);
    }),
  );
});
