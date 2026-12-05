import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";
import { afterEach } from "vite-plus/test";

import { testConnection } from "./Patchy.testkit.ts";
import { resolveAgentTools, routeNow } from "./PatchyAgentTools.ts";
import { followConnection } from "./PatchyFollow.ts";
import { boundGeneration, clearResolvedThreads, setConnectionGeneration } from "./PatchyReach.ts";

afterEach(() => {
  clearResolvedThreads();
  setConnectionGeneration(0);
});

const chat = { id: "chat", projectId: null };

/** Follows `chat`, counting each one-step detach it asks of the base; `busy` refuses them. */
const follower = (busy = false) => {
  const detaches: Array<string> = [];
  return {
    detaches,
    follow: () =>
      followConnection({
        threadId: chat.id,
        detach: busy
          ? Effect.fail("busy" as const)
          : Effect.sync(() => void detaches.push(chat.id)),
      }),
  };
};

describe("a conversation follows the Patchy connection", () => {
  it.effect("one opened before sign-in is detached in one step, and rebinds only at setup", () =>
    Effect.gen(function* () {
      // Its session was set up signed out: no Patchy.
      resolveAgentTools(DEFAULT_SERVER_SETTINGS, chat, undefined);
      const quiet = follower();
      assert.strictEqual(yield* quiet.follow(), "current");
      setConnectionGeneration(1);
      // A live check (a late call from the old session) reads the route; it records nothing.
      assert.strictEqual(routeNow(DEFAULT_SERVER_SETTINGS, chat, testConnection), "native");
      assert.strictEqual(boundGeneration(chat.id), 0);
      assert.strictEqual(yield* quiet.follow(), "detached");
      assert.deepStrictEqual(quiet.detaches, ["chat"]);
      // Its next session is set up as the connection now; then there is nothing to follow.
      resolveAgentTools(DEFAULT_SERVER_SETTINGS, chat, testConnection);
      assert.strictEqual(boundGeneration(chat.id), 1);
      assert.strictEqual(yield* quiet.follow(), "current");
      assert.strictEqual(quiet.detaches.length, 1);
    }),
  );

  it.effect("one that had Patchy loses it after sign-out; a busy one waits for a quiet turn", () =>
    Effect.gen(function* () {
      setConnectionGeneration(1);
      resolveAgentTools(DEFAULT_SERVER_SETTINGS, chat, testConnection);
      setConnectionGeneration(2);
      assert.strictEqual(yield* follower(true).follow(), "busy");
      // Refused, it stays bound to the sign-in it was set up as, and is tried again.
      assert.strictEqual(boundGeneration(chat.id), 1);
      const quiet = follower();
      assert.strictEqual(yield* quiet.follow(), "detached");
      assert.deepStrictEqual(quiet.detaches, ["chat"]);
    }),
  );

  it.effect("a thread no session was ever set up for has nothing to follow", () =>
    Effect.gen(function* () {
      setConnectionGeneration(3);
      const fresh = follower();
      assert.strictEqual(yield* fresh.follow(), "current");
      assert.strictEqual(fresh.detaches.length, 0);
    }),
  );
});
