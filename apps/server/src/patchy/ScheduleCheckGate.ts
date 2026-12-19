import type { ScheduledTask } from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";

export type GateResult =
  | { readonly action: "defer" | "skip" }
  | {
      readonly action: "wake";
      readonly prompt: string;
      /** Commit a cursor only after the scheduler accepted the handoff. */
      readonly sent?: Effect.Effect<void>;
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
    install: (run: CheckGate | undefined) => {
      gate = run;
    },
    before: (
      task: ScheduledTask,
      trigger: "manual" | "scheduled" | "webhook",
      occupied = false,
    ) => {
      if (!task.id.startsWith("scheduled-task:patchy-schedule:")) return Effect.undefined;
      if (!gate) return Effect.succeed({ action: "defer" } as const);
      if (trigger === "webhook" || task.gateScript !== undefined) {
        return Effect.succeed({ action: "skip" } as const);
      }
      return gate(task, trigger, occupied);
    },
  };
}
