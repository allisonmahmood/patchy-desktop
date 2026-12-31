// Patchy's data on the iPad and phone: the connection, patches, assistants, schedules, runs and
// proposals of every connected computer. The rules that turn them into what a screen shows are
// shared with the web client (client-runtime/patchy). Each list is asked again on a pushed change
// or when the app comes back to the front, never on a timer.
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@patchy-desktop/client-runtime/environment";
import { createComputerLists, type Hosted } from "@patchy-desktop/client-runtime/patchy/computers";
import {
  type Answerable,
  answerableKey,
  type Clock,
  failedSchedules,
  firstAnswerable,
  keepWaiting,
  mayWait,
} from "@patchy-desktop/client-runtime/patchy/today";
import type { EnvironmentThreadShell } from "@patchy-desktop/client-runtime/state/models";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@patchy-desktop/client-runtime/state/runtime";
import { isThreadWorking } from "@patchy-desktop/client-runtime/state/thread-inbox";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import {
  type Assistant,
  isPatchyAddress,
  type PatchyPatch,
} from "@patchy-desktop/contracts/patchy";
import { WS_METHODS } from "@patchy-desktop/contracts/rpc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Option from "effect/Option";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { onAppStateChange } from "../platform/deviceSignals.ts";
import { environmentCatalog } from "../state/environments.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { environmentSession } from "../state/server.ts";
import { connectedEnvironmentIdsAtom } from "../state/threadList.ts";
import { environmentThreadDetails, environmentThreadShells } from "../state/threads.ts";

export type { Hosted };

const enabledEnvironmentsAtom = Atom.make((get) =>
  [...get(environmentCatalog.catalogValueAtom).entries.values()].map((entry) => ({
    environmentId: entry.target.environmentId,
    isEnabled: entry.enabled,
  })),
);

export const { readableComputers, computerRows } = createComputerLists(
  { connectedEnvironmentIdsAtom, environmentsAtom: enabledEnvironmentsAtom },
  environmentSession.sessionStateAtom,
);

/** Moves each time the app comes back to the front: a schedule may have fired while it was away. */
const returnsAtom = Atom.make((get) => {
  get.addFinalizer(
    onAppStateChange((state) => {
      if (state === "active") {
        get.setSelf(Option.getOrElse(get.self<number>(), () => 0) + 1);
      }
    }),
  );
  return 0;
});

const activitySubscription = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "nitro:patchy:activity",
  tag: WS_METHODS.patchySubscribeActivity,
});

export const changedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const activity = AsyncResult.getOrElse(
      get(activitySubscription({ environmentId, input: {} })),
      () => -1,
    );
    return `${activity}:${get(returnsAtom)}`;
  }),
);

const threadActivityAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const refs = get(environmentThreadShells.environmentThreadRefsAtom(environmentId));
    const busy = refs.filter((ref) => {
      const shell = get(environmentThreadShells.quietThreadShellAtom(ref));
      return shell !== null && (isThreadWorking(shell) || mayWait(shell));
    }).length;
    return `${refs.length}:${busy}`;
  }),
);

const patchyStatusSubscription = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "nitro:patchy:status",
  tag: WS_METHODS.patchySubscribeStatus,
});

const statusAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    AsyncResult.getOrElse(get(patchyStatusSubscription({ environmentId, input: {} })), () => null),
  ),
);

const patchesQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "nitro:patchy:patches",
  tag: WS_METHODS.patchyListPatches,
  staleTimeMs: 10_000,
  refreshTrigger: ({ environmentId }) =>
    // A thread that stops working may have published a patch.
    Atom.make((get) =>
      [
        get(statusAtom(environmentId))?.generation ?? -1,
        get(returnsAtom),
        get(threadActivityAtom(environmentId)),
      ].join(":"),
    ),
});

interface PatchyHost {
  readonly environmentId: EnvironmentId;
  readonly instanceUrl: string;
  readonly homeUrl: string | null;
  readonly signInUrl: string | null;
  /** Whose tools these are, which their pins are kept under. */
  readonly account: string;
}

/**
 * The computer whose Patchy account this app's tools come from: the first connected one that is
 * signed in. One company at a time, since every page shares the app's one Patchy sign-in. While no
 * computer answers it stays the last one: its tools are on Cloud and still open.
 */
export const patchyHostAtom = Atom.make((get): PatchyHost | null => {
  const computers = get(readableComputers);
  if (computers.length === 0) return Option.getOrNull(get.self<PatchyHost | null>());
  for (const environmentId of computers) {
    const status = get(statusAtom(environmentId));
    if (status?.connected === true && status.instanceUrl !== null) {
      const { instanceUrl, homeUrl, signInUrl } = status;
      const account = JSON.stringify([instanceUrl, status.company, status.email ?? status.person]);
      return { environmentId, instanceUrl, homeUrl, signInUrl, account };
    }
  }
  return null;
});

/** Whether a computer can build patches now, and where they live on it. */
export const buildingAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(statusAtom(environmentId))?.building ?? null),
);
export const patchProjectsFolder = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(statusAtom(environmentId))?.projectsFolder ?? null;

/** What the Tools section says when it has no tools to list. */
export const toolsStateAtom = Atom.make((get): "ready" | "signedOut" | "ended" | "unknown" => {
  if (get(patchyHostAtom) !== null) return "ready";
  const states = get(readableComputers).map((id) => get(statusAtom(id))?.state);
  if (states.includes("ended")) return "ended";
  return states.includes("signedOut") ? "signedOut" : "unknown";
});

const NO_PATCHES: ReadonlyArray<PatchyPatch> = [];

/** The company's patches, only while they were read as the connection the status has now. */
export const patchesAtom = Atom.make((get): ReadonlyArray<PatchyPatch> => {
  const host = get(patchyHostAtom);
  if (host === null) return NO_PATCHES;
  const { environmentId } = host;
  const list = AsyncResult.getOrElse(get(patchesQuery({ environmentId, input: {} })), () => null);
  return list !== null && list.generation === get(statusAtom(environmentId))?.generation
    ? list.patches
    : NO_PATCHES;
});

/** Patches with tools for agents. The rest are pages. */
export const toolPatchesAtom = Atom.map(patchesAtom, (patches) =>
  patches.filter((patch) => patch.tier >= 2),
);

/** The patch an address belongs to: the longest patch address it starts with. */
export function patchForAddress(
  patches: ReadonlyArray<PatchyPatch>,
  url: string,
): PatchyPatch | null {
  const address = url.split(/[?#]/, 1)[0]!;
  let best: PatchyPatch | null = null;
  for (const patch of patches) {
    if (address !== patch.address && !address.startsWith(`${patch.address}/`)) continue;
    if (best === null || patch.address.length > best.address.length) best = patch;
  }
  return best;
}

/** Whether a link is a page on the connected Patchy, so it opens in the app. */
export const isPatchyPage = (url: string, host: PatchyHost | null) =>
  isPatchyAddress(url, host?.instanceUrl ?? null);

const assistantsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "nitro:patchy:assistants",
  tag: WS_METHODS.listAssistants,
  staleTimeMs: 5_000,
  refreshTrigger: ({ environmentId }) =>
    Atom.make(
      (get) => `${get(threadActivityAtom(environmentId))}:${get(changedAtom(environmentId))}`,
    ),
});

export const assistantsAtom = computerRows(
  (environmentId) => assistantsQuery({ environmentId, input: {} }),
  (data) => data.assistants,
  { keepOffline: true },
);

export const liveAssistantsAtom = Atom.map(assistantsAtom, (assistants) =>
  assistants.filter((assistant) => assistant.archivedAt === null),
);

const pictureQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "nitro:patchy:assistant-picture",
  tag: WS_METHODS.readAssistantPicture,
  staleTimeMs: Infinity,
  refreshTrigger: () => returnsAtom,
  isFinal: (picture) => picture !== null,
});

/** An assistant's picture as a data URI, or null while it loads or when it has none. */
export const assistantPictureAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const assistant = get(assistantsAtom).find((entry) => assistantKey(entry) === key);
    if (assistant === undefined || !assistant.avatar?.startsWith("png:")) return null;
    const { environmentId, id, avatar } = assistant;
    const picture = AsyncResult.getOrElse(
      get(pictureQuery({ environmentId, input: { id, avatar } })),
      () => null,
    );
    return picture === null ? null : `data:image/png;base64,${picture.png}`;
  }),
);

export const assistantKey = (assistant: Pick<Hosted<Assistant>, "environmentId" | "id">) =>
  `${assistant.environmentId}:${assistant.id}`;

export const assistantFileQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "nitro:patchy:assistant-file",
  tag: WS_METHODS.readAssistantFile,
  staleTimeMs: 2_000,
  refreshTrigger: ({ environmentId }) => changedAtom(environmentId),
});
export const writeAssistantFile = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "nitro:patchy:write-assistant-file",
  tag: WS_METHODS.writeAssistantFile,
});
export const assistantReachQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "nitro:patchy:assistant-reach",
  tag: WS_METHODS.getAssistantReach,
  staleTimeMs: 2_000,
  refreshTrigger: ({ environmentId }) => changedAtom(environmentId),
});
export const setAssistantReach = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "nitro:patchy:set-assistant-reach",
  tag: WS_METHODS.setAssistantReach,
});

export const schedulesQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "nitro:patchy:schedules",
  tag: WS_METHODS.listAssistantSchedules,
  staleTimeMs: 5_000,
  refreshTrigger: ({ environmentId }) => changedAtom(environmentId),
});
const runsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "nitro:patchy:runs",
  tag: WS_METHODS.listAssistantRuns,
  staleTimeMs: 5_000,
  refreshTrigger: ({ environmentId }) => changedAtom(environmentId),
});
const proposalsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "nitro:patchy:proposals",
  tag: WS_METHODS.listAssistantProposals,
  staleTimeMs: 5_000,
  refreshTrigger: ({ environmentId }) => changedAtom(environmentId),
});
const runThreadsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "nitro:patchy:run-threads",
  tag: WS_METHODS.listRunThreads,
  staleTimeMs: 5_000,
  refreshTrigger: ({ environmentId }) => threadActivityAtom(environmentId),
});

export const schedulesAtom = computerRows(
  (environmentId) => schedulesQuery({ environmentId, input: {} }),
  (data) => data.schedules,
);
export const activeRunsAtom = computerRows(
  (environmentId) => runsQuery({ environmentId, input: { active: true } }),
  (data) => data.runs,
);
export const runsSinceAtom = Atom.family((since: string) =>
  computerRows(
    (environmentId) => runsQuery({ environmentId, input: { since } }),
    (data) => data.runs,
  ),
);
export const assistantRunsAtom = (environmentId: EnvironmentId, assistantId: Assistant["id"]) =>
  runsQuery({ environmentId, input: { assistantId } });
export const waitingProposalsAtom = computerRows(
  (environmentId) => proposalsQuery({ environmentId, input: { waiting: true, messages: true } }),
  (data) => data.proposals,
);
const runThreadsAtom = computerRows(
  (environmentId) => runThreadsQuery({ environmentId, input: {} }),
  (data) => data.threads,
  { keepOffline: true },
);

export const assistantSkillsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "nitro:patchy:assistant-skills",
  tag: WS_METHODS.listAssistantSkills,
  staleTimeMs: 5_000,
});

export const recheckBuilding = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "nitro:patchy:recheck-building",
  tag: WS_METHODS.patchyRecheckBuilding,
});

export const answerAssistantProposal = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "nitro:patchy:answer-assistant-proposal",
  tag: WS_METHODS.answerAssistantProposal,
});
export const answerConnectionAccess = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "nitro:patchy:answer-connection-access",
  tag: WS_METHODS.answerConnectionAccess,
});
export const runScheduleNow = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "nitro:patchy:run-schedule-now",
  tag: WS_METHODS.runAssistantScheduleNow,
});
export const createSchedule = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "nitro:patchy:create-schedule",
  tag: WS_METHODS.createAssistantSchedule,
});
export const updateSchedule = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "nitro:patchy:update-schedule",
  tag: WS_METHODS.updateAssistantSchedule,
});
export const deleteSchedule = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "nitro:patchy:delete-schedule",
  tag: WS_METHODS.deleteAssistantSchedule,
});
export const pauseSchedule = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "nitro:patchy:pause-schedule",
  tag: WS_METHODS.pauseAssistantSchedule,
});
export const resumeSchedule = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "nitro:patchy:resume-schedule",
  tag: WS_METHODS.resumeAssistantSchedule,
});
export const cancelRun = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "nitro:patchy:cancel-run",
  tag: WS_METHODS.cancelAssistantRun,
});

export interface WaitingThread {
  readonly shell: EnvironmentThreadShell;
  readonly waiting: Answerable;
  /** What its card shows: a change to any of it is a new card. */
  readonly key: string;
}

export const waitingThreadsAtom = (() => {
  let previous: ReadonlyArray<WaitingThread> = [];
  return Atom.make((get) => {
    const online = get(readableComputers);
    const next = get(environmentThreadShells.quietThreadShellsAtom)
      .filter((shell) => mayWait(shell) && online.includes(shell.environmentId))
      .flatMap((shell) => {
        const waiting = firstAnswerable(
          get(
            environmentThreadDetails.pendingRequestsAtom(
              scopeThreadRef(shell.environmentId, shell.id),
            ),
          ),
        );
        return waiting === null ? [] : [{ shell, waiting, key: answerableKey(waiting) }];
      })
      .sort((a, b) => b.shell.updatedAt.localeCompare(a.shell.updatedAt));
    previous = keepWaiting(previous, next);
    return previous;
  });
})();

/** Schedules whose newest run failed, of assistants that aren't archived. */
export const failedSchedulesAtom = Atom.make((get) => {
  const live = new Set(get(liveAssistantsAtom).map(assistantKey));
  return failedSchedules(get(schedulesAtom)).filter((schedule) =>
    live.has(`${schedule.environmentId}:${schedule.assistantId}`),
  );
});

export const needsYouCountAtom = Atom.make(
  (get) =>
    get(waitingThreadsAtom).length +
    get(failedSchedulesAtom).length +
    get(waitingProposalsAtom).length,
);

/** Who a thread belongs to: an assistant, by its conversation or one of its runs, else nobody. */
export const threadOwnerAtom = Atom.family((key: string) =>
  Atom.make((get): Hosted<Assistant> | null => {
    const run = get(runThreadsAtom).find(
      (entry) => `${entry.environmentId}:${entry.threadId}` === key,
    );
    return (
      get(assistantsAtom).find((entry) =>
        run === undefined
          ? `${entry.environmentId}:${entry.threadId}` === key
          : entry.environmentId === run.environmentId && entry.id === run.assistantId,
      ) ?? null
    );
  }),
);

/** The assistant whose own conversation this is. */
export const conversationAssistantAtom = Atom.family((key: string) =>
  Atom.make(
    (get) =>
      get(assistantsAtom).find((entry) => `${entry.environmentId}:${entry.threadId}` === key) ??
      null,
  ),
);

const RECENT_LIMIT = 30;

/** Threads that aren't chats of their own: an assistant's conversation, or a schedule's run. */
export const assistantThreadsAtom = Atom.make(
  (get): ReadonlySet<string> =>
    new Set([
      ...get(assistantsAtom).map((entry) => `${entry.environmentId}:${entry.threadId}`),
      ...get(runThreadsAtom).map((entry) => `${entry.environmentId}:${entry.threadId}`),
    ]),
);

/** Independent chats, newest first. */
export const recentThreadsAtom = Atom.make((get) => {
  const hidden = get(assistantThreadsAtom);
  return get(environmentThreadShells.quietThreadShellsAtom)
    .filter(
      (shell) => shell.archivedAt === null && !hidden.has(`${shell.environmentId}:${shell.id}`),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, RECENT_LIMIT);
});

/** Times read in the person's own locale. */
export const CLOCK: Clock = {};

const scheduleZoneAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      AsyncResult.getOrElse(get(schedulesQuery({ environmentId, input: {} })), () => null)
        ?.timeZone,
  ),
);

/** The clock a computer's schedules run by, which may be in another zone than this device. */
export function useScheduleClock(environmentId: EnvironmentId): Clock {
  const timeZone = useAtomValue(scheduleZoneAtom(environmentId));
  return timeZone === undefined ? CLOCK : { ...CLOCK, timeZone };
}

/** Whether a computer answers now, so an empty list from it means there is nothing. */
export const useReadable = (environmentId: EnvironmentId) =>
  useAtomValue(readableComputers, (computers) => computers.includes(environmentId));

/** A schedule's run, whose thread takes no messages: its assistant's conversation does. */
export const isRunThreadAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    get(runThreadsAtom).some((entry) => `${entry.environmentId}:${entry.threadId}` === key),
  ),
);

export const useDefaultAssistant = () =>
  useAtomValue(
    liveAssistantsAtom,
    (assistants) => assistants.find((assistant) => assistant.isDefault) ?? assistants[0] ?? null,
  );
