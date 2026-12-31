// What waits on the person and what ran, as cards answered in place. Today shows them all; a
// conversation shows its own above the composer. The rules are the web client's (PatchyToday.tsx).
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@patchy-desktop/client-runtime/environment";
import { scheduleWhen } from "@patchy-desktop/client-runtime/patchy/profile";
import { proposalOutcome } from "@patchy-desktop/client-runtime/patchy/proposals";
import { givesUpAt } from "@patchy-desktop/client-runtime/patchy/runCards";
import {
  answerableKey,
  approvalShown,
  type Clock,
  firstAnswerable,
  missedLine,
  oneClickQuestion,
  shownDescription,
  timeOfDay,
} from "@patchy-desktop/client-runtime/patchy/today";
import { approvalTextParts } from "@patchy-desktop/client-runtime/state/thread-requests";
import { buildPendingUserInputAnswers } from "@patchy-desktop/client-runtime/state/pending-user-input";
import {
  atomCommandFailureMessage,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@patchy-desktop/client-runtime/state/runtime";
import type {
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "@patchy-desktop/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
} from "@patchy-desktop/contracts/auth";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type {
  Assistant,
  AssistantProposal,
  AssistantProposalCard,
  AssistantRun,
  AssistantSchedule,
  ApprovedAssistantCheck,
} from "@patchy-desktop/contracts/patchy";
import type { ProviderApprovalOption } from "@patchy-desktop/contracts/providerPolicy";
import * as Atom from "effect/reactivity/Atom";
import { getModelSelectionStringOptionValue } from "@patchy-desktop/shared/model";
import { msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { useEnvironmentScope } from "../state/server.ts";
import { respondingRequestsAtom, respondToApproval } from "../state/threadRequests.ts";
import { environmentThreadDetails, threadEnvironment } from "../state/threads.ts";
import { useTheme } from "../ui/theme.ts";
import { AssistantMark } from "./marks.tsx";
import { BodyText, Card, Pill, PillRow, reportFailure } from "./parts.tsx";
import {
  activeRunsAtom,
  answerAssistantProposal,
  answerConnectionAccess,
  cancelRun,
  CLOCK,
  type Hosted,
  runScheduleNow,
  schedulesQuery,
  threadOwnerAtom,
  toolPatchesAtom,
  useScheduleClock,
  type WaitingThread,
} from "./state.ts";

/** A schedule's name. The server makes it from its instruction, so it is cut to the first sentence. */
export const scheduleTitle = (title: string) => /^(.{8,}?)[.…:](?:\s|$)/.exec(title)?.[1] ?? title;

function CardHead(props: {
  readonly assistant: Hosted<Assistant> | null;
  readonly title: string;
  readonly at: string | null;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
      {props.assistant === null ? null : <AssistantMark assistant={props.assistant} size={26} />}
      <Text
        fontSize={16}
        fontWeight="semibold"
        color={theme.foreground}
        numberOfLines={1}
        iosRenderer="core-text"
        layout={{ flex: 1 }}
      >
        {props.title}
      </Text>
      {props.at === null ? null : (
        <Text fontSize={14} color={theme.muted}>
          {timeOfDay(props.at, CLOCK)}
        </Text>
      )}
    </View>
  );
}

/** One thing a thread waits on the person for. */
export function WaitingCard(props: {
  readonly entry: WaitingThread;
  readonly onOpen: (title: string) => void;
}) {
  const { shell, waiting } = props.entry;
  const owner = useAtomValue(threadOwnerAtom(`${shell.environmentId}:${shell.id}`));
  const run = useAtomValue(
    activeRunsAtom,
    (runs) =>
      runs.find(
        (entry) => entry.environmentId === shell.environmentId && entry.runThreadId === shell.id,
      ) ?? null,
  );
  const title = owner?.name ?? shell.title;
  const shared = {
    entry: props.entry,
    run,
    onOpen: () => props.onOpen(title),
  };
  return (
    <Card>
      <CardHead
        assistant={owner}
        title={title}
        at={waiting.kind === "approval" ? waiting.approval.createdAt : waiting.input.createdAt}
      />
      {waiting.kind === "approval" ? (
        <ApprovalBody {...shared} approval={waiting.approval} />
      ) : (
        <QuestionBody {...shared} input={waiting.input} />
      )}
    </Card>
  );
}

/** Whether the request is still the one on the card. If not, a new card is already on its way. */
function stillShown(entry: WaitingThread): boolean {
  const { environmentId, id } = entry.shell;
  const now = firstAnswerable(
    appAtomRegistry.get(
      environmentThreadDetails.pendingRequestsAtom(scopeThreadRef(environmentId, id)),
    ),
  );
  return now !== null && answerableKey(now) === entry.key;
}

interface WaitingBody {
  readonly entry: WaitingThread;
  readonly run: Hosted<AssistantRun> | null;
  readonly onOpen: () => void;
}

const APPROVAL_QUESTION: Readonly<Record<string, string>> = {
  command: msg("Run this command?"),
  "file-change": msg("Change this file?"),
  "file-read": msg("Read this file?"),
};

function ApprovalBody(props: WaitingBody & { readonly approval: ThreadPendingApproval }) {
  const m = useMessages();
  const { approval, entry } = props;
  const { environmentId, id } = entry.shell;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const responding = useAtomValue(respondingRequestsAtom)[approval.requestId] === true;
  const ref = scopeThreadRef(environmentId, id);
  // Answered here only with what it approves in view; its choices alone don't say.
  const live =
    approval.responseCapability === "live" &&
    approvalShown(approval) &&
    (approval.detail !== undefined || approval.reason !== undefined);
  const options: ReadonlyArray<ProviderApprovalOption> = approval.options ?? [
    { decision: "accept", label: m(msg("Approve")) },
    {
      decision: "decline",
      label: m(msg({ context: "verb, rejects the approval request" })`Decline`),
    },
    { decision: "acceptForSession", label: m(msg("Always allow this session")) },
  ];
  const warning = options.find((option) => option.warning)?.warning;
  // Hook files and a cut-off command need the whole request, which the conversation shows.
  const detail = approval.pushHooks || !approval.detail ? null : approvalTextParts(approval.detail);
  const reviewOnly = !live || approval.pushHooks !== undefined || (detail?.hiddenLength ?? 0) > 0;
  const answer = async (decision: ProviderApprovalOption["decision"]) => {
    if (!stillShown(entry)) return;
    const result = await respondToApproval(ref, approval.requestId, decision);
    if (result?._tag === "Failure") reportFailure(m(msg("Couldn’t send your answer.")));
  };
  return (
    <>
      <BodyText>
        {approval.appName
          ? m(msg`Use ${{ tool: approval.appName }}?`)
          : m(APPROVAL_QUESTION[approval.requestKind] ?? msg("Allow this?"))}
      </BodyText>
      {detail === null ? null : (
        <BodyText muted small>
          {detail.parts.map((part) => part.text).join("")}
        </BodyText>
      )}
      {approval.reason ? (
        <BodyText muted small>
          {approval.reason}
        </BodyText>
      ) : null}
      {warning ? (
        <BodyText muted small>
          {warning}
        </BodyText>
      ) : null}
      <PillRow>
        {reviewOnly
          ? null
          : options
              .filter((option) => option.scope !== "project")
              .map((option) => (
                <Pill
                  key={option.decision}
                  label={option.label}
                  tone={option.decision === "accept" ? "primary" : "outline"}
                  disabled={!canOperate || responding || props.run?.status === "stopping"}
                  onPress={() => void answer(option.decision)}
                />
              ))}
        <Pill
          label={reviewOnly ? m(msg("Open to review")) : m(msg({ context: "verb, button" })`Open`)}
          tone={reviewOnly ? "outline" : "quiet"}
          onPress={props.onOpen}
        />
        <RunControls run={props.run} />
      </PillRow>
    </>
  );
}

function QuestionBody(props: WaitingBody & { readonly input: ThreadPendingUserInput }) {
  const m = useMessages();
  const { entry, input } = props;
  const { environmentId, id } = entry.shell;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [responding, setResponding] = useState(false);
  const question = oneClickQuestion(input);
  const asked = input.questions[0];
  const answer = async (value: string) => {
    if (question === null || !stillShown(entry)) return;
    const answers = buildPendingUserInputAnswers([question], {
      [question.id]: { selectedOptionValues: [value] },
    });
    if (answers === null) return;
    setResponding(true);
    const result = await runAtomCommand(appAtomRegistry, threadEnvironment.respondToUserInput, {
      environmentId,
      input: { threadId: id, requestId: input.requestId, answers },
    });
    setResponding(false);
    if (result._tag === "Failure") reportFailure(m(msg("Couldn’t send your answer.")));
  };
  return (
    <>
      {asked === undefined ? null : <BodyText>{asked.question}</BodyText>}
      <PillRow>
        {question?.options.map((option) => (
          <Pill
            key={option.value ?? option.label}
            label={option.label}
            detail={shownDescription(option)}
            disabled={responding || !canOperate || props.run?.status === "stopping"}
            onPress={() => void answer(option.value ?? option.label)}
          />
        ))}
        <Pill
          label={m(msg({ context: "verb, button" })`Open`)}
          tone={question === null ? "outline" : "quiet"}
          onPress={props.onOpen}
        />
        <RunControls run={props.run} />
      </PillRow>
    </>
  );
}

/** Cancels a schedule's run as its schedule does, so it ends cancelled and not failed. */
export function useCancelRun(run: Hosted<AssistantRun> | null) {
  const m = useMessages();
  const [cancelling, setCancelling] = useState(false);
  const cancel = async () => {
    if (run === null) return;
    setCancelling(true);
    const result = await runAtomCommand(appAtomRegistry, cancelRun, {
      environmentId: run.environmentId,
      input: { id: run.id },
    });
    if (result._tag === "Failure") {
      setCancelling(false);
      reportFailure(m(msg("Couldn’t cancel the run.")));
    }
  };
  return { stopping: cancelling || run?.status === "stopping", cancel };
}

/** A scheduled run's time limit while it waits, and its way out. */
export function RunControls(props: { readonly run: Hosted<AssistantRun> | null }) {
  const m = useMessages();
  const { run } = props;
  const { stopping, cancel } = useCancelRun(run);
  if (run === null) return null;
  const limit = givesUpAt(run);
  return (
    <>
      <Pill
        label={stopping ? m(msg("Stopping")) : m(msg("Cancel run"))}
        tone="quiet"
        disabled={stopping}
        onPress={() => void cancel()}
      />
      {limit === null || stopping ? null : (
        <BodyText muted small>
          {m(msg`Waiting until ${{ time: timeOfDay(limit, CLOCK) }}`)}
        </BodyText>
      )}
    </>
  );
}

/** Runs a schedule now, as its card showed it, so a stale card can't start a run nobody meant. */
function useRunNow(schedule: Hosted<AssistantSchedule>) {
  const m = useMessages();
  const [starting, setStarting] = useState(false);
  const { environmentId } = schedule;
  const run = async (
    seen:
      | { readonly ifLastRun: AssistantRun["id"] }
      | { readonly ifMissed: NonNullable<AssistantSchedule["missed"]> }
      | {},
  ) => {
    setStarting(true);
    const result = await runAtomCommand(appAtomRegistry, runScheduleNow, {
      environmentId,
      input: { id: schedule.id, ...seen },
    });
    appAtomRegistry.refresh(schedulesQuery({ environmentId, input: {} }));
    setStarting(false);
    if (result._tag === "Failure") {
      reportFailure(m(msg("Couldn’t run it now.")), squashAtomCommandFailure(result));
    }
  };
  return { starting, run };
}

export function FailedRunCard(props: {
  readonly schedule: Hosted<AssistantSchedule>;
  readonly run: AssistantRun;
  readonly onOpen: (threadId: AssistantRun["runThreadId"], title: string) => void;
}) {
  const m = useMessages();
  const { run, schedule } = props;
  const owner = useAtomValue(threadOwnerAtom(`${schedule.environmentId}:${run.runThreadId}`));
  const now = useRunNow(schedule);
  const why =
    run.error ??
    (run.status === "timed_out" && run.timeLimitMinutes !== null
      ? m(msg`Stopped after ${{ minutes: run.timeLimitMinutes }} minutes.`)
      : m(msg("It didn’t finish.")));
  // A failed check has no work of its own to open, so its assistant's conversation opens instead.
  const target =
    schedule.check && run.baseRunId === null
      ? (owner?.threadId ?? run.runThreadId)
      : run.runThreadId;
  return (
    <Card>
      <CardHead
        assistant={owner}
        title={scheduleTitle(schedule.title)}
        at={run.finishedAt ?? run.startedAt}
      />
      <BodyText>{why}</BodyText>
      <PillRow>
        {!schedule.check || schedule.state === "scheduled" ? (
          <Pill
            label={
              now.starting
                ? m(msg("Running"))
                : schedule.check
                  ? m(msg("Check again"))
                  : m(msg("Run again"))
            }
            disabled={now.starting}
            onPress={() => void now.run({ ifLastRun: run.id })}
          />
        ) : null}
        <Pill
          label={m(msg({ context: "verb, button" })`Open`)}
          tone="quiet"
          onPress={() => props.onOpen(target, owner?.name ?? schedule.title)}
        />
      </PillRow>
    </Card>
  );
}

export function MissedRunCard(props: {
  readonly schedule: Hosted<AssistantSchedule>;
  readonly missed: NonNullable<AssistantSchedule["missed"]>;
}) {
  const m = useMessages();
  const { missed, schedule } = props;
  const now = useRunNow(schedule);
  return (
    <Card>
      <CardHead assistant={null} title={scheduleTitle(schedule.title)} at={null} />
      <BodyText muted>{`${missedLine(missed, CLOCK)}.`}</BodyText>
      <PillRow>
        <Pill
          label={now.starting ? m(msg("Running")) : m(msg("Run now"))}
          disabled={
            now.starting || (schedule.check !== undefined && schedule.state !== "scheduled")
          }
          onPress={() => {
            const { runId, firstAt, lastAt, count } = missed;
            void now.run({ ifMissed: { runId, firstAt, lastAt, count } });
          }}
        />
      </PillRow>
    </Card>
  );
}

export function ReportCard(props: {
  readonly run: Hosted<AssistantRun>;
  readonly onOpen: (title: string) => void;
  readonly onOpenTool: (url: string, title: string) => void;
}) {
  const m = useMessages();
  const { run } = props;
  const owner = useAtomValue(threadOwnerAtom(`${run.environmentId}:${run.runThreadId}`));
  // The tool the report is about, when it names one.
  const said = `${run.scheduleTitle} ${run.summary ?? ""}`;
  const tool = useAtomValue(
    toolPatchesAtom,
    (tools) => tools.find((patch) => said.includes(patch.title)) ?? null,
  );
  return (
    <Card tone="report">
      <CardHead assistant={owner} title={scheduleTitle(run.scheduleTitle)} at={run.finishedAt} />
      <BodyText>
        {run.status === "unreported" || !run.summary
          ? m(msg("Finished without a report."))
          : run.summary}
      </BodyText>
      <PillRow>
        {tool === null ? null : (
          <Pill
            label={m(msg`Open ${{ title: tool.title }}`)}
            tone="primary"
            onPress={() => props.onOpenTool(tool.address, tool.title)}
          />
        )}
        <Pill
          label={m(msg("View run"))}
          tone={tool === null ? "outline" : "quiet"}
          onPress={() => props.onOpen(scheduleTitle(run.scheduleTitle))}
        />
      </PillRow>
    </Card>
  );
}

const answeringProposalsAtom = Atom.make<Readonly<Record<string, "create" | "decline">>>({}).pipe(
  Atom.keepAlive,
);

/** What an agent proposes: an assistant, schedules, access to tools or a message. Answered by id. */
export function ProposalCard(props: {
  readonly proposal: Hosted<AssistantProposal>;
  readonly onOpen?: () => void;
  /** Its tallest text, above which the text scrolls and its buttons stay in reach. */
  readonly maxTextHeight?: number;
}) {
  const m = useMessages();
  const { proposal } = props;
  const { card, environmentId } = proposal;
  const answering = useAtomValue(answeringProposalsAtom)[proposal.id];
  // Access to tools is a credential, so answering it takes the scope the server asks for.
  const canOperate = useEnvironmentScope(
    environmentId,
    card.kind === "connection-access" ? AuthProvidersManageScope : AuthOrchestrationOperateScope,
  );
  const act = async (create: boolean) => {
    if (answering !== undefined) return;
    appAtomRegistry.set(answeringProposalsAtom, {
      ...appAtomRegistry.get(answeringProposalsAtom),
      [proposal.id]: create ? "create" : "decline",
    });
    const command =
      card.kind === "connection-access" ? answerConnectionAccess : answerAssistantProposal;
    const result = await runAtomCommand(appAtomRegistry, command, {
      environmentId,
      input: { id: proposal.id, create, showsAnswers: true },
    });
    const { [proposal.id]: _done, ...rest } = appAtomRegistry.get(answeringProposalsAtom);
    appAtomRegistry.set(answeringProposalsAtom, rest);
    if (result._tag === "Failure") {
      reportFailure(
        card.kind === "connection-access"
          ? m(msg("Couldn’t answer the access request."))
          : card.kind === "message"
            ? // It may still wait: the server says which.
              atomCommandFailureMessage(result)
            : m(msg("This request is no longer waiting for an answer.")),
      );
    } else if (result.value.state === "failed") {
      // Answered, but making it didn't work: the card is gone, so say why.
      reportFailure(proposalOutcome(result.value));
    }
  };
  if (proposal.state !== "waiting") {
    return (
      <Card>
        <BodyText muted>{proposalOutcome(proposal)}</BodyText>
      </Card>
    );
  }
  const accept =
    card.kind === "assistant"
      ? answering === "create"
        ? m(msg("Creating…"))
        : m(msg`Create ${{ name: card.name }}`)
      : answering === "create"
        ? m(msg("Allowing…"))
        : m(msg("Allow"));
  const rows =
    card.kind === "assistant" ? (
      <AssistantProposalRows card={card} id={proposal.id} environmentId={environmentId} />
    ) : card.kind === "schedules" ? (
      <ScheduleProposalRows card={card} environmentId={environmentId} />
    ) : card.kind === "message" ? (
      <MessageProposalRows card={card} />
    ) : (
      <AccessProposalRows card={card} />
    );
  return (
    <Card tone="waiting">
      {props.maxTextHeight === undefined ? (
        rows
      ) : (
        <ScrollView
          contentInsetAdjustmentBehavior="never"
          isNestedScrollingEnabled
          layout={{ flex: undefined, maxHeight: props.maxTextHeight }}
        >
          <ScrollViewContent layout={{ gap: 10 }}>{rows}</ScrollViewContent>
        </ScrollView>
      )}
      <PillRow>
        <Pill
          label={accept}
          tone="primary"
          disabled={!canOperate || answering !== undefined}
          onPress={() => void act(true)}
        />
        <Pill
          label={m(msg("Not now"))}
          disabled={!canOperate || answering !== undefined}
          onPress={() => void act(false)}
        />
        {props.onOpen === undefined ? null : (
          <Pill
            label={m(msg({ context: "verb, button" })`Open`)}
            tone="quiet"
            onPress={props.onOpen}
          />
        )}
      </PillRow>
    </Card>
  );
}

function Fact(props: { readonly label: string; readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 2, paddingTop: 10 }}>
      <View layout={{ height: 1, marginBottom: 10 }} style={{ background: theme.border }} />
      <Text fontSize={14} color={theme.muted}>
        {props.label}
      </Text>
      {props.children}
    </View>
  );
}

function AssistantProposalRows(props: {
  readonly card: Extract<AssistantProposalCard, { kind: "assistant" }>;
  readonly id: string;
  readonly environmentId: EnvironmentId;
}) {
  const m = useMessages();
  const { card } = props;
  const clock = useScheduleClock(props.environmentId);
  const rows: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
    [m(msg("Its job")), [card.job]],
    [m(msg("It never")), [card.never]],
    [m(msg("It stays quiet when")), [card.quietWhen]],
    [m(msg("It can reach")), card.reach],
    card.runs.length === 0
      ? [m(msg("It runs")), [m(msg("When you ask"))]]
      : [m(msg("Proposed schedule")), card.runs.map((when) => scheduleWhen(when, clock))],
    [m(msg({ context: "noun, a coding agent" })`Agent`), [card.agent]],
  ];
  return (
    <>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <AssistantMark
          assistant={{
            environmentId: props.environmentId,
            id: props.id as Assistant["id"],
            name: card.name,
            isDefault: false,
          }}
          size={40}
        />
        <BodyText bold>{card.name}</BodyText>
      </View>
      {rows.map(([label, values]) => (
        <Fact key={label} label={label}>
          {values.map((value) => (
            <BodyText key={value}>{value}</BodyText>
          ))}
        </Fact>
      ))}
    </>
  );
}

function ScheduleProposalRows(props: {
  readonly card: Extract<AssistantProposalCard, { kind: "schedules" }>;
  readonly environmentId: EnvironmentId;
}) {
  const m = useMessages();
  const { card } = props;
  const clock = useScheduleClock(props.environmentId);
  return (
    <>
      <BodyText bold>
        {card.replaces
          ? m(msg`Replace “${{ title: card.replaces }}” and turn it on`)
          : card.schedules.length > 1
            ? m(msg`Give ${{ name: card.name }} ${{ count: card.schedules.length }} schedules`)
            : m(msg`Give ${{ name: card.name }} a schedule`)}
      </BodyText>
      {card.schedules.map((schedule) => (
        <View key={`${schedule.firstRunAt}:${schedule.instruction}`} layout={{ gap: 4 }}>
          <BodyText>
            {schedule.when.type === "interval"
              ? scheduleWhen(schedule.when, clock)
              : m(
                  msg`${{ schedule: scheduleWhen(schedule.when, clock) }}, first ${{ time: dayAndTime(schedule.firstRunAt, clock) }}`,
                )}
          </BodyText>
          <BodyText muted small>
            {schedule.instruction}
          </BodyText>
          {schedule.check === undefined ? null : <CheckGrant check={schedule.check} />}
        </View>
      ))}
      <ScheduleZone environmentId={props.environmentId} />
    </>
  );
}

/** "Fri, Dec 25 at 8:30 AM". */
function dayAndTime(iso: string, clock: Clock): string {
  const day = new Date(iso).toLocaleDateString(clock.locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(clock.timeZone === undefined ? {} : { timeZone: clock.timeZone }),
  });
  return `${day} at ${timeOfDay(iso, clock)}`;
}

/**
 * All a check may do once it is allowed: when it wakes the assistant, what it reads and as whom,
 * where its evidence goes, and its code. Allow grants every line of it.
 */
export function CheckGrant(props: { readonly check: ApprovedAssistantCheck }) {
  const m = useMessages();
  const theme = useTheme();
  const [codeShown, setCodeShown] = useState(false);
  const { check } = props;
  const reads = check.reads ?? [];
  const patchReads = reads.flatMap((read) => (read.patch ? [`${read.patch}/${read.tool}`] : []));
  return (
    <View layout={{ gap: 6, marginTop: 6 }}>
      <BodyText small>{check.condition}</BodyText>
      {check.account === undefined ? null : (
        <BodyText muted small>
          {[
            m(msg`Reads ${{ tools: patchReads.join(", ") }}`),
            check.account.company,
            check.account.person,
            check.account.instanceUrl,
          ].join(" · ")}
        </BodyText>
      )}
      {check.connections?.map(({ server, origin }) => (
        <BodyText key={server} muted small>
          {`${m(
            msg`Reads ${{
              tools: reads
                .filter((read) => read.server === server)
                .map((read) => `${server}/${read.tool}`)
                .join(", "),
            }}`,
          )} · ${origin}`}
        </BodyText>
      ))}
      {check.model === undefined ? null : (
        <BodyText muted small>
          {[
            m(msg`Watchman asks “${{ question: check.question ?? "" }}”`),
            check.model.model,
            getModelSelectionStringOptionValue(check.model, "effort") ??
              getModelSelectionStringOptionValue(check.model, "reasoningEffort"),
            check.destination,
          ]
            .filter(Boolean)
            .join(" · ")}
        </BodyText>
      )}
      <View layout={{ marginLeft: -12 }}>
        <Pill
          label={codeShown ? m(msg("Hide check")) : m(msg("View check"))}
          tone="quiet"
          onPress={() => setCodeShown((shown) => !shown)}
        />
      </View>
      {codeShown ? (
        <View
          layout={{ padding: 12 }}
          style={{ background: theme.secondaryFill, cornerRadius: 12 }}
        >
          <Text fontSize={13} lineHeight={18} color={theme.foreground} numberOfLines={0}>
            {check.code}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** Says which zone a schedule's times are in, when this device is in another. */
export function ScheduleZone(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const { timeZone } = useScheduleClock(props.environmentId);
  if (timeZone === undefined || timeZone === new Intl.DateTimeFormat().resolvedOptions().timeZone) {
    return null;
  }
  return (
    <BodyText muted small>
      {m(msg`Schedule times in ${{ timeZone }}`)}
    </BodyText>
  );
}

/** Who wants to message whom, and all of what Allow sends. */
function MessageProposalRows(props: {
  readonly card: Extract<AssistantProposalCard, { kind: "message" }>;
}) {
  const m = useMessages();
  const { from, to, text } = props.card;
  return (
    <>
      <BodyText bold>{m(msg`${{ from }} wants to message ${{ to }}`)}</BodyText>
      <Fact label={m(msg`${{ to }} has more access than ${{ from }}`)}>
        <BodyText>{text}</BodyText>
      </Fact>
    </>
  );
}

function AccessProposalRows(props: {
  readonly card: Extract<AssistantProposalCard, { kind: "connection-access" }>;
}) {
  const m = useMessages();
  const { card } = props;
  return (
    <>
      <BodyText bold>{m(msg`Allow “${{ name: card.label }}” to use these tools?`)}</BodyText>
      {card.connections.flatMap(({ server, origin, tools }) =>
        [false, true].flatMap((changes) => {
          const group = tools.filter((tool) => tool.changes === changes);
          return group.length === 0
            ? []
            : [
                <Fact
                  key={`${server}:${changes}`}
                  label={`${server} · ${origin} · ${changes ? m(msg("Can make changes")) : m(msg("Read only"))}`}
                >
                  {group.map((tool) => (
                    <View key={tool.name} layout={{ gap: 1, paddingTop: 4 }}>
                      <BodyText>{tool.name}</BodyText>
                      {tool.description === "" ? null : (
                        <BodyText muted small>
                          {tool.description}
                        </BodyText>
                      )}
                      {tool.answers ? (
                        <BodyText bold small>
                          {m(
                            msg`Can pass on your answers when ${{ server }} asks you to confirm. An “always allow” applies to all of Patchy.`,
                          )}
                        </BodyText>
                      ) : null}
                    </View>
                  ))}
                </Fact>,
              ];
        }),
      )}
    </>
  );
}
