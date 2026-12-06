// Patchy prototype: what waits on the person, for Today's Needs you and the sidebar's Today count. A
// thread waits while its conversation would show the person something to answer (read from the
// requests the conversation itself derives); a schedule while its newest run failed; a proposal's
// card until Create or Not now.
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@patchy-desktop/client-runtime/environment";
import type { EnvironmentThreadShell } from "@patchy-desktop/client-runtime/state/models";
import { Atom } from "effect/reactivity";

import { environmentThreadDetails, environmentThreadShells } from "~/state/threads";

import { useAllSchedules, useAssistants } from "./patchyAssistants";
import { useWaitingProposals } from "./patchyProposals";
import {
  type Answerable,
  answerableKey,
  failedSchedules,
  firstAnswerable,
  mayWait,
  keepWaiting,
} from "./patchyToday.logic";

export interface WaitingThread {
  readonly shell: EnvironmentThreadShell;
  readonly waiting: Answerable;
  /** What its card shows (`answerableKey`): a change to any of it is a new card. */
  readonly key: string;
}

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
        return waiting === null ? [] : [{ shell, waiting, key: answerableKey(waiting) }];
      })
      .toSorted((a, b) => b.shell.updatedAt.localeCompare(a.shell.updatedAt));
    previous = keepWaiting(previous, next);
    return previous;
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
  return useWaitingThreads().length + useFailedSchedules().length + useWaitingProposals().length;
}
