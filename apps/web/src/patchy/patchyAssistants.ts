// Patchy prototype: assistants, their files, reach, fresh starts, schedules, runs and cards, for the
// screens outside developer mode, from the primary environment's server (patchyAssistants.ts,
// patchySchedules.ts in contracts). Each is asked again on a pushed change (a thread added, a run
// starting or ending, the server's activity), on focus or on a screen's refresh; never on a timer.
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@patchy-desktop/client-runtime/state/runtime";
import { isThreadWorking } from "@patchy-desktop/client-runtime/state/thread-inbox";
import { type Assistant, type EnvironmentId, WS_METHODS } from "@patchy-desktop/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "~/connection/runtime";
import { usePrimarySettings } from "~/hooks/useSettings";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { environmentThreadShells } from "~/state/threads";

import { useDeveloperMode } from "./patchyState";
import { useWithoutRunThreads } from "./patchyRunThreads";
import { type Clock, mayWait } from "./patchyToday.logic";

// Making an assistant makes its conversation, so the list is asked again when a thread is added.
const threadCount = Atom.make((get) => get(environmentThreadShells.threadShellsAtom).length);

// A run starting, ending or stopping to ask changes what Today shows, so runs are asked again then.
const runActivity = Atom.make((get) => {
  const shells = get(environmentThreadShells.threadShellsAtom);
  return shells.filter((shell) => isThreadWorking(shell) || mayWait(shell)).length;
});

// A message that started fresh uses the person's ask once its run starts, and a run that ends
// before starting gives it back, so the list (with `freshStartArmed`) is asked again then too.
const threadsOrRuns = Atom.make((get) => `${get(threadCount)}:${get(runActivity)}`);

export const assistantsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistants",
  tag: WS_METHODS.listAssistants,
  staleTimeMs: 5_000,
  refreshTrigger: () => threadsOrRuns,
});

/** Where an assistant's conversation started fresh; a reset is listed once its run starts. */
export const assistantResetsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistant-resets",
  tag: WS_METHODS.listAssistantResets,
  staleTimeMs: 5_000,
  refreshTrigger: () => runActivity,
});

// The window regaining focus counts too: a schedule may have fired while it was away.
const windowFocus = Atom.make((get) => {
  const onFocus = () => get.setSelf(get.self<number>().pipe(Option.getOrElse(() => 0)) + 1);
  window.addEventListener("focus", onFocus);
  get.addFinalizer(() => window.removeEventListener("focus", onFocus));
  return 0;
});

/** A number the server moves whenever a schedule, a run or a card changes, pushed on change. */
const activitySubscription = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:activity",
  tag: WS_METHODS.patchySubscribeActivity,
});

/** Asks again when the server says something changed (`patchy.subscribeActivity`) or on focus. */
export const changedOrFocus = (environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const activity = AsyncResult.getOrElse(
      get(activitySubscription({ environmentId, input: {} })),
      () => -1,
    );
    return `${activity}:${get(windowFocus)}`;
  });

export const assistantRunsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistant-runs",
  tag: WS_METHODS.listAssistantRuns,
  staleTimeMs: 5_000,
  refreshTrigger: ({ environmentId }) => changedOrFocus(environmentId),
});

export const assistantSchedulesQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistant-schedules",
  tag: WS_METHODS.listAssistantSchedules,
  staleTimeMs: 5_000,
  refreshTrigger: ({ environmentId }) => changedOrFocus(environmentId),
});

export const assistantCardsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistant-cards",
  tag: WS_METHODS.listAssistantCards,
  staleTimeMs: 5_000,
  refreshTrigger: ({ environmentId }) => changedOrFocus(environmentId),
});

/** What a run did; asked once per run shown (a card's View run). */
export const assistantRunStepsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistant-run-steps",
  tag: WS_METHODS.getAssistantRunSteps,
  staleTimeMs: 60_000,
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
export const createAssistantSchedule = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:create-assistant-schedule",
  tag: WS_METHODS.createAssistantSchedule,
});
export const updateAssistantSchedule = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:update-assistant-schedule",
  tag: WS_METHODS.updateAssistantSchedule,
});
export const pauseAssistantSchedule = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:pause-assistant-schedule",
  tag: WS_METHODS.pauseAssistantSchedule,
});
export const resumeAssistantSchedule = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:resume-assistant-schedule",
  tag: WS_METHODS.resumeAssistantSchedule,
});
export const deleteAssistantSchedule = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:delete-assistant-schedule",
  tag: WS_METHODS.deleteAssistantSchedule,
});
export const startAssistantFresh = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:start-assistant-fresh",
  tag: WS_METHODS.startAssistantFresh,
});
export const cancelAssistantFreshStart = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:cancel-assistant-fresh-start",
  tag: WS_METHODS.cancelAssistantFreshStart,
});
export const cancelAssistantRun = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:cancel-assistant-run",
  tag: WS_METHODS.cancelAssistantRun,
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

/** How the screens write times: as the app's timestamp setting says (12-hour, 24-hour or the locale's). */
export function usePatchyClock(): Clock {
  const format = usePrimarySettings((settings) => settings.timestampFormat);
  return format === "locale" ? {} : { hour12: format === "12-hour" };
}
