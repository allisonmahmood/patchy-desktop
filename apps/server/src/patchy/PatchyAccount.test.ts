import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { adminsOf, makeAttempts } from "./PatchyAccount.ts";

describe("one sign-in attempt at a time", () => {
  it.effect("a newer start ends the older one, which can then neither commit nor clear it", () =>
    Effect.gen(function* () {
      const attempts = yield* makeAttempts;
      const first = yield* attempts.reserve;
      const waiting = yield* Effect.forkChild(Effect.never);
      assert.isTrue(yield* attempts.attach(first, waiting));
      const second = yield* attempts.reserve;
      // Starting again stopped the first one's listener fiber.
      assert.isTrue((yield* Fiber.await(waiting))._tag === "Failure");
      assert.isTrue(Option.isNone(yield* attempts.whileCurrent(first, Effect.succeed("first"))));
      yield* attempts.finish(first);
      assert.isTrue(yield* attempts.isCurrent(second));
      assert.deepStrictEqual(
        yield* attempts.whileCurrent(second, Effect.succeed("second")),
        Option.some("second"),
      );
    }),
  );

  it.effect("a cancel during discovery leaves the start nothing to attach to", () =>
    Effect.gen(function* () {
      const attempts = yield* makeAttempts;
      const id = yield* attempts.reserve;
      // A sign-out (or Close) lands while discovery is still running.
      yield* attempts.cancel;
      const listener = yield* Effect.forkChild(Effect.never);
      assert.isFalse(yield* attempts.attach(id, listener));
      assert.isTrue((yield* Fiber.await(listener))._tag === "Failure");
      assert.isFalse(yield* attempts.active);
    }),
  );

  it.effect("a commit in progress finishes before a cancel takes effect, never half-way", () =>
    Effect.gen(function* () {
      const attempts = yield* makeAttempts;
      const id = yield* attempts.reserve;
      const order: Array<string> = [];
      const commit = yield* Effect.forkChild(
        attempts.whileCurrent(
          id,
          Effect.sync(() => order.push("commit start")).pipe(
            Effect.andThen(Effect.yieldNow),
            Effect.andThen(Effect.sync(() => order.push("commit end"))),
          ),
        ),
      );
      yield* Effect.yieldNow;
      yield* attempts.cancel.pipe(Effect.tap(() => Effect.sync(() => order.push("cancelled"))));
      yield* Fiber.join(commit);
      assert.deepStrictEqual(order, ["commit start", "commit end", "cancelled"]);
    }),
  );
});

describe("Patchy's agent access refusal", () => {
  it("keeps the admins it names", () => {
    assert.strictEqual(
      adminsOf(
        "Agent access is off at Brightline Studio, so Patchy refuses every agent until an admin turns it on at http://x/settings/agent-access. Brightline Studio's admins are Allison Mahmood and Robin Chen; tell the person to ask one of them.",
      ),
      "Allison Mahmood and Robin Chen",
    );
    assert.strictEqual(
      adminsOf(
        "Agent access is off at Kit Room. Kit Room's admin is Ada Lovelace; tell the person to ask them.",
      ),
      "Ada Lovelace",
    );
    assert.isNull(adminsOf("Agent access is off at Kit Room. Tell the person."));
  });
});
