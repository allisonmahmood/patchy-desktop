import { assert, describe, it } from "@effect/vitest";
import type { ThreadToolOverrides } from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";
import { afterEach } from "vite-plus/test";

import { followConnection } from "./PatchyFollow.ts";
import { clearResolvedThreads, decideRoute, setConnectionGeneration } from "./PatchyReach.ts";

afterEach(() => {
  clearResolvedThreads();
  setConnectionGeneration(0);
});

/** A thread's stored overrides and every set the follow-up dispatched, in order. */
const thread = (stored: ThreadToolOverrides | undefined, busy = false) => {
  const sets: Array<ThreadToolOverrides> = [];
  return {
    sets,
    follow: (id: string) =>
      followConnection({
        threadId: id,
        overrides: Effect.succeed(stored),
        dispatch: (toolOverrides) =>
          busy ? Effect.fail("busy" as const) : Effect.sync(() => void sets.push(toolOverrides)),
      }),
  };
};

describe("a conversation follows the Patchy connection", () => {
  it.effect("one opened before sign-in is detached before its next message, then left alone", () =>
    Effect.gen(function* () {
      // Its session resolved while signed out: no Patchy.
      decideRoute({ id: "chat" }, "none", true, false);
      const chat = thread({ mcpServers: { docs: true } });
      assert.strictEqual(yield* chat.follow("chat"), "current");
      setConnectionGeneration(1);
      assert.strictEqual(yield* chat.follow("chat"), "detached");
      // Flipped, which is how the base detaches it, then set back exactly.
      assert.deepStrictEqual(chat.sets, [
        { mcpServers: { docs: true, patchy: false } },
        { mcpServers: { docs: true } },
      ]);
      assert.strictEqual(yield* chat.follow("chat"), "current");
      assert.strictEqual(chat.sets.length, 2);
    }),
  );

  it.effect(
    "one that had Patchy loses it after sign-out, and a busy one waits for a quiet turn",
    () =>
      Effect.gen(function* () {
        setConnectionGeneration(1);
        decideRoute({ id: "chat" }, "native", true, true);
        setConnectionGeneration(2);
        const busy = thread(undefined, true);
        assert.strictEqual(yield* busy.follow("chat"), "busy");
        const quiet = thread(undefined);
        assert.strictEqual(yield* quiet.follow("chat"), "detached");
        assert.deepStrictEqual(quiet.sets, [{ mcpServers: { patchy: false } }, {}]);
      }),
  );

  it.effect("a thread no session ever resolved for has nothing to follow", () =>
    Effect.gen(function* () {
      setConnectionGeneration(3);
      const fresh = thread(undefined);
      assert.strictEqual(yield* fresh.follow("never-opened"), "current");
      assert.strictEqual(fresh.sets.length, 0);
    }),
  );
});
