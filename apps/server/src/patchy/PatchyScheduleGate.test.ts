// The base's own scheduling tools never go around the person's Allow: an assistant's family can't
// use them, no agent changes a task an assistant owns, and an ordinary chat schedules as before.
import { CommandId, ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { scheduledTaskIdForCommand } from "../scheduledTasks/ScheduledTaskService.ts";
import {
  canSuggestPrompt,
  clearAssistants,
  clearRunThreads,
  setAssistants,
  setRunThreads,
} from "./AssistantRegistry.ts";
import {
  FROM_AN_ASSISTANT,
  OWNED_BY_AN_ASSISTANT,
  patchyScheduleGate,
} from "./PatchyScheduleGate.ts";

const withAssistant = <A, E>(use: Effect.Effect<A, E>) =>
  Effect.sync(() => {
    setAssistants(1, [
      {
        id: "assistant-wren",
        isDefault: true,
        threadId: "thread-wren",
        scopes: [],
        connections: {},
        context: "",
      },
    ]);
    setRunThreads(1, [
      {
        threadId: "thread-wren-run",
        assistantId: "assistant-wren",
        scheduleId: "schedule-1",
        instructions: "",
      },
    ]);
  }).pipe(
    Effect.andThen(use),
    Effect.ensuring(
      Effect.sync(() => {
        clearAssistants();
        clearRunThreads();
      }),
    ),
  );

it.effect("offers a next prompt in the assistant conversation but never on its scheduled run", () =>
  withAssistant(
    Effect.sync(() => {
      const thread = (id: string) => ({
        id: ThreadId.make(id),
        lineage: {
          rootThreadId: ThreadId.make(id),
          parentThreadId: null,
          relationshipToParent: null,
        },
      });
      assert.isTrue(canSuggestPrompt(thread("thread-wren")));
      assert.isFalse(canSuggestPrompt(thread("thread-wren-run")));
    }),
  ),
);

const refusal = (effect: Effect.Effect<void, { readonly message: string }>) =>
  Effect.match(effect, { onSuccess: () => null, onFailure: (error) => error.message });

describe("the base's scheduling tools", () => {
  it.effect(
    "refuse an assistant's conversation, its run threads and its workers; an ordinary chat schedules",
    () =>
      withAssistant(
        Effect.gen(function* () {
          for (const caller of [
            { id: "thread-wren" },
            { id: "thread-wren-run" },
            { id: "thread-worker", lineage: { parentThreadId: "thread-wren" } },
          ]) {
            assert.equal(yield* refusal(patchyScheduleGate(caller)), FROM_AN_ASSISTANT);
            assert.equal(
              yield* refusal(patchyScheduleGate(caller, "scheduled-task:someone-else")),
              FROM_AN_ASSISTANT,
            );
          }
          assert.isNull(yield* refusal(patchyScheduleGate({ id: "thread-chat" })));
          assert.isNull(
            yield* refusal(
              patchyScheduleGate({ id: "thread-chat" }, "scheduled-task:someone-else"),
            ),
          );
          assert.isNull(yield* refusal(patchyScheduleGate(undefined)));
        }),
      ),
  );

  it.effect("let no agent change or delete a task an assistant's schedule owns", () =>
    withAssistant(
      Effect.gen(function* () {
        const owned = scheduledTaskIdForCommand(CommandId.make("patchy-schedule:schedule-1"));
        assert.equal(
          yield* refusal(patchyScheduleGate({ id: "thread-chat" }, owned)),
          OWNED_BY_AN_ASSISTANT,
        );
        assert.equal(yield* refusal(patchyScheduleGate(undefined, owned)), OWNED_BY_AN_ASSISTANT);
      }),
    ),
  );
});
