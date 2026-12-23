// Patchy prototype: the reads behind `RecentReads` (PatchyRecent.ts), from the base's projections and
// terminals. Hook: server.ts gives the settling worker `withProjections` in place of the projections.
import type { ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { RecentReads } from "./PatchyRecent.ts";

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const terminals = yield* TerminalManager.TerminalManager;
  const busy = Effect.fn("RecentReads.busy")(function* (threadId: ThreadId) {
    const shell = yield* projections.getThreadShell(threadId);
    if (
      shell !== null &&
      (shell.pendingRuntimeRequest !== null || (shell.pendingBackgroundTasks?.length ?? 0) > 0)
    ) {
      return true;
    }
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["queued"],
    });
    if (runs.some((run) => run.status === "queued")) return true;
    // Every terminal, the ones the base would stop on settling included (its own check skips them).
    return (yield* terminals.listMetadata).some(
      (terminal) =>
        terminal.threadId === threadId &&
        terminal.status === "running" &&
        terminal.hasRunningSubprocess,
    );
  });
  return RecentReads.of({ busy });
});

export const layer = Layer.effect(RecentReads, make);

/** The base's projections and, beside them, Recent's reads over them. */
export const withProjections = layer.pipe(Layer.provideMerge(ProjectionStore.layer));
