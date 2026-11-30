// Patchy prototype: Recent tidies itself through the base's own settling (PATCHY.md). Whatever the
// base decides, these never settle: an assistant's conversation or run thread, a thread the base's
// own scheduled tasks are bound to, and one with a queued run. Hook: the sweep in
// ThreadSettlementService.ts; no service imports here, so that module doesn't load ours.
import type { ScheduledTask } from "@patchy-desktop/contracts";

import { assistantForThread } from "./AssistantRegistry.ts";

let scheduleBound: ReadonlySet<string> = new Set();

/**
 * The threads the base's scheduled tasks are bound to (a `continue` or `fresh_session` task; a
 * `new_thread` one binds none), from each task list. The schedules service reads it before the
 * base's first settling sweep and follows it after.
 */
export function setScheduleBoundThreads(
  tasks: ReadonlyArray<Pick<ScheduledTask, "threadId">>,
): void {
  scheduleBound = new Set(tasks.flatMap((task) => (task.threadId === null ? [] : [task.threadId])));
}

/** Whether the base's auto-settle must leave this thread where it is. */
export function keptInRecent(thread: { readonly id: string; readonly status: string }): boolean {
  return (
    assistantForThread(thread.id) !== undefined ||
    scheduleBound.has(thread.id) ||
    thread.status === "queued"
  );
}
