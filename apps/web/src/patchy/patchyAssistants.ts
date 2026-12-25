// Patchy prototype: assistants, their files, reach, fresh starts, schedules, runs and cards, for the
// screens outside developer mode, from the computer that owns each assistant (patchyAssistants.ts,
// patchySchedules.ts in contracts). Each is asked again on a pushed change (a thread added, a run
// starting or ending, the server's activity), on focus or on a screen's refresh; never on a timer.
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@patchy-desktop/client-runtime/state/runtime";
import { isThreadWorking } from "@patchy-desktop/client-runtime/state/thread-inbox";
import { persistQuery } from "@patchy-desktop/client-runtime/state/query-persistence";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type { ScopedThreadRef } from "@patchy-desktop/contracts/environment";
import {
  type Assistant,
  AssistantList,
  type AssistantPicture,
  AssistantPictureKey,
} from "@patchy-desktop/contracts/patchy";
import { WS_METHODS } from "@patchy-desktop/contracts/rpc";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { usePrimarySettings } from "~/hooks/useSettings";
import { useAtomValue } from "@effect/atom-react";
import { computerRows, type Hosted } from "./patchyComputers";
import { useEnvironmentQuery, useEnvironmentQueryData } from "~/state/query";
import { environmentThreadShells } from "~/state/threads";

import { useDeveloperMode } from "./patchyState";
import { readIsRunThread, useWithoutRunThreads } from "./patchyRunThreads";
import { type Clock, mayWait } from "@patchy-desktop/client-runtime/patchy/today";

// Streaming ticks and activity on other computers must not invalidate this computer's data.
const runActivity = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const refs = get(environmentThreadShells.environmentThreadRefsAtom(environmentId));
    return refs.filter((ref) => {
      const shell = get(environmentThreadShells.quietThreadShellAtom(ref));
      return shell !== null && (isThreadWorking(shell) || mayWait(shell));
    }).length;
  }),
);

export const assistantsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistants",
  tag: WS_METHODS.listAssistants,
  // Keep the index alongside cached thread shells. Files, permissions and memory stay on the host.
  persistence: persistQuery(AssistantList),
  staleTimeMs: 5_000,
  refreshTrigger: ({ environmentId }) =>
    Atom.make(
      (get) =>
        `${get(environmentThreadShells.environmentThreadRefsAtom(environmentId)).length}:${get(runActivity(environmentId))}:${get(changedOrFocus(environmentId))}`,
    ),
});

/** Where an assistant's conversation started fresh; a reset is listed once its run starts. */
export const assistantResetsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistant-resets",
  tag: WS_METHODS.listAssistantResets,
  staleTimeMs: 5_000,
  refreshTrigger: ({ environmentId }) => runActivity(environmentId),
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
export const changedOrFocus = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const activity = AsyncResult.getOrElse(
      get(activitySubscription({ environmentId, input: {} })),
      () => -1,
    );
    return `${activity}:${get(windowFocus)}`;
  }),
);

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
  refreshTrigger: ({ environmentId }) => changedOrFocus(environmentId),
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
  refreshTrigger: ({ environmentId }) =>
    Atom.make((get) => `${get(runActivity(environmentId))}:${get(changedOrFocus(environmentId))}`),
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

/** A host-specific query for mutations and drafts. An unavailable target never falls back to local. */
export function useAssistants(environmentId: EnvironmentId | null) {
  const query = useEnvironmentQuery(
    environmentId === null ? null : assistantsQuery({ environmentId, input: {} }),
  );
  return {
    assistants: query.data?.assistants ?? null,
    supportsPictures: query.data?.supportsPictures === true,
    refreshing: query.isPending,
    refresh: query.refresh,
    error: query.error,
  };
}

export const allAssistants = computerRows(
  (environmentId) => assistantsQuery({ environmentId, input: {} }),
  (data) => data.assistants,
);
export const sidebarAssistants = computerRows(
  (environmentId) => assistantsQuery({ environmentId, input: {} }),
  (data) => data.assistants,
  { keepOffline: true },
);

// The sidebar index includes offline hosts. Only the key is persisted. Share one in-memory
// thumbnail across every visible mark, including mentions and cards that only know the id.
const isPictureKey = Schema.is(AssistantPictureKey);
const pictureKeys = Atom.make((get) => {
  const keys = new Map<string, string>();
  for (const { environmentId, id, avatar } of get(sidebarAssistants)) {
    if (isPictureKey(avatar)) keys.set(`${environmentId}:${id}`, avatar);
  }
  return keys;
});
const pictureQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistant-picture",
  tag: WS_METHODS.readAssistantPicture,
  staleTimeMs: Infinity,
  // A positive answer is immutable. Retry failed reads on focus without polling each picture.
  refreshTrigger: () => windowFocus,
  isFinal: (picture) => picture !== null,
});

const pictureUrls = new WeakMap<AssistantPicture, string>();

export function useAssistantPicture(environmentId: EnvironmentId | null, id: string) {
  const avatar = useAtomValue(pictureKeys, (keys) =>
    environmentId === null ? undefined : keys.get(`${environmentId}:${id}`),
  );
  const picture = useEnvironmentQueryData(
    environmentId !== null && avatar
      ? pictureQuery({ environmentId, input: { id, avatar } })
      : null,
  );
  if (!picture) return null;
  let url = pictureUrls.get(picture);
  if (!url) {
    url = `data:image/png;base64,${picture.png}`;
    pictureUrls.set(picture, url);
  }
  return url;
}

const schedules = computerRows(
  (environmentId) => assistantSchedulesQuery({ environmentId, input: {} }),
  (data) => data.schedules,
);
const runsSince = Atom.family((since: string) =>
  computerRows(
    (environmentId) => assistantRunsQuery({ environmentId, input: { since } }),
    (data) => data.runs,
  ),
);
const activeRuns = computerRows(
  (environmentId) => assistantRunsQuery({ environmentId, input: { active: true } }),
  (data) => data.runs,
);

export function useAllAssistants() {
  return useAtomValue(allAssistants);
}
export function useAllSchedules() {
  return useAtomValue(schedules);
}
export function useRunsSince(since: string) {
  return useAtomValue(runsSince(since));
}
export function useActiveRuns() {
  return useAtomValue(activeRuns);
}

export function useConversationAssistant(
  environmentId: EnvironmentId,
  threadId: string | null,
): Hosted<Assistant> | null {
  const { assistants } = useAssistants(threadId === null ? null : environmentId);
  const assistant =
    threadId === null ? undefined : assistants?.find((entry) => entry.threadId === threadId);
  return assistant ? { ...assistant, environmentId } : null;
}

/** Whether a thread belongs to an assistant, so it can't move to another computer. */
export const readStaysHere = (thread: ScopedThreadRef) =>
  readIsRunThread(thread) ||
  appAtomRegistry
    .get(sidebarAssistants)
    .some((a) => a.environmentId === thread.environmentId && a.threadId === thread.threadId);

/**
 * Threads for Recent: outside developer mode, neither schedules' run threads nor assistants'
 * conversations, which the sidebar lists under Assistants.
 */
export function useRecentThreads<T extends { readonly environmentId: string; readonly id: string }>(
  threads: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const developerMode = useDeveloperMode();
  const assistants = useAtomValue(sidebarAssistants);
  const withoutRuns = useWithoutRunThreads(threads);
  if (developerMode || assistants.length === 0) return withoutRuns;
  const conversations = new Set(
    assistants.map((assistant) => `${assistant.environmentId}:${assistant.threadId}`),
  );
  return withoutRuns.filter((thread) => !conversations.has(`${thread.environmentId}:${thread.id}`));
}

/** How the screens write times: as the app's timestamp setting says (12-hour, 24-hour or the locale's). */
export function usePatchyClock(): Clock {
  const format = usePrimarySettings((settings) => settings.timestampFormat);
  return format === "locale" ? {} : { hour12: format === "12-hour" };
}
