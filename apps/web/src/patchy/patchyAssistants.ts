// Patchy prototype: assistants, their files, reach, schedules and runs, for the screens outside
// developer mode (Today, the sidebar, an assistant's conversation and its profile). Everything comes
// from the primary environment's server (packages/contracts/src/patchyAssistants.ts and
// patchySchedules.ts); the calls are declared there.
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@patchy-desktop/client-runtime/state/runtime";
import { isThreadWorking } from "@patchy-desktop/client-runtime/state/thread-inbox";
import { type Assistant, WS_METHODS } from "@patchy-desktop/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "~/connection/runtime";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { environmentThreadShells } from "~/state/threads";

import { useDeveloperMode } from "./patchyState";
import { useWithoutRunThreads } from "./patchyRunThreads";
import { mayWait } from "./patchyToday.logic";

// Making an assistant makes its conversation, so the list is asked again when a thread is added.
const threadCount = Atom.make((get) => get(environmentThreadShells.threadShellsAtom).length);

// A run starting, ending or stopping to ask changes what Today shows, so runs are asked again then.
const runActivity = Atom.make((get) => {
  const shells = get(environmentThreadShells.threadShellsAtom);
  return shells.filter((shell) => isThreadWorking(shell) || mayWait(shell)).length;
});

export const assistantsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistants",
  tag: WS_METHODS.listAssistants,
  staleTimeMs: 5_000,
  refreshTrigger: () => threadCount,
});

// The window regaining focus counts too: a schedule may have fired while it was away.
const windowFocus = Atom.make((get) => {
  const onFocus = () => get.setSelf(get.self<number>().pipe(Option.getOrElse(() => 0)) + 1);
  window.addEventListener("focus", onFocus);
  get.addFinalizer(() => window.removeEventListener("focus", onFocus));
  return 0;
});

// Runs and schedules are asked again on run activity, on focus and on a screen's refresh; never on
// a timer, so nothing ticks while the app sits idle.
const runsOrFocus = Atom.make((get) => `${get(runActivity)}:${get(windowFocus)}`);

export const assistantRunsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistant-runs",
  tag: WS_METHODS.listAssistantRuns,
  staleTimeMs: 5_000,
  refreshTrigger: () => runsOrFocus,
});

export const assistantSchedulesQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistant-schedules",
  tag: WS_METHODS.listAssistantSchedules,
  staleTimeMs: 5_000,
  refreshTrigger: () => runsOrFocus,
});

export const assistantFileQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistant-file",
  tag: WS_METHODS.readAssistantFile,
  staleTimeMs: 2_000,
});

export const assistantSkillsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistant-skills",
  tag: WS_METHODS.listAssistantSkills,
  staleTimeMs: 5_000,
});

export const assistantReachQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistant-reach",
  tag: WS_METHODS.getAssistantReach,
  staleTimeMs: 2_000,
  refreshTrigger: () => runActivity,
});

export const createAssistant = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:create-assistant",
  tag: WS_METHODS.createAssistant,
});
export const updateAssistant = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:update-assistant",
  tag: WS_METHODS.updateAssistant,
});
export const archiveAssistant = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:archive-assistant",
  tag: WS_METHODS.archiveAssistant,
});
export const restoreAssistant = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:restore-assistant",
  tag: WS_METHODS.restoreAssistant,
});
export const deleteAssistant = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:delete-assistant",
  tag: WS_METHODS.deleteAssistant,
});
export const writeAssistantFile = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:write-assistant-file",
  tag: WS_METHODS.writeAssistantFile,
});
export const setAssistantReach = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:set-assistant-reach",
  tag: WS_METHODS.setAssistantReach,
});
export const runAssistantScheduleNow = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:run-assistant-schedule-now",
  tag: WS_METHODS.runAssistantScheduleNow,
});

/** The assistants list and its refresh; `assistants` is null until it first loads. */
export function useAssistants() {
  const environmentId = usePrimaryEnvironmentId();
  const query = useEnvironmentQuery(
    environmentId === null ? null : assistantsQuery({ environmentId, input: {} }),
  );
  return { assistants: query.data?.assistants ?? null, refresh: query.refresh };
}

/** Every assistant's schedules, each with its newest run and its missed occurrences. */
export function useAllSchedules() {
  const environmentId = usePrimaryEnvironmentId();
  return useEnvironmentQuery(
    environmentId === null ? null : assistantSchedulesQuery({ environmentId, input: {} }),
  );
}

/** Every assistant's runs that started or ended since `since` (an ISO time), newest first. */
export function useRunsSince(since: string) {
  const environmentId = usePrimaryEnvironmentId();
  return useEnvironmentQuery(
    environmentId === null ? null : assistantRunsQuery({ environmentId, input: { since } }),
  );
}

/** The assistant whose conversation this thread is, if any; never one of its run threads. */
export function useConversationAssistant(threadId: string | null): Assistant | null {
  const { assistants } = useAssistants();
  if (threadId === null) return null;
  return assistants?.find((assistant) => assistant.threadId === threadId) ?? null;
}

/**
 * Threads for Recent: outside developer mode, neither schedules' run threads nor assistants'
 * conversations, which the sidebar lists under Assistants.
 */
export function useRecentThreads<T extends { readonly environmentId: string; readonly id: string }>(
  threads: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const developerMode = useDeveloperMode();
  const { assistants } = useAssistants();
  const withoutRuns = useWithoutRunThreads(threads);
  if (developerMode || assistants === null || assistants.length === 0) return withoutRuns;
  const conversations = new Set<string | null>(assistants.map((assistant) => assistant.threadId));
  return withoutRuns.filter((thread) => !conversations.has(thread.id));
}
