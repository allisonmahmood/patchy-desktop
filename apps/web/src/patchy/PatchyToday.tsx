// Patchy prototype: Today, home outside developer mode (NoProjectsHero renders it). Needs you is
// answered in place where a client can answer from outside the thread (an approval, a question
// picked from its options), else opened in one click; This morning shows today's reports, folds quiet
// runs and offers missed ones; Tools open full-window.
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@patchy-desktop/client-runtime/environment";
import type { EnvironmentThreadShell } from "@patchy-desktop/client-runtime/state/models";
import { buildPendingUserInputAnswers } from "@patchy-desktop/client-runtime/state/pending-user-input";
import { squashAtomCommandFailure } from "@patchy-desktop/client-runtime/state/runtime";
import type {
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "@patchy-desktop/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  type Assistant,
  type AssistantRun,
  type AssistantRunList,
} from "@patchy-desktop/contracts";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, ClockIcon, PlayIcon } from "lucide-react";
import { useState } from "react";

import { ApprovalText } from "~/components/chat/ApprovalText";
import { ComposerPendingApprovalActions } from "~/components/chat/ComposerPendingApprovalActions";
import { Button } from "~/components/ui/button";
import { SidebarInset } from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { cn } from "~/lib/utils";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

import { useOpenThread } from "./openAssistant";
import { useOpenPatchyPage } from "./openPatchyPage";
import { PatchyFirstOpen } from "./PatchyFirstOpen";
import {
  assistantRunsQuery,
  runAssistantScheduleNow,
  useAssistantRuns,
  useAssistants,
} from "./patchyAssistants";
import { AssistantMark, PatchMark } from "./PatchyMark";
import { useFailedRuns, useWaitingThreads } from "./patchyNeedsYou";
import { useRunThreadList } from "./patchyRunThreads";
import { Count } from "./PatchySidebarAssistants";
import { usePatchyPatches } from "./patchyState";
import {
  missedText,
  morningRuns,
  oneClickQuestion,
  startOfDay,
  timeOfDay,
} from "./patchyToday.logic";

export function PatchyToday() {
  // Read once per visit: Today is opened again from the sidebar, which reads the clock again.
  const [now] = useState(() => new Date());
  const { assistants } = useAssistants();
  // A home that finished setup without naming its assistant (before Today, or without an agent).
  if (assistants !== null && !assistants.some((assistant) => assistant.isDefault)) {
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
  const { assistants } = useAssistants();
  const runThreads = useRunThreadList();
  return (threadId: string): Assistant | null => {
    const assistantId =
      runThreads.find((entry) => entry.threadId === threadId)?.assistantId ??
      assistants?.find((assistant) => assistant.threadId === threadId)?.id;
    return assistants?.find((assistant) => assistant.id === assistantId) ?? null;
  };
}

function NeedsYou() {
  const threads = useWaitingThreads();
  const failed = useFailedRuns();
  const who = useWho();
  const count = threads.length + failed.length;
  return (
    <Section title="Needs you" count={count}>
      {count === 0 ? (
        <p className="flex items-center gap-2 rounded-xl border border-dashed border-border px-4 py-3.5 text-sm text-muted-foreground">
          <CheckIcon className="size-3.5" />
          Nothing waits on you.
        </p>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(270px,1fr))] gap-2.5">
          {threads.map((shell) => (
            <WaitingThread key={shell.id} shell={shell} assistant={who(shell.id)} />
          ))}
          {failed.map((run) => (
            <FailedRun key={run.id} run={run} assistant={who(run.runThreadId)} />
          ))}
        </div>
      )}
    </Section>
  );
}

function CardHead(props: {
  readonly assistant: Assistant | null;
  readonly title: string;
  readonly at: string | null;
}) {
  return (
    <div className="flex items-center gap-2 text-xs text-foreground">
      {props.assistant ? (
        <AssistantMark
          name={props.assistant.name}
          id={props.assistant.id}
          isDefault={props.assistant.isDefault}
          size={18}
        />
      ) : null}
      <b className="min-w-0 truncate font-semibold">{props.title}</b>
      {props.at ? (
        <span className="ms-auto shrink-0 text-xs text-muted-foreground">
          {timeOfDay(props.at)}
        </span>
      ) : null}
    </div>
  );
}

function Card(props: { readonly className?: string; readonly children: React.ReactNode }) {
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

/** One waiting thread's first request, as its own conversation shows them one at a time. */
function WaitingThread(props: {
  readonly shell: EnvironmentThreadShell;
  readonly assistant: Assistant | null;
}) {
  const ref = scopeThreadRef(props.shell.environmentId, props.shell.id);
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(ref));
  const openThread = useOpenThread();
  const title = props.assistant?.name ?? props.shell.title;
  const approval = requests?.approvals[0];
  const input = requests?.userInputs[0];
  if (approval) {
    return (
      <WaitingApproval
        shell={props.shell}
        assistant={props.assistant}
        title={title}
        approval={approval}
      />
    );
  }
  if (input) {
    return (
      <WaitingQuestion
        shell={props.shell}
        assistant={props.assistant}
        title={title}
        input={input}
      />
    );
  }
  // The shell says it waits but its details haven't loaded yet.
  return (
    <Card>
      <CardHead assistant={props.assistant} title={title} at={null} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => openThread(props.shell.id)}>
          Open
        </Button>
      </div>
    </Card>
  );
}

function WaitingApproval(props: {
  readonly shell: EnvironmentThreadShell;
  readonly assistant: Assistant | null;
  readonly title: string;
  readonly approval: ThreadPendingApproval;
}) {
  const { approval, shell } = props;
  const canRespond = useEnvironmentScope(shell.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const openThread = useOpenThread();
  const [responding, setResponding] = useState(false);
  return (
    <Card className="border-primary/35 bg-primary/[0.04]">
      <CardHead assistant={props.assistant} title={props.title} at={approval.createdAt} />
      <ApprovalText text={approval.detail || approval.requestKind} />
      {approval.reason ? <p className="text-muted-foreground">{approval.reason}</p> : null}
      <div className="flex flex-wrap gap-2">
        {approval.responseCapability === "live" ? (
          <ComposerPendingApprovalActions
            presentation="inline"
            requestId={approval.requestId}
            isResponding={responding}
            canRespond
            disabled={!canRespond}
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
                toastManager.add({ type: "error", title: "Couldn't send your answer" });
              }
              return result;
            }}
          />
        ) : null}
        <Button size="sm" variant="ghost" onClick={() => openThread(shell.id)}>
          Open
        </Button>
      </div>
    </Card>
  );
}

function WaitingQuestion(props: {
  readonly shell: EnvironmentThreadShell;
  readonly assistant: Assistant | null;
  readonly title: string;
  readonly input: ThreadPendingUserInput;
}) {
  const { input, shell } = props;
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const openThread = useOpenThread();
  const [responding, setResponding] = useState(false);
  const question = oneClickQuestion(input);
  const asked = input.questions[0];
  const answer = async (value: string) => {
    if (question === null || responding) return;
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
      toastManager.add({ type: "error", title: "Couldn't send your answer" });
    }
  };
  return (
    <Card>
      <CardHead assistant={props.assistant} title={props.title} at={input.createdAt} />
      {asked ? <p className="text-foreground">{asked.question}</p> : null}
      <div className="flex flex-wrap gap-2">
        {question?.options.map((option) => (
          <Button
            key={option.value ?? option.label}
            size="sm"
            variant="outline"
            disabled={responding}
            onClick={() => void answer(option.value ?? option.label)}
          >
            {option.label}
          </Button>
        ))}
        <Button
          size="sm"
          variant={question === null ? "outline" : "ghost"}
          onClick={() => openThread(shell.id)}
        >
          Open
        </Button>
      </div>
    </Card>
  );
}

/** Runs a schedule now; refreshes the runs either way, so Today shows what it started. */
function useRunNow() {
  const environmentId = usePrimaryEnvironmentId();
  const run = useAtomCommand(runAssistantScheduleNow, { reportFailure: false });
  const runs = useAssistantRuns();
  return async (scheduleId: string) => {
    if (environmentId === null) return false;
    const result = await run({ environmentId, input: { id: scheduleId } });
    runs.refresh();
    if (result._tag === "Success") return true;
    const failure = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: "Couldn't run it now",
      ...(failure instanceof Error ? { description: failure.message } : {}),
    });
    return false;
  };
}

function FailedRun(props: { readonly run: AssistantRun; readonly assistant: Assistant | null }) {
  const { run } = props;
  const runNow = useRunNow();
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
        title={props.assistant?.name ?? run.scheduleTitle}
        at={run.finishedAt ?? run.startedAt}
      />
      <p className="text-foreground">
        {run.scheduleTitle}: {why}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={starting}
          onClick={async () => {
            setStarting(true);
            if (!(await runNow(run.scheduleId))) setStarting(false);
          }}
        >
          <PlayIcon className="size-3" />
          {starting ? "Running" : "Run again"}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => openThread(run.runThreadId)}>
          Open
        </Button>
      </div>
    </Card>
  );
}

function ThisMorning(props: { readonly since: Date }) {
  const query = useAssistantRuns();
  const who = useWho();
  const { assistants } = useAssistants();
  const [quietOpen, setQuietOpen] = useState(false);
  const openThread = useOpenThread();
  const runs = query.data?.runs ?? [];
  const { reports, quiet } = morningRuns(runs, props.since);
  const missed = (query.data?.missed ?? []).filter((entry) => {
    const owner = runs.find((run) => run.scheduleId === entry.scheduleId)?.assistantId;
    return assistants?.find((assistant) => assistant.id === owner)?.archivedAt == null;
  });
  if (reports.length === 0 && quiet.length === 0 && missed.length === 0) return null;
  return (
    <Section title="This morning">
      {reports.map((run) => (
        <Card key={run.id} className="border-l-[3px] border-l-[#ffbf35]">
          <CardHead
            assistant={who(run.runThreadId)}
            title={run.scheduleTitle}
            at={run.finishedAt}
          />
          <p className="whitespace-pre-line text-foreground">
            {run.status === "unreported" ? "Finished without a report." : run.summary}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="ghost" onClick={() => openThread(run.runThreadId)}>
              View run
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
                  ? "1 run had nothing to say"
                  : `${quiet.length} runs had nothing to say`}
              </span>
            </button>
          ) : null}
          {quietOpen ? (
            <div className="flex flex-col gap-1.5 px-3.5 pb-3 ps-9 text-xs text-muted-foreground">
              {quiet.map((run) => {
                const assistant = who(run.runThreadId);
                return (
                  <span key={run.id} className="flex items-center gap-2">
                    {assistant ? (
                      <AssistantMark
                        name={assistant.name}
                        id={assistant.id}
                        isDefault={assistant.isDefault}
                        size={16}
                      />
                    ) : null}
                    {[
                      assistant?.name,
                      run.scheduleTitle,
                      timeOfDay(run.finishedAt ?? run.startedAt),
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </span>
                );
              })}
            </div>
          ) : null}
          {missed.map((entry) => (
            <MissedRow key={entry.scheduleId} missed={entry} runs={runs} />
          ))}
        </div>
      ) : null}
    </Section>
  );
}

function MissedRow(props: {
  readonly missed: AssistantRunList["missed"][number];
  readonly runs: ReadonlyArray<AssistantRun>;
}) {
  const environmentId = usePrimaryEnvironmentId();
  const known = props.runs.find((run) => run.scheduleId === props.missed.scheduleId);
  // A missed record older than the runs listed: ask for its schedule's own newest run.
  const own = useEnvironmentQuery(
    known !== undefined || environmentId === null
      ? null
      : assistantRunsQuery({
          environmentId,
          input: { scheduleId: props.missed.scheduleId, limit: 1 },
        }),
  ).data?.runs[0];
  const title = (known ?? own)?.scheduleTitle;
  const runNow = useRunNow();
  const [starting, setStarting] = useState(false);
  return (
    <div className="flex min-h-11 items-center gap-2.5 border-t border-border px-3.5 py-2 first:border-t-0">
      <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 text-muted-foreground">
        {title ? `${title}: ` : ""}
        {missedText(props.missed)}.
      </span>
      <Button
        size="xs"
        variant="outline"
        disabled={starting}
        onClick={async () => {
          setStarting(true);
          if (!(await runNow(props.missed.scheduleId))) setStarting(false);
        }}
      >
        <PlayIcon className="size-3" />
        {starting ? "Running" : "Run now"}
      </Button>
    </div>
  );
}

function ToolTiles() {
  const patches = usePatchyPatches().data?.patches ?? [];
  const openPage = useOpenPatchyPage();
  const tools = patches.filter((patch) => patch.tier >= 2);
  if (tools.length === 0) return null;
  return (
    <Section title="Tools">
      <div className="grid grid-cols-[repeat(auto-fill,minmax(190px,1fr))] gap-2.5">
        {tools.map((patch) => (
          <button
            key={patch.id}
            type="button"
            onClick={() => openPage(patch.address)}
            className="flex flex-col items-start gap-4.5 rounded-xl border border-border bg-card p-3.5 text-start text-sm transition-colors hover:border-foreground"
          >
            <PatchMark name={patch.name} size={22} />
            <b className="font-semibold text-foreground">{patch.title}</b>
          </button>
        ))}
      </div>
    </Section>
  );
}
