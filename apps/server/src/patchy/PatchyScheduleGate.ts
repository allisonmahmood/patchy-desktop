// Patchy prototype: the base's own scheduling tools never go around the person's Allow. An
// assistant's conversation, its run threads and work launched from them use no scheduling tool of
// the base's, and no agent changes or deletes a schedule an assistant owns. Ordinary chats keep the
// base's behaviour. Hook: OrchestratorMcpService.ts, in schedule, update and delete.
import { CommandId } from "@patchy-desktop/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@patchy-desktop/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import { scheduledTaskIdForCommand } from "../scheduledTasks/ScheduledTaskService.ts";
import { assistantForTools, type ThreadInFamily } from "./AssistantRegistry.ts";

/** Every base task an assistant's schedule owns has an id that starts so (AssistantSchedules.ts). */
const PATCHY_TASK_PREFIX = scheduledTaskIdForCommand(CommandId.make("patchy-schedule:"));

export const FROM_AN_ASSISTANT =
  "An assistant's schedules are the person's to allow. Call propose_schedule with when it runs and what one run does, from the assistant's own conversation; the person allows it on a card.";
export const OWNED_BY_AN_ASSISTANT =
  "That schedule belongs to an assistant, and only the person changes it, on the assistant's page under When it runs.";

/**
 * Refuses an agent's use of the base's scheduling tools when it comes from an assistant's family
 * (`caller`), or touches a task an assistant's schedule owns (`taskId`); passes anything else.
 */
export const patchyScheduleGate = (
  caller: ThreadInFamily | undefined,
  taskId?: string,
): Effect.Effect<void, OrchestratorMcpFailure> =>
  taskId !== undefined && taskId.startsWith(PATCHY_TASK_PREFIX)
    ? Effect.fail(
        new OrchestratorMcpFailure({ code: "invalid_request", message: OWNED_BY_AN_ASSISTANT }),
      )
    : assistantForTools(caller) !== undefined
      ? Effect.fail(
          new OrchestratorMcpFailure({ code: "invalid_request", message: FROM_AN_ASSISTANT }),
        )
      : Effect.void;
