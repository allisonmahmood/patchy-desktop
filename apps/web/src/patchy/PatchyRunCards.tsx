// Access cards in any conversation. Assistants also show assistant and schedule proposals,
// run cards with Reply and View run, waiting runs and fresh starts. Hooks:
// MessagesTimeline.tsx, ChatView.tsx (Replying and starts-fresh banners), useComposerSend.ts (the
// card and @ mentions on the message), UserMessageContextChips.tsx (chips).
import { mSource as m, T, msg, useGT } from "gt-react";
import { parseScopedThreadKey } from "@patchy-desktop/client-runtime/environment";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type {
  ComposerContextRecord,
  OrchestrationMessageContext,
} from "@patchy-desktop/contracts/composerContext";
import type { OrchestrationV2ProjectedTurnItem } from "@patchy-desktop/contracts/orchestrationV2";
import {
  ASSISTANT_CARD_REPLY_KIND,
  type AssistantCard,
  type AssistantRun,
  type AssistantSchedule,
} from "@patchy-desktop/contracts/patchy";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@patchy-desktop/shared/composerContextReferences";
import { ReplyIcon } from "lucide-react";
import { useState } from "react";
import { create } from "zustand";

import ChatMarkdown from "~/components/ChatMarkdown";
import type { MessagesTimelineRow } from "~/components/chat/MessagesTimeline.logic";
import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { ContextChipShell } from "~/components/contextChipParts";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";

import { useEnvironmentQuery } from "~/state/query";

import {
  assistantCardsQuery,
  assistantRunStepsQuery,
  assistantRunsQuery,
  assistantSchedulesQuery,
  assistantsQuery,
} from "./patchyAssistants";
import { FreshStartDivider, useConversationResets, useFreshStartBanner } from "./PatchyFreshStart";
import { mentionRecords } from "@patchy-desktop/client-runtime/patchy/mentions";
import { patchyMentionChip } from "./PatchyMentions";
import { useWaitingThreads } from "./patchyNeedsYou";
import { ProposalCard } from "./PatchyProposalCard";
import { useConversationProposals } from "./patchyProposals";
import {
  placeRunItems,
  proposalItems,
  replyCard,
  type RunItem,
  runItemId,
  runItems,
} from "@patchy-desktop/client-runtime/patchy/runCards";
import { useDeveloperMode } from "./patchyState";
import { Card, CardHead, RunWaitControls, WaitingCard } from "./PatchyToday";
import { type FreshStartItem, withFreshStarts } from "./patchyUpkeep.logic";

/**
 * A run's or a proposal's row in the base's timeline (a member of `MessagesTimelineRow`), or the
 * line where the conversation started fresh.
 */
export interface PatchyRunTimelineRow {
  readonly kind: "patchy-run";
  readonly id: string;
  readonly createdAt: string;
  readonly item: RunItem | FreshStartItem;
  /** The conversation it sits in, whose composer its Reply arms. */
  readonly threadKey: string;
}

const NO_CARDS: ReadonlyArray<AssistantCard> = [];
const NO_RUNS: ReadonlyArray<AssistantRun> = [];
const NO_SCHEDULES: ReadonlyArray<AssistantSchedule> = [];

/**
 * The assistant whose conversation `threadKey` is, outside developer mode, with its cards, runs and
 * schedules.
 */
function useConversationRuns(threadKey: string | null) {
  const developerMode = useDeveloperMode();
  const ref = threadKey === null || developerMode ? null : parseScopedThreadKey(threadKey);
  const environmentId = ref?.environmentId ?? null;
  const assistants = useEnvironmentQuery(
    environmentId === null ? null : assistantsQuery({ environmentId, input: {} }),
  ).data?.assistants;
  const assistant = assistants?.find((entry) => entry.threadId === ref?.threadId) ?? null;
  const input = assistant === null || environmentId === null ? null : { environmentId, assistant };
  const cards = useEnvironmentQuery(
    input === null
      ? null
      : assistantCardsQuery({
          environmentId: input.environmentId,
          input: { assistantId: input.assistant.id, includeAcknowledged: true },
        }),
  ).data;
  const active =
    useEnvironmentQuery(
      input === null
        ? null
        : assistantRunsQuery({
            environmentId: input.environmentId,
            input: { assistantId: input.assistant.id, active: true },
          }),
    ).data?.runs ?? NO_RUNS;
  // This assistant's on this computer: another can hold a copy of the same schedule.
  const schedules =
    useEnvironmentQuery(
      input === null
        ? null
        : assistantSchedulesQuery({
            environmentId: input.environmentId,
            input: { assistantId: input.assistant.id },
          }),
    ).data?.schedules ?? NO_SCHEDULES;
  return { assistant, environmentId, cards: cards?.cards ?? null, active, schedules };
}

/** The card each conversation's composer replies to, by thread key; only this window knows it. */
const useArmedReplies = create<{ readonly armed: Readonly<Record<string, AssistantCard>> }>(() => ({
  armed: {},
}));
const armReply = (threadKey: string, card: AssistantCard) =>
  useArmedReplies.setState((state) => ({ armed: { ...state.armed, [threadKey]: card } }));
const cancelReply = (threadKey: string) =>
  useArmedReplies.setState((state) => ({
    armed: Object.fromEntries(Object.entries(state.armed).filter(([key]) => key !== threadKey)),
  }));

/**
 * The card the conversation's composer replies to: armed there, still its assistant's and not yet
 * replied. The banner and the send both read this, so the card goes only with a message the person
 * saw "Replying to" over; outside an assistant's conversation, or in developer mode, there is none.
 */
function useComposerReply(threadKey: string | null): AssistantCard | null {
  const { cards, schedules } = useConversationRuns(threadKey);
  const armed = useArmedReplies((state) =>
    threadKey === null ? undefined : state.armed[threadKey],
  );
  return replyCard(armed, cards, schedules);
}

/**
 * The record a message carries when it replies to a card: the card's id only; the server swaps it
 * for the run's report once it has checked the card. Hook: useComposerSend.ts.
 */
export function usePatchyReplyRecord(threadKey: string): ComposerContextRecord | null {
  const card = useComposerReply(threadKey);
  if (card === null) return null;
  const kind = ASSISTANT_CARD_REPLY_KIND;
  return {
    version: 1,
    kind,
    contextId: toKindScopedComposerContextId(kind, card.id),
    label: sanitizeComposerContextLabel(card.scheduleTitle, kind),
    payload: { cardId: card.id },
  };
}

/**
 * A message's context with the reply's record added, when it carries one, and a record for each `@`
 * mention of an assistant or a patch in its `text` (client-runtime/patchy/mentions).
 */
export function withPatchyReply(
  record: ComposerContextRecord | null,
  context: OrchestrationMessageContext | undefined,
  text: string,
): OrchestrationMessageContext | undefined {
  const existing = context?.records ?? [];
  const added = [...(record === null ? [] : [record]), ...mentionRecords(text, existing)];
  return added.length === 0
    ? context
    : { ...context, version: 1, records: [...existing, ...added] };
}

/** The message whose turn started fresh, by the base's own marker on it; null for any other row. */
const freshMessageId = (row: MessagesTimelineRow) =>
  row.kind === "message" &&
  row.projectedItem?.item.type === "user_message" &&
  row.projectedItem.item.freshContext === true
    ? row.projectedItem.item.messageId
    : null;

// One unmarked copy per projected item, so the base's stable rows see the same object each time.
const unmarkedItems = new WeakMap<
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProjectedTurnItem
>();

/** The message without the base's own "New session" line, which ours replaces. */
function unmarkFresh(row: MessagesTimelineRow): MessagesTimelineRow {
  if (row.kind !== "message" || row.projectedItem?.item.type !== "user_message") return row;
  const projected = row.projectedItem;
  let unmarked = unmarkedItems.get(projected);
  if (unmarked === undefined) {
    const { freshContext: _fresh, ...item } = row.projectedItem.item;
    unmarked = { ...projected, item };
    unmarkedItems.set(projected, unmarked);
  }
  return { ...row, projectedItem: unmarked };
}

/**
 * Place proposals in the calling conversation. Assistant conversations also get run cards
 * and a line where they started fresh outside developer mode. Hook:
 * MessagesTimeline.tsx, before its stable rows.
 */
export function usePatchyTimelineRows(
  rows: MessagesTimelineRow[],
  threadKey: string,
): MessagesTimelineRow[] {
  const { assistant, environmentId, cards, active } = useConversationRuns(threadKey);
  const ref = parseScopedThreadKey(threadKey);
  const all = useConversationProposals(ref?.environmentId ?? null, ref?.threadId ?? null);
  const proposals =
    assistant === null ? all.filter((p) => p.card.kind === "connection-access") : all;
  const resets = useConversationResets(environmentId, assistant);
  if (assistant === null && proposals.length === 0) return rows;
  const items = runItems(cards ?? NO_CARDS, active);
  const toRow = (item: RunItem): MessagesTimelineRow => ({
    kind: "patchy-run",
    id: runItemId(item),
    createdAt: item.at,
    item,
    threadKey,
  });
  // A run's card sits before the person's next message; a proposal's, inside the agent's turn
  // that made it, before the next message of either.
  const withRuns =
    items.length === 0
      ? rows
      : placeRunItems(
          rows,
          items,
          (row) => (row.kind === "message" && row.message.role === "user" ? row.createdAt : null),
          toRow,
        );
  const withProposals =
    proposals.length === 0
      ? withRuns
      : placeRunItems(
          withRuns,
          proposalItems(proposals),
          (row) => (row.kind === "message" ? row.createdAt : null),
          toRow,
        );
  if (assistant === null) return withProposals;
  // Last, so a card from before the fresh start sits above its line.
  return withFreshStarts(
    withProposals,
    freshMessageId,
    (messageId, row) => ({
      kind: "patchy-run",
      id: `patchy-fresh:${messageId}`,
      createdAt: row.createdAt ?? "",
      item: {
        kind: "fresh",
        at: row.createdAt ?? "",
        messageId,
        reset: resets.get(messageId) ?? null,
      },
      threadKey,
    }),
    unmarkFresh,
  );
}

/** A run's row in the timeline. Hook: MessagesTimeline.tsx's row renderer. */
export function PatchyRunRow(props: { readonly row: PatchyRunTimelineRow }) {
  const environmentId = parseScopedThreadKey(props.row.threadKey)?.environmentId ?? null;
  const { item, threadKey } = props.row;
  if (environmentId === null) return null;
  return (
    <div className="w-full">
      {item.kind === "fresh" ? (
        <FreshStartDivider item={item} />
      ) : item.kind === "proposal" ? (
        <ProposalCard environmentId={environmentId} proposal={item.proposal} />
      ) : item.kind === "card" ? (
        <RunCard card={item.card} environmentId={environmentId} threadKey={threadKey} />
      ) : (
        <WaitingRun environmentId={environmentId} run={item.run} />
      )}
    </div>
  );
}

function RunCard(props: {
  readonly card: AssistantCard;
  readonly environmentId: EnvironmentId;
  readonly threadKey: string;
}) {
  const gt = useGT();
  const { card, environmentId } = props;
  const [open, setOpen] = useState(false);
  const replyingTo = useComposerReply(props.threadKey)?.id ?? null;
  const body =
    card.kind === "attention"
      ? card.summary
      : card.kind === "unreported"
        ? "Finished without a report."
        : (card.error ?? "It didn't finish.");
  return (
    <Card
      className={cn(
        "border-l-3",
        card.kind === "failed" || card.kind === "timed_out"
          ? "border-l-destructive"
          : "border-l-(--patchy-attention)",
      )}
    >
      <CardHead assistant={null} title={card.scheduleTitle} at={card.finishedAt} />
      <p className="whitespace-pre-line text-foreground">{body}</p>
      <div className="flex flex-wrap items-center gap-2">
        {replyingTo === card.id ? (
          <span className="text-xs text-muted-foreground">
            <T>Replying</T>
          </span>
        ) : card.acknowledgedAt === null ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              armReply(props.threadKey, card);
              focusComposer();
            }}
          >
            <ReplyIcon className="size-3" />
            <T>Reply</T>
          </Button>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={open}
          onClick={() => setOpen((shown) => !shown)}
        >
          {open ? gt`Hide run` : gt`View run`}
        </Button>
      </div>
      {open ? <RunSteps runId={card.id} environmentId={environmentId} /> : null}
    </Card>
  );
}

/** What the run did, read only, in order. */
function RunSteps(props: { readonly runId: string; readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    assistantRunStepsQuery({ environmentId: props.environmentId, input: { id: props.runId } }),
  );
  const steps = query.data?.steps ?? null;
  if (query.error !== null && steps === null) {
    return <p className="text-xs text-muted-foreground">{query.error}</p>;
  }
  if (steps === null) return null;
  if (steps.length === 0)
    return (
      <p className="text-xs text-muted-foreground">
        <T>Nothing to show.</T>
      </p>
    );
  return (
    <ol className="flex flex-col gap-1.5 rounded-lg bg-muted px-3 py-2 text-xs text-secondary-foreground">
      {steps.map((step, index) => (
        // Steps never reorder: a run's steps are read once it has ended.
        // oxlint-disable-next-line react/no-array-index-key -- steps carry no id of their own
        <li key={index} className={step.failed || step.kind === "error" ? "text-destructive" : ""}>
          {step.kind === "said" ? (
            <div className="text-sm text-foreground">
              <ChatMarkdown text={step.text} cwd={undefined} environmentId={props.environmentId} />
            </div>
          ) : step.kind === "asked" ? (
            gt`Asked: ${{ question: step.text }}`
          ) : (
            step.text
          )}
        </li>
      ))}
    </ol>
  );
}

/** A run waiting on the person: Today's card for it, or until its request is read, a plain one. */
function WaitingRun(props: { readonly environmentId: EnvironmentId; readonly run: AssistantRun }) {
  const { run } = props;
  const entry = useWaitingThreads().find(
    (waiting) =>
      waiting.shell.environmentId === props.environmentId && waiting.shell.id === run.runThreadId,
  );
  const [cancelling, setCancelling] = useState(false);
  if (entry !== undefined) {
    return <WaitingCard entry={entry} assistant={null} run={run} title={run.scheduleTitle} />;
  }
  return (
    <Card>
      <CardHead assistant={null} title={run.scheduleTitle} at={run.waitingSince ?? run.startedAt} />
      <p className="text-foreground">
        <T>Waiting for you.</T>
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <RunWaitControls
          environmentId={props.environmentId}
          run={run}
          stopping={cancelling || run.status === "stopping"}
          onCancelling={setCancelling}
        />
      </div>
    </Card>
  );
}

/** Puts the caret in the conversation's composer, so the reply can be typed at once. */
function focusComposer() {
  const editor = document.querySelector<HTMLElement>('[data-testid="composer-editor"]');
  const field = editor?.matches("[contenteditable]")
    ? editor
    : editor?.querySelector<HTMLElement>("[contenteditable]");
  field?.focus();
}

/**
 * "Replying to <card>" above the composer while the composer replies to a card, with Cancel reply,
 * and "Your next message starts fresh" while the assistant is set to. Hook: ChatView.tsx's composer
 * banners, on each of its paths.
 */
export function usePatchyComposerBanners(
  threadKey: string | null,
): ReadonlyArray<ComposerBannerStackItem> {
  const card = useComposerReply(threadKey);
  const fresh = useFreshStartBanner(threadKey);
  return [
    ...(card === null || threadKey === null
      ? []
      : [replyBanner(card, () => cancelReply(threadKey))]),
    ...(fresh === null ? [] : [fresh]),
  ];
}

const replyBanner = (card: AssistantCard, onDismiss: () => void): ComposerBannerStackItem => ({
  id: "patchy-card-reply",
  variant: "default",
  icon: <ReplyIcon />,
  title: m(msg("Replying to")),
  description: card.scheduleTitle,
  dismissLabel: m(msg("Cancel reply")),
  onDismiss,
});

/** A message `{text, context}` with a record for each of its `@` chips (a side chat's send). */
export function withPatchyMentions<
  M extends { readonly text: string; readonly context?: OrchestrationMessageContext },
>(message: M): M {
  const context = withPatchyReply(null, message.context, message.text);
  return context === undefined ? message : { ...message, context };
}

/**
 * The chip a reply's message shows for its card, by the card's title, or for an `@` mention; null
 * for any other kind the base doesn't know. Hook: UserMessageContextChips.tsx's fallback.
 */
export function patchyContextChip(kind: string, label: string) {
  return kind === ASSISTANT_CARD_REPLY_KIND ? (
    <ContextChipShell
      icon={<ReplyIcon />}
      label={label}
      aria-label={m(msg`Reply to ${{ label }}`)}
    />
  ) : (
    patchyMentionChip(kind, label)
  );
}
