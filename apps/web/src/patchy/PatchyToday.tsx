// Patchy prototype: Today, home outside developer mode (NoProjectsHero renders it). Needs you is
// answered in place where it can be, else opened in one click (a waiting run also says when it gives
// up, with Cancel run); This morning shows today's reports, folds quiet runs and offers missed ones;
// Tools open full-window. A run's card in its conversation reuses `WaitingCard`.
import { scopeThreadRef } from "@patchy-desktop/client-runtime/environment";
import { useThreadShell } from "~/state/entities";
import { T, useGT } from "gt-react";
import { buildPendingUserInputAnswers } from "@patchy-desktop/client-runtime/state/pending-user-input";
import { squashAtomCommandFailure } from "@patchy-desktop/client-runtime/state/runtime";
import {
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
  userInputDraftKey,
} from "@patchy-desktop/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@patchy-desktop/contracts/auth";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type {
  Assistant,
  AssistantMissedRuns,
  AssistantProposal,
  AssistantRun,
  AssistantSchedule,
} from "@patchy-desktop/contracts/patchy";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, ClockIcon, PlayIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { ComposerPendingApprovalActions } from "~/components/chat/ComposerPendingApprovalActions";
import { TimelinePendingApprovalRow } from "~/components/chat/TimelinePendingApprovalRow";
import { TimelineRowCtx, type TimelineRowSharedState } from "~/components/chat/timelineRowContext";
import { useComposerDraftStore } from "~/composerDraftStore";
import { Button } from "~/components/ui/button";
import { SidebarInset } from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useTheme } from "~/hooks/useTheme";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { cn } from "~/lib/utils";
import { questionAttachmentDraftId, usePendingUserInputAnswers } from "~/questionAttachments";
import { useEnvironmentIdentities, usePrimaryEnvironmentId } from "~/state/environments";
import type { Hosted } from "./patchyComputers";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

import { useOpenThread } from "./openAssistant";
import { useOpenPatchyPage } from "./openPatchyPage";
import { usePatchIconAction } from "./PatchIconAction";
import { PatchyFirstOpen } from "./PatchyFirstOpen";
import {
  assistantSchedulesQuery,
  useActiveRuns,
  useAllAssistants,
  cancelAssistantRun,
  runAssistantScheduleNow,
  useAllSchedules,
  useAssistants,
  usePatchyClock,
  useRunsSince,
} from "./patchyAssistants";
import { AssistantMark, PatchMark } from "./PatchyMark";
import { type WaitingThread, useFailedSchedules, useWaitingThreads } from "./patchyNeedsYou";
import { ProposalCard } from "./PatchyProposalCard";
import { useWaitingProposals } from "./patchyProposals";
import { givesUpAt } from "@patchy-desktop/client-runtime/patchy/runCards";
import { useRunThreadList } from "./patchyRunThreads";
import { Count } from "./PatchySidebarAssistants";
import { usePatchyPatches, useToolComputer } from "./patchyState";
import {
  approvalShown,
  missedLine,
  morningRuns,
  nextMidnight,
  oneClickQuestion,
  shownDescription,
  startOfDay,
  timeOfDay,
} from "@patchy-desktop/client-runtime/patchy/today";

/**
 * The time Today reads its date and This morning's cutoff from: read again at the next local
 * midnight (one timer) and when the window regains focus on a new day, so an open Today turns over.
 */
function useToday(): Date {
  const [now, setNow] = useState(() => new Date());
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- the clock and the window's focus are outside React
  useEffect(() => {
    // Every firing reads the clock again, which re-arms the timer, even on the same day (a clock
    // set back fires it early). Focus reads it again only when the day has changed.
    const timer = window.setTimeout(
      () => setNow(new Date()),
      nextMidnight(now).getTime() - now.getTime() + 1_000,
    );
    const onFocus = () => {
      const fresh = new Date();
      if (startOfDay(fresh).getTime() !== startOfDay(now).getTime()) setNow(fresh);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [now]);
  return now;
}

export function PatchyToday() {
  const now = useToday();
  const primary = usePrimaryEnvironmentId();
  const { assistants } = useAssistants(primary);
  const computers = useEnvironmentIdentities();
  // A home that finished setup without naming its assistant (before Today, or without an agent).
  if (
    computers.length === 1 &&
    assistants !== null &&
    !assistants.some((assistant) => assistant.isDefault)
  ) {
    return <PatchyFirstOpen onDone={async () => true} />;
  }
  const today = now.toLocaleDateString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, "Today")}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex max-w-[980px] flex-col gap-7 px-4 pt-6 pb-10 sm:px-8">
            <h1 className="text-2xl font-bold tracking-tight text-foreground">{today}</h1>
            <NeedsYou />
            <ThisMorning since={startOfDay(now)} />
            <ToolTiles />
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}

function Section(props: {
  readonly title: string;
  readonly count?: number;
  readonly children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2.5">
      <h2 className="flex items-center gap-2 text-base font-bold text-foreground">
        {props.title}
        {props.count !== undefined && props.count > 0 ? <Count value={props.count} /> : null}
      </h2>
      {props.children}
    </section>
  );
}

/** Who a thread belongs to: an assistant (its conversation or a run thread), else the chat itself. */
function useWho() {
  const assistants = useAllAssistants();
  const runThreads = useRunThreadList();
  return (environmentId: EnvironmentId, threadId: string) => {
    const run = runThreads.find(
      (entry) => entry.environmentId === environmentId && entry.threadId === threadId,
    );
    return (
      assistants.find(
        (entry) =>
          entry.environmentId === environmentId &&
          (run ? entry.id === run.assistantId : entry.threadId === threadId),
      ) ?? null
    );
  };
}

function ProposalHead({
  assistant,
  proposal,
}: {
  assistant: Hosted<Assistant> | null;
  proposal: Hosted<AssistantProposal>;
}) {
  const thread = useThreadShell(scopeThreadRef(proposal.environmentId, proposal.threadId));
  return (
    <CardHead
      assistant={assistant}
      title={assistant?.name ?? thread?.title ?? ""}
      at={proposal.createdAt}
    />
  );
}

function NeedsYou() {
  const gt = useGT();
  const threads = useWaitingThreads();
  const failed = useFailedSchedules();
  const proposals = useWaitingProposals();
  const who = useWho();
  const active = useActiveRuns();
  const openOwnThread = useOpenThread();
  const count = threads.length + failed.length + proposals.length;
  return (
    <Section title={gt`Needs you`} count={count}>
      {count === 0 ? (
        <p className="flex items-center gap-2 rounded-xl border border-dashed border-border px-4 py-3.5 text-sm text-muted-foreground">
          <CheckIcon className="size-3.5" />
          <T>Nothing waits on you.</T>
        </p>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(270px,1fr))] gap-2.5">
          {proposals.map((proposal) => (
            // A proposal reads whole before its button, so it takes the row.
            <div
              key={`${proposal.environmentId}:${proposal.id}`}
              className="col-span-full flex min-w-0 flex-col gap-2"
            >
              <ProposalHead
                assistant={who(proposal.environmentId, proposal.threadId)}
                proposal={proposal}
              />
              <ProposalCard
                environmentId={proposal.environmentId}
                proposal={proposal}
                onOpen={() => openOwnThread(proposal.environmentId, proposal.threadId)}
              />
            </div>
          ))}
          {threads.map((entry) => (
            // Keyed by the request, so a request replaced by another gets a new card and closed menus.
            <WaitingCard
              key={`${entry.shell.environmentId}:${entry.shell.id}:${entry.key}`}
              entry={entry}
              assistant={who(entry.shell.environmentId, entry.shell.id)}
              run={
                active.find(
                  (run) =>
                    run.environmentId === entry.shell.environmentId &&
                    run.runThreadId === entry.shell.id,
                ) ?? null
              }
            />
          ))}
          {failed.map((schedule) => (
            <FailedRun
              key={`${schedule.environmentId}:${schedule.lastRun.id}`}
              schedule={schedule}
              run={schedule.lastRun}
              assistant={who(schedule.environmentId, schedule.lastRun.runThreadId)}
            />
          ))}
        </div>
      )}
    </Section>
  );
}

export function CardHead(props: {
  readonly assistant: Hosted<Assistant> | null;
  readonly title: string;
  readonly at: string | null;
}) {
  const clock = usePatchyClock();
  return (
    <div className="flex items-center gap-2 text-xs text-foreground">
      {props.assistant ? (
        <AssistantMark
          environmentId={props.assistant.environmentId}
          name={props.assistant.name}
          id={props.assistant.id}
          isDefault={props.assistant.isDefault}
          size={18}
        />
      ) : null}
      <b className="min-w-0 truncate font-semibold">{props.title}</b>
      {props.at ? (
        <span className="ms-auto shrink-0 text-xs text-muted-foreground">
          {timeOfDay(props.at, clock)}
        </span>
      ) : null}
    </div>
  );
}

export function Card(props: { readonly className?: string; readonly children: React.ReactNode }) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-card px-4 py-3.5 text-sm",
        props.className,
      )}
    >
      {props.children}
    </div>
  );
}

/**
 * One thing a thread waits on the person for, answered in place where it can be. A scheduled run's
 * (`run`) also says when it gives up and can be cancelled, here and on its card in the conversation.
 */
export function WaitingCard(props: {
  readonly entry: WaitingThread;
  readonly assistant: Hosted<Assistant> | null;
  readonly run: AssistantRun | null;
  /** Its head's title; the assistant's name, or the chat's title, by default. */
  readonly title?: string;
}) {
  const { shell, waiting } = props.entry;
  const title = props.title ?? props.assistant?.name ?? shell.title;
  // Once Cancel run is pressed, nothing on the card answers the request any more.
  const [cancelling, setCancelling] = useState(false);
  const stop = {
    stopping: cancelling || props.run?.status === "stopping",
    onCancelling: setCancelling,
  };
  return waiting.kind === "approval" ? (
    <WaitingApproval
      entry={props.entry}
      assistant={props.assistant}
      title={title}
      approval={waiting.approval}
      run={props.run}
      {...stop}
    />
  ) : (
    <WaitingQuestion
      entry={props.entry}
      assistant={props.assistant}
      title={title}
      input={waiting.input}
      run={props.run}
      {...stop}
    />
  );
}

/** Whether a waiting card's run is being stopped, and how its Cancel run says it has begun. */
interface RunStop {
  readonly stopping: boolean;
  readonly onCancelling: (cancelling: boolean) => void;
}

/** Stops a run as the person's own choice. */
export function CancelRunButton(props: {
  readonly environmentId: EnvironmentId;
  readonly runId: AssistantRun["id"];
  readonly stopping: boolean;
  readonly onCancelling: (cancelling: boolean) => void;
}) {
  const gt = useGT();
  const cancel = useAtomCommand(cancelAssistantRun, { reportFailure: false });
  return (
    <Button
      size="xs"
      variant="ghost"
      disabled={props.stopping}
      onClick={async () => {
        props.onCancelling(true);
        const result = await cancel({
          environmentId: props.environmentId,
          input: { id: props.runId },
        });
        if (result._tag === "Failure") {
          props.onCancelling(false);
          toastManager.add({ type: "error", title: gt`Couldn't cancel the run` });
        }
      }}
    >
      <T>Cancel run</T>
    </Button>
  );
}

/** A waiting run's time limit, and Cancel. */
export function RunWaitControls(
  props: { readonly environmentId: EnvironmentId; readonly run: AssistantRun } & RunStop,
) {
  const gt = useGT();
  const { run, stopping, environmentId } = props;
  const clock = usePatchyClock();
  const limit = givesUpAt(run);
  return (
    <>
      {limit === null ? null : (
        <span className="text-xs text-muted-foreground">
          {stopping ? gt`Stopping` : gt`Gives up at ${{ time: timeOfDay(limit, clock) }}`}
        </span>
      )}
      <CancelRunButton
        environmentId={environmentId}
        runId={run.id}
        stopping={stopping}
        onCancelling={props.onCancelling}
      />
    </>
  );
}

function WaitingApproval(
  props: {
    readonly entry: WaitingThread;
    readonly assistant: Hosted<Assistant> | null;
    readonly title: string;
    readonly approval: ThreadPendingApproval;
    readonly run: AssistantRun | null;
  } & RunStop,
) {
  const gt = useGT();
  const { approval } = props;
  const { shell } = props.entry;
  const canRespond = useEnvironmentScope(shell.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const openThread = useOpenThread();
  const [responding, setResponding] = useState(false);
  const { resolvedTheme } = useTheme();
  // The conversation's own row draws the request (its detail, a push's branch, hook files and
  // commands, the app asking, the reason, a safety check's note), so Today never shows less than
  // the conversation. It reads only these from its context; it gets no answer handler, so its own
  // inline answers stay hidden for the buttons below.
  const rowContext: Pick<
    TimelineRowSharedState,
    | "respondingRequestIds"
    | "canOperateThread"
    | "onRespondToApproval"
    | "resolvedTheme"
    | "activeThreadEnvironmentId"
  > = {
    respondingRequestIds: responding ? [approval.requestId] : [],
    canOperateThread: canRespond,
    onRespondToApproval: undefined,
    resolvedTheme,
    activeThreadEnvironmentId: shell.environmentId,
  };
  return (
    <Card>
      <CardHead assistant={props.assistant} title={props.title} at={approval.createdAt} />
      <TimelineRowCtx value={rowContext as TimelineRowSharedState}>
        <TimelinePendingApprovalRow approval={approval} />
      </TimelineRowCtx>
      <div className="flex flex-wrap items-center gap-2">
        {approval.responseCapability === "live" ? (
          <ComposerPendingApprovalActions
            environmentId={shell.environmentId}
            requestId={approval.requestId}
            isResponding={responding}
            canRespond
            // Not before the card shows what it approves, nor once the run is being stopped.
            disabled={!canRespond || !approvalShown(approval) || props.stopping}
            options={approval.options}
            onRespondToApproval={async (requestId, decision) => {
              if (responding) return;
              setResponding(true);
              const result = await respond({
                environmentId: shell.environmentId,
                input: { threadId: shell.id, requestId, decision },
              });
              setResponding(false);
              if (result._tag === "Failure") {
                toastManager.add({ type: "error", title: gt`Couldn't send your answer` });
              }
              return result;
            }}
          />
        ) : null}
        <Button size="xs" variant="ghost" onClick={() => openThread(shell.environmentId, shell.id)}>
          <T>Open</T>
        </Button>
        {props.run === null ? null : (
          <RunWaitControls
            environmentId={shell.environmentId}
            run={props.run}
            stopping={props.stopping}
            onCancelling={props.onCancelling}
          />
        )}
      </div>
    </Card>
  );
}

/** Whether the conversation holds a started answer to this request: Today mustn't answer past it. */
function useHasDraftAnswer(entry: WaitingThread, input: ThreadPendingUserInput): boolean {
  const { environmentId, id } = entry.shell;
  const drafted = usePendingUserInputAnswers(
    (answers) =>
      Object.keys(answers[userInputDraftKey(environmentId, id, input.requestId)] ?? {}).length > 0,
  );
  const attached = useComposerDraftStore((store) =>
    input.questions.some((question) => {
      const draft = store.getComposerDraft(
        questionAttachmentDraftId(environmentId, id, input.requestId, question.id),
      );
      return draft !== null && draft.images.length + draft.files.length > 0;
    }),
  );
  return drafted || attached;
}

function WaitingQuestion(
  props: {
    readonly entry: WaitingThread;
    readonly assistant: Hosted<Assistant> | null;
    readonly title: string;
    readonly input: ThreadPendingUserInput;
    readonly run: AssistantRun | null;
  } & RunStop,
) {
  const gt = useGT();
  const { input } = props;
  const { shell } = props.entry;
  const canRespond = useEnvironmentScope(shell.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const openThread = useOpenThread();
  const [responding, setResponding] = useState(false);
  const drafted = useHasDraftAnswer(props.entry, input);
  // Answered here only when nothing in the conversation would be passed over.
  const question = drafted ? null : oneClickQuestion(input);
  const asked = input.questions[0];
  const answer = async (value: string) => {
    if (question === null || responding || !canRespond) return;
    const answers = buildPendingUserInputAnswers([question], {
      [question.id]: { selectedOptionValues: [value] },
    });
    if (answers === null) return;
    setResponding(true);
    const result = await respond({
      environmentId: shell.environmentId,
      input: { threadId: shell.id, requestId: input.requestId, answers },
    });
    setResponding(false);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Couldn't send your answer` });
    }
  };
  return (
    <Card>
      <CardHead assistant={props.assistant} title={props.title} at={input.createdAt} />
      {asked ? (
        <div className="flex flex-col gap-0.5">
          <p className="text-xs font-semibold text-muted-foreground">{asked.header}</p>
          <p className="text-foreground">{asked.question}</p>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {question?.options.map((option) => {
          const description = shownDescription(option);
          return (
            <Button
              key={option.value ?? option.label}
              size="xs"
              variant="outline"
              className="h-auto min-h-7 text-start"
              disabled={responding || !canRespond || props.stopping}
              onClick={() => void answer(option.value ?? option.label)}
            >
              <span className="flex flex-col items-start py-1">
                <span>{option.label}</span>
                {description ? (
                  <span className="font-normal text-muted-foreground">{description}</span>
                ) : null}
              </span>
            </Button>
          );
        })}
        <Button
          size="xs"
          variant={question === null ? "outline" : "ghost"}
          onClick={() => openThread(shell.environmentId, shell.id)}
        >
          <T>Open</T>
        </Button>
        {props.run === null ? null : (
          <RunWaitControls
            environmentId={shell.environmentId}
            run={props.run}
            stopping={props.stopping}
            onCancelling={props.onCancelling}
          />
        )}
      </div>
    </Card>
  );
}

/**
 * Runs a schedule now, as the card showed it (`seen`: the failed run, or the missed record), so a
 * card that went stale is refused rather than starting a run nobody meant. Schedules are asked again
 * either way.
 */
function useRunNow(environmentId: EnvironmentId) {
  const gt = useGT();
  const run = useAtomCommand(runAssistantScheduleNow, { reportFailure: false });
  const schedules = useEnvironmentQuery(assistantSchedulesQuery({ environmentId, input: {} }));
  return async (
    scheduleId: string,
    seen: { readonly ifLastRun: string } | { readonly ifMissed: AssistantMissedRuns },
  ) => {
    const result = await run({ environmentId, input: { id: scheduleId, ...seen } });
    schedules.refresh();
    if (result._tag === "Success") return true;
    const failure = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt`Couldn't run it now`,
      ...(failure instanceof Error ? { description: failure.message } : {}),
    });
    return false;
  };
}

function FailedRun(props: {
  readonly schedule: Hosted<AssistantSchedule>;
  readonly run: AssistantRun;
  readonly assistant: Hosted<Assistant> | null;
}) {
  const gt = useGT();
  const { run } = props;
  const runNow = useRunNow(props.schedule.environmentId);
  const openThread = useOpenThread();
  const [starting, setStarting] = useState(false);
  const why =
    run.error ??
    (run.status === "timed_out" && run.timeLimitMinutes !== null
      ? `Stopped after ${run.timeLimitMinutes} minutes.`
      : "It didn't finish.");
  return (
    <Card>
      <CardHead
        assistant={props.assistant}
        title={props.assistant?.name ?? props.schedule.title}
        at={run.finishedAt ?? run.startedAt}
      />
      <p className="text-foreground">
        {props.schedule.title}: {why}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {!props.schedule.check || props.schedule.state === "scheduled" ? (
          <Button
            size="xs"
            variant="outline"
            disabled={starting}
            onClick={async () => {
              setStarting(true);
              await runNow(props.schedule.id, { ifLastRun: run.id });
              setStarting(false);
            }}
          >
            <PlayIcon className="size-3" />
            {starting ? gt`Running` : props.schedule.check ? gt`Check again` : gt`Run again`}
          </Button>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          onClick={() =>
            openThread(
              props.schedule.environmentId,
              props.schedule.check && run.baseRunId === null
                ? (props.assistant?.threadId ?? run.runThreadId)
                : run.runThreadId,
            )
          }
        >
          <T>Open</T>
        </Button>
      </div>
    </Card>
  );
}

function ThisMorning(props: { readonly since: Date }) {
  const gt = useGT();
  const runs = useRunsSince(props.since.toISOString());
  const schedules = useAllSchedules();
  const who = useWho();
  const assistants = useAllAssistants();
  const [quietOpen, setQuietOpen] = useState(false);
  const openThread = useOpenThread();
  const clock = usePatchyClock();
  const { reports, quiet } = morningRuns(runs, props.since);
  // An archived assistant's schedules are paused and can't run: their misses aren't offered.
  const archived = new Set(
    assistants
      .filter((entry) => entry.archivedAt !== null)
      .map((entry) => `${entry.environmentId}:${entry.id}`),
  );
  const missed = schedules.filter(
    (schedule) =>
      schedule.missed !== null &&
      !archived.has(`${schedule.environmentId}:${schedule.assistantId}`),
  );
  if (reports.length === 0 && quiet.length === 0 && missed.length === 0) return null;
  return (
    <Section title={gt`This morning`}>
      {reports.map((run) => (
        <Card
          key={`${run.environmentId}:${run.id}`}
          className="border-l-3 border-l-(--patchy-attention)"
        >
          <CardHead
            assistant={who(run.environmentId, run.runThreadId)}
            title={run.scheduleTitle}
            at={run.finishedAt}
          />
          <p className="whitespace-pre-line text-foreground">
            {run.status === "unreported" ? gt`Finished without a report.` : run.summary}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="xs"
              variant="ghost"
              onClick={() => openThread(run.environmentId, run.runThreadId)}
            >
              <T>View run</T>
            </Button>
          </div>
        </Card>
      ))}
      {quiet.length > 0 || missed.length > 0 ? (
        <div className="flex flex-col overflow-hidden rounded-xl border border-border bg-card text-sm">
          {quiet.length > 0 ? (
            <button
              type="button"
              aria-expanded={quietOpen}
              onClick={() => setQuietOpen((open) => !open)}
              className="flex min-h-11 w-full items-center gap-2.5 px-3.5 py-2 text-start text-muted-foreground hover:bg-accent"
            >
              {quietOpen ? (
                <ChevronDownIcon className="size-3.5" />
              ) : (
                <ChevronRightIcon className="size-3.5" />
              )}
              <span className="flex-1">
                {quiet.length === 1
                  ? gt`1 run had nothing to say`
                  : gt`${{ count: quiet.length }} runs had nothing to say`}
              </span>
            </button>
          ) : null}
          {quietOpen ? (
            <div className="flex flex-col gap-1.5 px-3.5 pb-3 ps-9 text-xs text-muted-foreground">
              {quiet.map((run) => {
                const assistant = who(run.environmentId, run.runThreadId);
                return (
                  <span key={`${run.environmentId}:${run.id}`} className="flex items-center gap-2">
                    {assistant ? (
                      <AssistantMark
                        environmentId={assistant.environmentId}
                        name={assistant.name}
                        id={assistant.id}
                        isDefault={assistant.isDefault}
                        size={16}
                      />
                    ) : null}
                    {[
                      assistant?.name,
                      run.scheduleTitle,
                      timeOfDay(run.finishedAt ?? run.startedAt, clock),
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </span>
                );
              })}
            </div>
          ) : null}
          {missed.map((schedule) => (
            <MissedRow
              key={`${schedule.environmentId}:${schedule.id}:${schedule.missed!.runId}`}
              schedule={schedule}
              missed={schedule.missed!}
            />
          ))}
        </div>
      ) : null}
    </Section>
  );
}

function MissedRow(props: {
  readonly schedule: Hosted<AssistantSchedule>;
  readonly missed: NonNullable<AssistantSchedule["missed"]>;
}) {
  const gt = useGT();
  const clock = usePatchyClock();
  const runNow = useRunNow(props.schedule.environmentId);
  const [starting, setStarting] = useState(false);
  return (
    <div className="flex min-h-11 items-center gap-2.5 border-t border-border px-3.5 py-2 first:border-t-0">
      <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 text-muted-foreground">
        {props.schedule.title}: {missedLine(props.missed, clock)}.
      </span>
      <Button
        size="xs"
        variant="outline"
        disabled={starting || (!!props.schedule.check && props.schedule.state !== "scheduled")}
        onClick={async () => {
          setStarting(true);
          const { runId, firstAt, lastAt, count } = props.missed;
          const ifMissed = { runId, firstAt, lastAt, count };
          await runNow(props.schedule.id, { ifMissed });
          setStarting(false);
        }}
      >
        <PlayIcon className="size-3" />
        {starting ? gt`Running` : gt`Run now`}
      </Button>
    </div>
  );
}

function ToolTiles() {
  const gt = useGT();
  const computer = useToolComputer();
  const patches = usePatchyPatches(computer).data?.patches ?? [];
  const openPage = useOpenPatchyPage();
  const iconAction = usePatchIconAction(computer, openPage);
  const tools = patches.filter((patch) => patch.tier >= 2);
  if (tools.length === 0) return null;
  return (
    <Section title={gt`Tools`}>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(190px,1fr))] gap-2.5">
        {tools.map((patch) => {
          const edit = iconAction(patch, "today");
          return (
            <div
              key={patch.id}
              className="group/patch relative"
              onContextMenu={edit?.onContextMenu}
            >
              <button
                type="button"
                onClick={() => openPage(patch.address)}
                className="flex size-full flex-col items-start gap-3.5 rounded-xl border border-border bg-card p-3.5 text-start text-sm transition-colors group-hover/patch:border-foreground"
              >
                <PatchMark patch={patch} size={32} />
                <b className="font-semibold text-foreground">{patch.title}</b>
              </button>
              {edit?.button}
            </div>
          );
        })}
      </div>
    </Section>
  );
}
