// Patchy prototype: answers the UI's Patchy calls: the pushed status, patchy.listPatches, signing in
// and out (all PatchyAccount.ts), the assistants' calls (Assistants.ts), their schedules'
// (AssistantSchedules.ts) and the cards of what the default assistant proposes (AssistantProposals.ts). ws.ts spreads patchyRpcHandlers into the base's handlers. The tool list
// comes from Patchy MCP's find_patches, so using tools never waits on the `patchy` command.
import {
  type AnswerAssistantProposalInput,
  type AssistantFileRef,
  type AssistantPictureRef,
  type AssistantRef,
  type AssistantRunRef,
  type AssistantScheduleRef,
  type CreateAssistantInput,
  type CreateAssistantScheduleInput,
  type ListAssistantCardsInput,
  type ListAssistantProposalsInput,
  type ListAssistantRunsInput,
  type ListAssistantSchedulesInput,
  type RunAssistantScheduleNowInput,
  type UpdateAssistantScheduleInput,
  PATCHY_WS_METHODS,
  PatchyAssistantError,
  PatchySignInError,
  type SetAssistantReachInput,
  type UpdateAssistantInput,
  type WriteAssistantFileInput,
  type PatchyListPatchesInput,
  type PatchyStatus,
} from "@patchy-desktop/contracts/patchy";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ConnectionGrants } from "./ConnectionGrants.ts";
import * as AssistantProposals from "./AssistantProposals.ts";
import { STOPPED_BY_STOP } from "./AssistantProposals.ts";
import { oneAtATime, runThreadFor, settleCardReply } from "./AssistantRegistry.ts";
import * as Assistants from "./Assistants.ts";
import * as AssistantSchedules from "./AssistantSchedules.ts";
import * as PatchyAccount from "./PatchyAccount.ts";

/** A server built without the account (the base's own ws tests) answers as never signed in. */
const signedOut: PatchyStatus = {
  connected: false,
  state: "unavailable",
  signingIn: false,
  browserSignIn: false,
  problem: null,
  generation: 0,
  windowLogout: null,
  building: { state: "off", approval: null, account: null, stopped: null },
  person: null,
  email: null,
  company: null,
  instanceUrl: null,
  homeUrl: null,
  signInUrl: null,
  projectsFolder: null,
};

const withAccount = <A, E>(
  f: (account: PatchyAccount.PatchyAccount["Service"]) => Effect.Effect<A, E>,
  otherwise: Effect.Effect<A, E>,
) =>
  Effect.flatMap(
    Effect.serviceOption(PatchyAccount.PatchyAccount),
    Option.match({ onNone: () => otherwise, onSome: f }),
  );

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
    Effect.serviceOption(PatchyAccount.PatchyAccount),
    Effect.serviceOption(AssistantProposals.AssistantProposals),
    Effect.serviceOption(ConnectionGrants),
  ]),
  ([assistants, schedules, account, proposals, grants]) =>
    Layer.mergeAll(
      Option.match(grants, {
        onNone: () => Layer.empty,
        onSome: (service) => Layer.succeed(ConnectionGrants, service),
      }),
      Option.match(account, {
        onNone: () => Layer.empty,
        onSome: (service) => Layer.succeed(PatchyAccount.PatchyAccount, service),
      }),
      Option.match(assistants, {
        onNone: () => Layer.empty,
        onSome: (service) => Layer.succeed(Assistants.Assistants, service),
      }),
      Option.match(schedules, {
        onNone: () => Layer.empty,
        onSome: (service) => Layer.succeed(AssistantSchedules.AssistantSchedules, service),
      }),
      Option.match(proposals, {
        onNone: () => Layer.empty,
        onSome: (service) => Layer.succeed(AssistantProposals.AssistantProposals, service),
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

const useProposals =
  <I, A>(
    f: (
      proposals: AssistantProposals.AssistantProposals["Service"],
      input: I,
    ) => Effect.Effect<A, PatchyAssistantError>,
  ) =>
  (input: I) =>
    Effect.flatMap(
      Effect.serviceOption(AssistantProposals.AssistantProposals),
      Option.match({
        onNone: () => Effect.fail(unavailable),
        onSome: (proposals) => f(proposals, input),
      }),
    );

const withGrants = <A>(
  use: (grants: ConnectionGrants["Service"]) => Effect.Effect<A, PatchyAssistantError>,
) =>
  Effect.flatMap(
    Effect.serviceOption(ConnectionGrants),
    Option.match({
      onNone: () => Effect.fail(unavailable),
      onSome: use,
    }),
  );

type ScheduleRefInput = typeof AssistantScheduleRef.Type;
type RunRefInput = typeof AssistantRunRef.Type;

export const patchyRpcHandlers = {
  [M.patchySubscribeStatus]: (_input: {}) =>
    Stream.unwrap(
      withAccount(
        (account) => Effect.succeed(account.statusChanges),
        Effect.succeed(Stream.make(signedOut)),
      ),
    ),
  [M.patchyListPatches]: (input: PatchyListPatchesInput) =>
    withAccount(
      (account) => account.listPatches(input.refresh === true),
      Effect.succeed({ patches: [], error: null, generation: 0 }),
    ),
  [M.patchySignIn]: (input: { readonly remote?: boolean }) =>
    withAccount(
      (account) =>
        account
          .signIn(input.remote === true)
          .pipe(Effect.mapError((failed) => new PatchySignInError({ message: failed.message }))),
      Effect.fail(new PatchySignInError({ message: "Sign-in to Patchy isn't available here." })),
    ),
  [M.patchyCancelSignIn]: (input: { readonly attempt: number }) =>
    withAccount(
      (account) => Effect.as(account.cancelSignIn(input.attempt), {}),
      Effect.succeed({}),
    ),
  [M.patchyTakeWindowSignIn]: (input: { readonly attempt: number }) =>
    withAccount(
      (account) => Effect.map(account.takeWindowSignIn(input.attempt), (url) => ({ url })),
      Effect.succeed({ url: null }),
    ),
  [M.patchySignOut]: (_input: {}) =>
    withAccount(
      (account) => Effect.map(account.signOut, (cleaned) => ({ cleaned })),
      Effect.succeed({ cleaned: true }),
    ),
  [M.patchyWindowLoggedOut]: (input: { readonly id: string; readonly confirmed: boolean }) =>
    withAccount(
      (account) => Effect.as(account.windowLoggedOut(input.id, input.confirmed), {}),
      Effect.succeed({}),
    ),
  [M.patchySetUpBuilding]: (_input: {}) =>
    withAccount((account) => Effect.as(account.setUpBuilding, {}), Effect.succeed({})),
  [M.patchyCancelBuildingSetup]: (_input: {}) =>
    withAccount((account) => Effect.as(account.cancelBuildingSetup, {}), Effect.succeed({})),
  [M.patchyRecheckBuilding]: (_input: {}) =>
    withAccount((account) => account.recheckBuilding, Effect.succeed(signedOut.building)),
  [M.listAssistants]: use((a, _input: {}) =>
    Effect.map(a.list, (assistants) => ({ assistants, supportsPictures: true as const })),
  ),
  [M.readAssistantPicture]: use((a, input: AssistantPictureRef) => a.readPicture(input)),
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
  [M.getAssistantRunSteps]: useSchedules((s, input: RunRefInput) =>
    Effect.map(s.runSteps(input.id), (steps) => ({ steps })),
  ),
  [M.listRunThreads]: useSchedules((s, _input: {}) =>
    Effect.map(s.runThreads, (threads) => ({ threads })),
  ),
  [M.listAssistantProposals]: useProposals((p, input: ListAssistantProposalsInput) =>
    Effect.map(p.list(input), (proposals) => ({ proposals })),
  ),
  [M.listConnectionGrants]: () => withGrants((g) => g.list()),
  [M.removeConnectionGrant]: ({ id }: { id: string }) => withGrants((g) => g.remove(id)),
  [M.renewConnectionGrant]: (input: Parameters<ConnectionGrants["Service"]["renew"]>[0]) =>
    withGrants((g) => g.renew(input)),
  [M.answerConnectionAccess]: useProposals((p, input: AnswerAssistantProposalInput) =>
    p.answer(input, true),
  ),
  [M.answerAssistantProposal]: useProposals((p, input: AnswerAssistantProposalInput) =>
    p.answer(input),
  ),
  // A server without schedules (the base's own ws tests) answers once and stays quiet.
  [M.patchySubscribeActivity]: (_input: {}) =>
    Stream.unwrap(
      Effect.map(
        Effect.serviceOption(AssistantSchedules.AssistantSchedules),
        Option.match({ onNone: () => Stream.make(0), onSome: (schedules) => schedules.changes }),
      ),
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
 * Each client command: a message to a run thread is refused; one to a stale conversation detaches it
 * first (PatchyFollow.ts); an assistant's conversation takes messages one at a time, marks a replied
 * card once accepted, and a message or Stop there closes a waiting proposal. Hook: ws.ts.
 */
export const patchyDispatch =
  (command: { readonly type: string; readonly threadId?: string }) =>
  <A, E, R>(dispatch: Effect.Effect<A, E, R>): Effect.Effect<A, E | RunThreadMessageRefused, R> => {
    if (command.type !== "message.dispatch" || command.threadId === undefined) {
      const stoppedIn =
        (command.type === "thread.stop" || command.type === "run.interrupt") &&
        command.threadId !== undefined
          ? command.threadId
          : undefined;
      return stoppedIn === undefined
        ? oneAtATime(command)(dispatch)
        : oneAtATime(command)(dispatch).pipe(
            Effect.tap(() =>
              Effect.flatMap(
                Effect.serviceOption(AssistantProposals.AssistantProposals),
                Option.match({
                  onNone: () => Effect.void,
                  onSome: (proposals) => proposals.closeWaiting(stoppedIn, STOPPED_BY_STOP),
                }),
              ),
            ),
          );
    }
    const threadId = command.threadId;
    if (runThreadFor(threadId) !== undefined) {
      return Effect.fail(new RunThreadMessageRefused({ threadId }));
    }
    // A conversation loaded before a sign-in, sign-out or ending follows it from this message.
    const follow = Effect.flatMap(
      Effect.serviceOption(Assistants.Assistants),
      Option.match({
        onNone: () => Effect.void,
        onSome: (assistants) => Effect.asVoid(assistants.followConnection(threadId)),
      }),
    );
    // The person may be about to build: a newer CLI release is fetched (it returns at once).
    const freshen = Effect.flatMap(
      Effect.serviceOption(PatchyAccount.PatchyAccount),
      Option.match({ onNone: () => Effect.void, onSome: (account) => account.freshenBuilding }),
    );
    // A reply to a card it carries is marked only once the base has accepted it.
    const messageId = "messageId" in command ? String(command.messageId) : null;
    const said = "text" in command ? String(command.text) : "";
    const replaced = Effect.flatMap(
      Effect.serviceOption(AssistantProposals.AssistantProposals),
      Option.match({
        onNone: () => Effect.void,
        onSome: (proposals) => proposals.replaceWaiting(threadId, said),
      }),
    );
    const settled = dispatch.pipe(
      Effect.onExit((exit) =>
        Effect.andThen(
          messageId === null ? Effect.void : settleCardReply(messageId, Exit.isSuccess(exit)),
          Exit.isSuccess(exit) ? replaced : Effect.void,
        ),
      ),
    );
    return Effect.andThen(Effect.andThen(freshen, follow), oneAtATime(command)(settled));
  };
