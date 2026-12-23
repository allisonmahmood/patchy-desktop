import type { OrchestrationV2Run } from "@patchy-desktop/contracts/orchestrationV2";
import type { ScheduledTask } from "@patchy-desktop/contracts/scheduledTask";
import * as Effect from "effect/Effect";

export const isAssistantTask = (id: string) => id.startsWith("scheduled-task:patchy-schedule:");

export const unsentRetry = (run: OrchestrationV2Run) =>
  run.status === "cancelled" &&
  run.startedAt === null &&
  (run.usageLimitContinuationOfRunId !== undefined || run.manualContinuationOfRunId !== undefined);

// A continuation keeps its original approval. Ignore message text and client-chosen id prefixes.
export const previousAttemptId = (run: OrchestrationV2Run) =>
  run.restartContinuationOfRunId ??
  run.usageLimitContinuationOfRunId ??
  run.manualContinuationOfRunId;

export const checkRevision = (id: string) => /^scheduled-task-message:check-(\d+):/.exec(id)?.[1];

export type GateResult =
  | { readonly action: "defer" | "skip" }
  | { readonly action: "fail"; readonly reason: string }
  | {
      readonly action: "wake";
      readonly prompt: string;
      readonly revision?: number;
      /** Commit a cursor only after the scheduler accepted the handoff. */
      readonly settle?: (accepted: boolean) => Effect.Effect<void>;
    };
export type CheckGate = (
  task: ScheduledTask,
  trigger: "manual" | "scheduled",
  occupied: boolean,
) => Effect.Effect<GateResult>;

/** One per scheduler. A missing owner may never turn an approved condition into a plain run. */
export function makeScheduleCheckGate() {
  let gate: CheckGate | undefined;
  return {
    // A queued occurrence must still identify the exact check that authorized it on restart.
    // The scheduler's receipt key and the trigger suffix used by history stay unchanged.
    messageKey: (fireKey: string, revision?: number) =>
      revision === undefined ? fireKey : `check-${revision}:${fireKey}`,
    install: (run: CheckGate | undefined) => {
      gate = run;
    },
    before: (
      task: ScheduledTask,
      trigger: "manual" | "scheduled" | "webhook",
      occupied = false,
    ) => {
      if (!isAssistantTask(task.id)) return Effect.undefined;
      if (!gate) return Effect.succeed({ action: "defer" } as const);
      if (trigger === "webhook" || task.gateScript !== undefined) {
        return Effect.succeed({ action: "skip" } as const);
      }
      return gate(task, trigger, occupied);
    },
  };
}
