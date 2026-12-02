// Patchy prototype: what waits on the person, for Today's Needs you and the count on the sidebar's
// Today row (the same list). A thread waits while its conversation would show the person something
// to answer (an assistant's conversation, one of its run threads, a Recent chat), read from the
// requests the conversation itself derives; a schedule waits while its newest run failed.
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@patchy-desktop/client-runtime/environment";
import type { EnvironmentThreadShell } from "@patchy-desktop/client-runtime/state/models";
import { Atom } from "effect/reactivity";

import { environmentThreadDetails, environmentThreadShells } from "~/state/threads";

import { useAllSchedules, useAssistants } from "./patchyAssistants";
import {
  type Answerable,
  answerableId,
  failedSchedules,
  firstAnswerable,
  mayWait,
} from "./patchyToday.logic";

export interface WaitingThread {
  readonly shell: EnvironmentThreadShell;
  readonly waiting: Answerable;
}

const sameWaiting = (a: ReadonlyArray<WaitingThread>, b: ReadonlyArray<WaitingThread>) =>
  a.length === b.length &&
  a.every(
    (entry, index) =>
      entry.shell === b[index]!.shell &&
      answerableId(entry.waiting) === answerableId(b[index]!.waiting),
  );

/**
 * Only threads whose shells say a request is open have their details read; the rest cost nothing.
 * Kept equal while nothing changed, so the sidebar doesn't redraw on every streamed event.
 */
const waitingThreadsAtom = (() => {
  let previous: ReadonlyArray<WaitingThread> = [];
  return Atom.make((get) => {
    const next = get(environmentThreadShells.quietThreadShellsAtom)
      .filter(mayWait)
      .flatMap((shell) => {
        const requests = get(
          environmentThreadDetails.pendingRequestsAtom(
            scopeThreadRef(shell.environmentId, shell.id),
          ),
        );
        const waiting = firstAnswerable(requests);
        return waiting === null ? [] : [{ shell, waiting }];
      })
      .toSorted((a, b) => b.shell.updatedAt.localeCompare(a.shell.updatedAt));
    if (sameWaiting(previous, next)) return previous;
    previous = next;
    return next;
  }).pipe(Atom.withLabel("patchy-needs-you-threads"));
})();

export function useWaitingThreads(): ReadonlyArray<WaitingThread> {
  return useAtomValue(waitingThreadsAtom);
}

/** Schedules whose newest run failed, of assistants that aren't archived (archive stops them). */
export function useFailedSchedules() {
  const schedules = useAllSchedules().data?.schedules ?? [];
  const { assistants } = useAssistants();
  const live = new Set(
    (assistants ?? [])
      .filter((assistant) => assistant.archivedAt === null)
      .map((assistant) => assistant.id),
  );
  return failedSchedules(schedules).filter((schedule) => live.has(schedule.assistantId));
}

export function useNeedsYouCount(): number {
  return useWaitingThreads().length + useFailedSchedules().length;
}
