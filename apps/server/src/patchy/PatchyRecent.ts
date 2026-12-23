// Patchy prototype: Recent tidies itself through the base's own settling (PATCHY.md). Before the base
// settles a quiet chat, `keptInRecent` keeps it while anything still needs it or runs in it. Hook:
// it replaces the terminal check in ThreadSettlementService.ts's sweep; service modules are imported
// as types only, so that module doesn't load ours.
import type { ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import type { ScheduledTask } from "@patchy-desktop/contracts/scheduledTask";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as TerminalManager from "../terminal/Manager.ts";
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

/**
 * What Recent reads beyond the base's own rules (PatchyRecentReads.ts), provided where the server
 * runs the sweep. Where it isn't (the base's own settlement tests), there is nothing more to keep.
 */
export class RecentReads extends Context.Service<
  RecentReads,
  {
    /**
     * The thread waits on the person (the shell's own summary, secret and link cards included), has
     * a queued run, a provider command or monitor still running, or a terminal with a live process.
     */
    readonly busy: (
      threadId: ThreadId,
    ) => Effect.Effect<boolean, ProjectionStore.ProjectionStoreV2Error>;
  }
>()("patchy-desktop/patchy/PatchyRecent/RecentReads") {}

/**
 * Whether the base's auto-settle must leave a thread: an assistant's or schedule-bound thread, one
 * whose terminal the base itself counts as busy, or one `RecentReads` says is busy. A read that
 * fails keeps it.
 */
export const keptInRecent = Effect.fn("PatchyRecent.keptInRecent")(function* (
  thread: { readonly id: ThreadId },
  terminals: Pick<TerminalManager.TerminalManager["Service"], "hasActiveSubprocess">,
) {
  if (assistantForThread(thread.id) !== undefined || scheduleBound.has(thread.id)) return true;
  if (yield* terminals.hasActiveSubprocess({ threadId: thread.id })) return true;
  const reads = yield* Effect.serviceOption(RecentReads);
  return Option.isSome(reads) && (yield* reads.value.busy(thread.id));
});
