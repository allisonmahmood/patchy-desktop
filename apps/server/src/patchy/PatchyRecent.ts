// Patchy prototype: Recent tidies itself through the base's own settling (PATCHY.md). Before the base
// settles a quiet chat, `keptInRecent` keeps it while anything still needs it or runs in it. Hook:
// it replaces the terminal check in ThreadSettlementService.ts's sweep; service modules are imported
// as types only, so that module doesn't load ours.
import type { ScheduledTask, ThreadId } from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";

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
 * A read that a stand-in service doesn't implement (the base's own test harnesses, which predate
 * these reads) counts as nothing to keep; any other failure still fails, and the chat is kept.
 */
const unlessUnimplemented = <A, E>(read: Effect.Effect<A, E>, nothing: A) =>
  read.pipe(
    Effect.catchDefect((defect) =>
      defect instanceof Error && defect.name === "UnimplementedError"
        ? Effect.succeed(nothing)
        : Effect.die(defect),
    ),
  );

/**
 * Whether the base's auto-settle must leave a thread: an assistant's or schedule-bound thread, one
 * the shell says waits on the person, one with a queued run, a running provider command or monitor,
 * or a terminal with a live process (one the base would stop on settling included).
 */
export const keptInRecent = Effect.fn("PatchyRecent.keptInRecent")(function* (
  thread: { readonly id: ThreadId },
  terminals: Pick<
    TerminalManager.TerminalManager["Service"],
    "hasActiveSubprocess" | "listMetadata"
  >,
  projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getThreadShell" | "getThreadRecords"
  >,
) {
  if (assistantForThread(thread.id) !== undefined || scheduleBound.has(thread.id)) return true;
  const shell = yield* unlessUnimplemented(projections.getThreadShell(thread.id), null);
  if (
    shell !== null &&
    (shell.pendingRuntimeRequest !== null || (shell.pendingBackgroundTasks?.length ?? 0) > 0)
  ) {
    return true;
  }
  const runs = yield* unlessUnimplemented(
    projections
      .getThreadRecords(thread.id, ["runs"], { runStatuses: ["queued"] })
      .pipe(Effect.map((records) => records.runs)),
    [],
  );
  if (runs.some((run) => run.status === "queued")) return true;
  if (yield* terminals.hasActiveSubprocess({ threadId: thread.id })) return true;
  return (yield* unlessUnimplemented(terminals.listMetadata, [])).some(
    (terminal) =>
      terminal.threadId === thread.id &&
      terminal.status === "running" &&
      terminal.hasRunningSubprocess,
  );
});
