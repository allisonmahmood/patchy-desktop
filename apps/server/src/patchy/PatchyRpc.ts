// Patchy prototype: answers the UI's Patchy calls: patchy.status, patchy.listPatches, the
// assistants' calls (Assistants.ts) and their schedules' (AssistantSchedules.ts). ws.ts spreads
// patchyRpcHandlers into the base's handlers.
// The list comes from the signed-in `patchy` CLI, run with the environment applyPatchyEnvironment set.
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off effectFnOpportunity:off -- one short CLI call with a wall-clock cache
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import {
  type AssistantFileRef,
  type AssistantRef,
  type AssistantRunRef,
  type AssistantScheduleRef,
  type CreateAssistantInput,
  type CreateAssistantScheduleInput,
  type ListAssistantCardsInput,
  type ListAssistantRunsInput,
  type ListAssistantSchedulesInput,
  type RunAssistantScheduleNowInput,
  type UpdateAssistantScheduleInput,
  PATCHY_WS_METHODS,
  PatchyAssistantError,
  type SetAssistantReachInput,
  type UpdateAssistantInput,
  type WriteAssistantFileInput,
  type PatchyListPatchesInput,
  type PatchyPatch,
  type PatchyPatchList,
  type PatchyStatus,
} from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { oneAtATime, runThreadFor } from "./AssistantRegistry.ts";
import * as Assistants from "./Assistants.ts";
import * as AssistantSchedules from "./AssistantSchedules.ts";
import { patchyProjectsFolder, readPatchyConnection } from "./PatchyConnection.ts";
import { readablePatchName } from "./PatchyProjects.ts";

export const patchyStatus = Effect.sync((): PatchyStatus => {
  const connection = readPatchyConnection();
  return {
    connected: connection !== undefined,
    person: connection?.person.name ?? null,
    email: connection?.person.email ?? null,
    company: connection?.person.company ?? null,
    instanceUrl: connection?.instanceUrl ?? null,
    homeUrl: connection?.homeUrl ?? null,
    signInUrl: connection === undefined ? null : (connection.devSignInUrl ?? connection.homeUrl),
    projectsFolder: connection === undefined ? null : patchyProjectsFolder(),
  };
});

const CliPatch = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  address: Schema.String,
  tier: Schema.Number,
  description: Schema.NullOr(Schema.String),
  owner: Schema.Struct({ name: Schema.String }),
  state: Schema.String,
});
const decodeCliList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ patches: Schema.Array(CliPatch) })),
);

// The client caches and refreshes the list itself; this only joins calls that land together.
const CACHE_MS = 2_000;
let cache: { readonly at: number; readonly list: PatchyPatchList } | undefined;

const runPatchyList = (binDir: string) =>
  Effect.callback<string, string>((resume) => {
    const child = NodeChildProcess.execFile(
      NodePath.join(binDir, "patchy"),
      ["list", "--json"],
      { env: process.env, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        resume(
          error === null
            ? Effect.succeed(stdout)
            : Effect.fail(`patchy list failed: ${error.message.split("\n")[0] ?? "unknown error"}`),
        );
      },
    );
    return Effect.sync(() => child.kill());
  });

export const patchyListPatches = (input: PatchyListPatchesInput) =>
  Effect.gen(function* () {
    const connection = readPatchyConnection();
    if (connection === undefined) return { patches: [], error: null } satisfies PatchyPatchList;
    if (input.refresh !== true && cache !== undefined && Date.now() - cache.at < CACHE_MS) {
      return cache.list;
    }
    const result = yield* runPatchyList(connection.cli.binDir).pipe(
      Effect.map((stdout) =>
        Option.match(decodeCliList(stdout), {
          onNone: (): PatchyPatchList => ({
            patches: cache?.list.patches ?? [],
            error: "Patchy's patch list could not be read.",
          }),
          onSome: ({ patches }): PatchyPatchList => ({
            patches: patches
              .filter((patch) => patch.state === "live")
              .map((patch): PatchyPatch => ({
                id: patch.id,
                name: patch.name,
                title: readablePatchName(patch.name),
                address: patch.address,
                tier: patch.tier,
                description: patch.description ?? "",
                owner: patch.owner.name,
              })),
            error: null,
          }),
        }),
      ),
      Effect.catch((message) =>
        Effect.succeed<PatchyPatchList>({ patches: cache?.list.patches ?? [], error: message }),
      ),
    );
    if (result.error === null) cache = { at: Date.now(), list: result };
    return result;
  });

const M = PATCHY_WS_METHODS;
type AssistantRefInput = typeof AssistantRef.Type;
type AssistantFileRefInput = typeof AssistantFileRef.Type;

/**
 * The server-lifetime services Patchy's handlers use, captured once and provided to each
 * connection's handler layer, as ws.ts does for the base's own. Optional, so a server built
 * without them (the base's own ws tests) still serves everything else.
 */
export const patchyRpcServices = Effect.map(
  Effect.all([
    Effect.serviceOption(Assistants.Assistants),
    Effect.serviceOption(AssistantSchedules.AssistantSchedules),
  ]),
  ([assistants, schedules]) =>
    Layer.mergeAll(
      Option.match(assistants, {
        onNone: () => Layer.empty,
        onSome: (service) => Layer.succeed(Assistants.Assistants, service),
      }),
      Option.match(schedules, {
        onNone: () => Layer.empty,
        onSome: (service) => Layer.succeed(AssistantSchedules.AssistantSchedules, service),
      }),
    ),
);

const unavailable = new PatchyAssistantError({
  reason: "failed",
  message: "Assistants aren't running on this server.",
});

/**
 * Every Patchy RPC's handler, for the base's handler table (ws.ts). The assistants service comes
 * from each connection's layer (patchyRpcServices).
 */
const use =
  <I, A>(
    f: (
      assistants: Assistants.Assistants["Service"],
      input: I,
    ) => Effect.Effect<A, PatchyAssistantError>,
  ) =>
  (input: I) =>
    Effect.flatMap(
      Effect.serviceOption(Assistants.Assistants),
      Option.match({
        onNone: () => Effect.fail(unavailable),
        onSome: (assistants) => f(assistants, input),
      }),
    );

const useSchedules =
  <I, A>(
    f: (
      schedules: AssistantSchedules.AssistantSchedules["Service"],
      input: I,
    ) => Effect.Effect<A, PatchyAssistantError>,
  ) =>
  (input: I) =>
    Effect.flatMap(
      Effect.serviceOption(AssistantSchedules.AssistantSchedules),
      Option.match({
        onNone: () => Effect.fail(unavailable),
        onSome: (schedules) => f(schedules, input),
      }),
    );

type ScheduleRefInput = typeof AssistantScheduleRef.Type;
type RunRefInput = typeof AssistantRunRef.Type;

export const patchyRpcHandlers = {
  [M.patchyStatus]: (_input: {}) => patchyStatus,
  [M.patchyListPatches]: (input: PatchyListPatchesInput) => patchyListPatches(input),
  [M.listAssistants]: use((a, _input: {}) => Effect.map(a.list, (assistants) => ({ assistants }))),
  [M.getAssistant]: use((a, input: AssistantRefInput) => a.get(input.id)),
  [M.createAssistant]: use((a, input: CreateAssistantInput) => a.create(input)),
  [M.updateAssistant]: use((a, input: UpdateAssistantInput) => a.update(input)),
  [M.archiveAssistant]: use((a, input: AssistantRefInput) => a.archive(input.id)),
  [M.restoreAssistant]: use((a, input: AssistantRefInput) => a.restore(input.id)),
  [M.deleteAssistant]: use((a, input: AssistantRefInput) => Effect.as(a.remove(input.id), {})),
  [M.readAssistantFile]: use((a, input: AssistantFileRefInput) => a.readFile(input.id, input.file)),
  [M.writeAssistantFile]: use((a, input: WriteAssistantFileInput) => a.writeFile(input)),
  [M.listAssistantSkills]: use((a, input: AssistantRefInput) =>
    Effect.map(a.listSkills(input.id), (skills) => ({ skills })),
  ),
  [M.getAssistantReach]: use((a, input: AssistantRefInput) => a.getReach(input.id)),
  [M.setAssistantReach]: use((a, input: SetAssistantReachInput) => a.setReach(input)),
  [M.startAssistantFresh]: use((a, input: AssistantRefInput) => a.startFresh(input.id)),
  [M.cancelAssistantFreshStart]: use((a, input: AssistantRefInput) => a.cancelFreshStart(input.id)),
  [M.listAssistantResets]: use((a, input: AssistantRefInput) =>
    Effect.map(a.listResets(input.id), (resets) => ({ resets })),
  ),
  [M.listAssistantSchedules]: useSchedules((s, input: ListAssistantSchedulesInput) =>
    s.list(input.assistantId),
  ),
  [M.createAssistantSchedule]: useSchedules((s, input: CreateAssistantScheduleInput) =>
    s.create(input),
  ),
  [M.updateAssistantSchedule]: useSchedules((s, input: UpdateAssistantScheduleInput) =>
    s.update(input),
  ),
  [M.pauseAssistantSchedule]: useSchedules((s, input: ScheduleRefInput) => s.pause(input.id)),
  [M.resumeAssistantSchedule]: useSchedules((s, input: ScheduleRefInput) => s.resume(input.id)),
  [M.deleteAssistantSchedule]: useSchedules((s, input: ScheduleRefInput) =>
    Effect.as(s.remove(input.id), {}),
  ),
  [M.runAssistantScheduleNow]: useSchedules((s, input: RunAssistantScheduleNowInput) =>
    s.runNow(input.id, input),
  ),
  [M.listAssistantRuns]: useSchedules((s, input: ListAssistantRunsInput) => s.listRuns(input)),
  [M.cancelAssistantRun]: useSchedules((s, input: RunRefInput) => s.cancelRun(input.id)),
  [M.listAssistantCards]: useSchedules((s, input: ListAssistantCardsInput) =>
    Effect.map(s.listCards(input), (cards) => ({ cards })),
  ),
  [M.acknowledgeAssistantCard]: useSchedules((s, input: RunRefInput) =>
    s.acknowledgeCard(input.id),
  ),
  [M.getAssistantCardReplyContext]: useSchedules((s, input: RunRefInput) =>
    Effect.map(s.cardReplyContext(input.id), (text) => ({ text })),
  ),
  [M.listRunThreads]: useSchedules((s, _input: {}) =>
    Effect.map(s.runThreads, (threads) => ({ threads })),
  ),
};

/**
 * A message a person sends to a schedule's run thread, a new turn or a steer, in any mode: refused,
 * with why, before it is accepted.
 */
export class RunThreadMessageRefused extends Schema.TaggedError<RunThreadMessageRefused>()(
  "RunThreadMessageRefused",
  { threadId: Schema.String },
) {
  override get message(): string {
    return "This is a scheduled run's own conversation, so nothing typed here reaches it. Answer its question or approval where it asks, or cancel the run; to talk to the assistant, use its own conversation.";
  }
}

/**
 * Each command a client sends: a message to a schedule's run thread is refused; messages to an
 * assistant's conversation go one at a time (`oneAtATime`, AssistantRegistry.ts); everything else
 * dispatches as it would. Hook: ws.ts, around the dispatch of each command a client sends.
 */
export const patchyDispatch =
  (command: { readonly type: string; readonly threadId?: string }) =>
  <A, E, R>(dispatch: Effect.Effect<A, E, R>): Effect.Effect<A, E | RunThreadMessageRefused, R> =>
    command.type === "message.dispatch" &&
    command.threadId !== undefined &&
    runThreadFor(command.threadId) !== undefined
      ? Effect.fail(new RunThreadMessageRefused({ threadId: command.threadId }))
      : oneAtATime(command)(dispatch);
