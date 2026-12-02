// Patchy prototype: what waits on the person, for Today's Needs you and the count on the sidebar's
// Today row. A thread waits while it holds an approval or a question (an assistant's conversation,
// one of its hidden run threads, or a Recent chat), shown one request at a time as its own
// conversation shows them; a schedule waits while its newest run failed or gave up.
import type { EnvironmentThreadShell } from "@patchy-desktop/client-runtime/state/models";
import type { Assistant, AssistantRun } from "@patchy-desktop/contracts";

import { useQuietThreadShells } from "~/state/entities";

import { isWaiting, useAssistantRuns, useAssistants } from "./patchyAssistants";
import { failedRuns } from "./patchyToday.logic";

export function useWaitingThreads(): ReadonlyArray<EnvironmentThreadShell> {
  return useQuietThreadShells()
    .filter(isWaiting)
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Failed runs of assistants that aren't archived (Run again is refused while archived). */
export function useFailedRuns(): ReadonlyArray<AssistantRun> {
  const runs = useAssistantRuns().data?.runs ?? [];
  const { assistants } = useAssistants();
  const live = new Set(
    (assistants ?? [])
      .filter((assistant: Assistant) => assistant.archivedAt === null)
      .map((assistant) => assistant.id),
  );
  return failedRuns(runs).filter((run) => live.has(run.assistantId));
}

export function useNeedsYouCount(): number {
  return useWaitingThreads().length + useFailedRuns().length;
}
