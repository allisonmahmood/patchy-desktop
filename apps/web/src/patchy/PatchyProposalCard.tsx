// Patchy prototype: the app's own card for what an agent proposes, in its conversation
// (PatchyRunCards.tsx) and on Today. It answers by id, so replaced cards make nothing.
// A new assistant takes Create, everything else takes Allow.
import { T, useGT } from "gt-react";
import type { AssistantProposal, AssistantProposalCard } from "@patchy-desktop/contracts/patchy";
import { useAtomValue } from "@effect/atom-react";
import { atomCommandFailureMessage } from "@patchy-desktop/client-runtime/state/runtime";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import { useAtomCommand } from "~/state/use-atom-command";

import { useOpenThread } from "./openAssistant";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentQueryData } from "~/state/query";
import { usePatchyClock, useAssistants, assistantSchedulesQuery } from "./patchyAssistants";
import { ScheduleCheck } from "./PatchyScheduleCheck";
import { scheduleWhen } from "@patchy-desktop/client-runtime/patchy/profile";
import { answerAssistantProposal, answerConnectionAccess } from "./patchyProposals";
import { proposalOutcome } from "@patchy-desktop/client-runtime/patchy/proposals";
import { AssistantMark } from "./PatchyMark";
import { type Clock, timeOfDay } from "@patchy-desktop/client-runtime/patchy/today";

/** A proposal's card. `onOpen` adds Open, for Today: the conversation it was proposed in. */
export function ProposalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly proposal: AssistantProposal;
  readonly onOpen?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { proposal, environmentId } = props;
  const timeZone = useEnvironmentQueryData(
    assistantSchedulesQuery({ environmentId, input: {} }),
  )?.timeZone;
  const clock = { ...usePatchyClock(), timeZone };
  const canManage = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const canAnswer = proposal.card.kind !== "connection-access" || canManage;
  const answer = useAtomCommand(
    proposal.card.kind === "connection-access" ? answerConnectionAccess : answerAssistantProposal,
    { reportFailure: false },
  );
  const [answering, setAnswering] = useState<"create" | "decline" | null>(null);
  const waiting = proposal.state === "waiting";
  const act = async (create: boolean) => {
    if (!canAnswer || answering !== null) return;
    setAnswering(create ? "create" : "decline");
    const result = await answer({
      environmentId,
      input: { id: proposal.id, create, showsAnswers: true },
    });
    setAnswering(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title:
          proposal.card.kind === "connection-access"
            ? gt`Couldn’t answer the access request`
            : proposal.card.kind === "message"
              ? // It may still wait: the server says which.
                atomCommandFailureMessage(result)
              : gt`That card no longer waits for an answer`,
      });
    } else if (props.onOpen && result.value.state === "failed") {
      // Today shows only cards that wait, so this one is gone.
      toastManager.add({ type: "error", title: proposalOutcome(result.value) });
    }
  };
  const card = proposal.card;
  return (
    <div
      className={cn(
        // Room on the right and below for the shadow a waiting card casts.
        "me-1 mb-1 flex min-w-0 flex-col gap-3 rounded-xl border-(length:--patchy-stroke) border-foreground bg-card px-4 py-3.5 text-sm",
        waiting && "shadow-(--patchy-shadow)",
      )}
    >
      {card.kind === "assistant" ? (
        <AssistantRows
          environmentId={proposal.assistantId ? environmentId : null}
          clock={clock}
          card={card}
          id={proposal.assistantId ?? proposal.id}
        />
      ) : card.kind === "connection-access" ? (
        <AccessRows card={card} />
      ) : card.kind === "message" ? (
        <MessageRows card={card} />
      ) : (
        <ScheduleRows clock={clock} card={card} />
      )}
      {timeZone &&
      (card.kind === "schedules" || (card.kind === "assistant" && card.runs.length > 0)) &&
      timeZone !== new Intl.DateTimeFormat().resolvedOptions().timeZone ? (
        <span className="text-xs text-muted-foreground">{gt`Schedule times in ${{ timeZone }}`}</span>
      ) : null}
      {waiting ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={!canAnswer || answering !== null}
            onClick={() => void act(true)}
          >
            {answering === "create"
              ? card.kind === "assistant"
                ? gt`Creating…`
                : gt`Allowing…`
              : card.kind === "assistant"
                ? gt`Create ${{ name: card.name }}`
                : gt`Allow`}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!canAnswer || answering !== null}
            onClick={() => void act(false)}
          >
            <T>Not now</T>
          </Button>
          {props.onOpen ? (
            <Button size="sm" variant="ghost" onClick={props.onOpen}>
              <T>Open</T>
            </Button>
          ) : null}
        </div>
      ) : (
        <Outcome environmentId={environmentId} proposal={proposal} />
      )}
    </div>
  );
}

/** Who wants to message whom, and all of what Allow sends. */
function MessageRows({ card }: { card: Extract<AssistantProposalCard, { kind: "message" }> }) {
  const gt = useGT();
  return (
    <>
      <div className="flex flex-col gap-0.5 wrap-anywhere">
        <b className="font-semibold">{gt`${{ from: card.from }} wants to message ${{ to: card.to }}`}</b>
        <span className="text-xs text-muted-foreground">
          {gt`${{ to: card.to }} has more access than ${{ from: card.from }}`}
        </span>
      </div>
      <p dir="auto" className="m-0 border-y py-2.5 whitespace-pre-wrap wrap-anywhere">
        {card.text}
      </p>
    </>
  );
}

function AccessRows({
  card,
}: {
  card: Extract<AssistantProposalCard, { kind: "connection-access" }>;
}) {
  const gt = useGT();
  return (
    <>
      <b className="font-semibold wrap-anywhere">{gt`Allow “${{ label: card.label }}” to use these tools?`}</b>
      {card.connections.map(({ server, origin, tools }) => (
        <dl key={server} className="m-0 flex flex-col border-t wrap-anywhere">
          <div className="grid gap-0.5 border-b py-2 sm:grid-cols-[150px_1fr] sm:gap-3">
            <dt className="font-semibold">{server}</dt>
            <dd className="m-0">{origin}</dd>
          </div>
          {[false, true].map((changes) => {
            const group = tools.filter((t) => t.changes === changes);
            return group.length ? (
              <div
                key={String(changes)}
                className="grid gap-0.5 border-b py-2 sm:grid-cols-[150px_1fr] sm:gap-3"
              >
                <dt className="text-muted-foreground">
                  {changes ? gt`Can make changes` : gt`Read only`}
                </dt>
                <dd className="m-0 flex min-w-0 flex-col gap-1">
                  {group.map((tool) => (
                    <div key={tool.name}>
                      <bdi>{tool.name}</bdi>
                      {tool.description && (
                        <span dir="auto" className="block text-xs text-muted-foreground">
                          {tool.description}
                        </span>
                      )}
                      {tool.answers && (
                        <span className="block text-xs font-semibold">
                          {gt`Can pass on your answers when ${{ server }} asks you to confirm. An “always allow” applies to all of Patchy.`}
                        </span>
                      )}
                    </div>
                  ))}
                </dd>
              </div>
            ) : null;
          })}
        </dl>
      ))}
    </>
  );
}

function AssistantRows(props: {
  readonly environmentId: EnvironmentId | null;
  readonly clock: Clock;
  readonly card: Extract<AssistantProposalCard, { kind: "assistant" }>;
  readonly id: string;
}) {
  const { card, clock } = props;

  const rows: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
    ["Its job", [card.job]],
    ["It never", [card.never]],
    ["It stays quiet when", [card.quietWhen]],
    ["It can reach", card.reach],
    // Create makes it run when asked; a schedule is the next card's to allow.
    card.runs.length === 0
      ? ["It runs", ["When you ask"]]
      : ["Proposed schedule", card.runs.map((when) => scheduleWhen(when, clock))],
    ["Agent", [card.agent]],
  ];
  return (
    <>
      <div className="flex items-center gap-2.5">
        <AssistantMark
          environmentId={props.environmentId}
          name={card.name}
          id={props.id}
          isDefault={false}
          size={30}
        />
        <b className="min-w-0 text-base font-bold break-words text-foreground">{card.name}</b>
      </div>
      <dl className="m-0 flex flex-col border-t border-border">
        {rows.map(([label, values]) => (
          <div
            key={label}
            className="grid grid-cols-1 gap-0.5 border-b border-border py-2 sm:grid-cols-[150px_1fr] sm:gap-3"
          >
            <dt className="text-xs text-muted-foreground sm:text-(length:--patchy-detail)">
              {label}
            </dt>
            <dd className="m-0 flex min-w-0 flex-col gap-1 break-words text-foreground">
              {values.map((value) => (
                <span key={value}>{value}</span>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function ScheduleRows(props: {
  readonly clock: Clock;
  readonly card: Extract<AssistantProposalCard, { kind: "schedules" }>;
}) {
  const { card, clock } = props;

  const gt = useGT();
  return (
    <>
      <b className="font-semibold text-foreground">
        {card.replaces
          ? gt`Replace “${{ title: card.replaces }}” and turn it on`
          : card.schedules.length > 1
            ? gt`Give ${{ name: card.name }} ${{ count: card.schedules.length }} schedules`
            : gt`Give ${{ name: card.name }} a schedule`}
      </b>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {card.schedules.map((schedule) => (
          <li
            key={`${schedule.firstRunAt}:${schedule.instruction}`}
            className="flex flex-col gap-0.5"
          >
            <span className="text-foreground">
              {schedule.when.type === "interval"
                ? scheduleWhen(schedule.when, clock)
                : gt`${{ schedule: scheduleWhen(schedule.when, clock) }}, first ${{ time: firstRun(schedule.firstRunAt, clock) }}`}
            </span>
            <span className="break-words text-muted-foreground">{schedule.instruction}</span>
            {schedule.check ? (
              <ScheduleCheck check={schedule.check} clock={clock} approval />
            ) : null}
          </li>
        ))}
      </ul>
    </>
  );
}

/** "Mon 7 Dec at 8:30", as the app writes times. */
function firstRun(iso: string, clock: Clock): string {
  const zone = clock.timeZone === undefined ? {} : { timeZone: clock.timeZone };
  const day = new Date(iso).toLocaleDateString(clock.locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    ...zone,
  });
  return `${day} at ${timeOfDay(iso, clock)}`;
}

/**
 * What became of the card, in one line. While they still exist, a made assistant and one that was
 * sent a message have Open.
 */
function Outcome(props: {
  readonly environmentId: EnvironmentId;
  readonly proposal: AssistantProposal;
}) {
  const { proposal } = props;
  const openThread = useOpenThread();
  const { assistants } = useAssistants(props.environmentId);
  const { card } = proposal;
  const made =
    proposal.state !== "created"
      ? null
      : (assistants?.find((assistant) =>
          card.kind === "message"
            ? assistant.threadId === card.toThreadId
            : card.kind === "assistant" && assistant.id === proposal.assistantId,
        ) ?? null);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span
        className={cn(
          "text-(length:--patchy-detail) font-semibold",
          proposal.state === "created"
            ? "text-(--patchy-success) dark:text-(--patchy-success-light)"
            : "text-muted-foreground",
        )}
      >
        {proposalOutcome(proposal)}
      </span>
      {made !== null && made.threadId !== null ? (
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            if (made.threadId !== null) openThread(props.environmentId, made.threadId);
          }}
        >
          <T>Open</T>
        </Button>
      ) : null}
    </div>
  );
}
