// Patchy prototype: scheduled runs in their assistant's conversation (`patchyRunCards.logic.ts`): a
// card with Reply (the next message carries the run's summary) and View run (its steps, read only),
// or a waiting run's card, answered or cancelled in place. Hooks: MessagesTimeline.tsx, ChatView.tsx
// (the Replying banner), UserMessageContextChips.tsx (a reply's chip).
import { parseScopedThreadKey } from "@patchy-desktop/client-runtime/environment";
import {
  ASSISTANT_CARD_REPLY_KIND,
  type AssistantCard,
  type AssistantRun,
  type EnvironmentId,
} from "@patchy-desktop/contracts";
import { ReplyIcon } from "lucide-react";
import { useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import type { MessagesTimelineRow } from "~/components/chat/MessagesTimeline.logic";
import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { ContextChipShell } from "~/components/contextChipParts";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  assistantCardsQuery,
  assistantRunStepsQuery,
  assistantRunsQuery,
  assistantsQuery,
  cancelAssistantCardReply,
  replyToAssistantCard,
} from "./patchyAssistants";
import { useWaitingThreads } from "./patchyNeedsYou";
import { placeRunItems, type RunItem, runItemId, runItems } from "./patchyRunCards.logic";
import { useDeveloperMode } from "./patchyState";
import { Card, CardHead, RunWaitControls, WaitingCard } from "./PatchyToday";

/** A run's row in the base's timeline (a member of `MessagesTimelineRow`). */
export interface PatchyRunTimelineRow {
  readonly kind: "patchy-run";
  readonly id: string;
  readonly createdAt: string;
  readonly item: RunItem;
}

const NO_CARDS: ReadonlyArray<AssistantCard> = [];
const NO_RUNS: ReadonlyArray<AssistantRun> = [];

/** The assistant whose conversation `threadKey` is, outside developer mode, with its cards and runs. */
function useConversationRuns(threadKey: string | null) {
  const developerMode = useDeveloperMode();
  const environmentId = usePrimaryEnvironmentId();
  const ref = threadKey === null ? null : parseScopedThreadKey(threadKey);
  const own = ref !== null && environmentId !== null && ref.environmentId === environmentId;
  // In developer mode, or on another computer's thread, nothing is asked for.
  const assistants =
    useEnvironmentQuery(
      developerMode || !own || environmentId === null
        ? null
        : assistantsQuery({ environmentId, input: {} }),
    ).data?.assistants ?? null;
  const assistant =
    !own || assistants === null
      ? null
      : (assistants.find((entry) => entry.threadId === ref.threadId) ?? null);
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
  return {
    assistant,
    environmentId,
    cards: cards?.cards ?? NO_CARDS,
    replyingTo: cards?.replyingTo ?? null,
    active,
  };
}

/**
 * The timeline's rows with the assistant's run cards where they happened; the rows as they are in
 * any other thread, or in developer mode. Hook: MessagesTimeline.tsx, before its stable rows.
 */
export function usePatchyTimelineRows(
  rows: MessagesTimelineRow[],
  threadKey: string,
): MessagesTimelineRow[] {
  const { cards, active } = useConversationRuns(threadKey);
  const items = runItems(cards, active);
  if (items.length === 0) return rows;
  return placeRunItems(
    rows,
    items,
    (row) => (row.kind === "message" && row.message.role === "user" ? row.createdAt : null),
    (item): MessagesTimelineRow => ({
      kind: "patchy-run",
      id: runItemId(item),
      createdAt: item.at,
      item,
    }),
  );
}

/** A run's row in the timeline. Hook: MessagesTimeline.tsx's row renderer. */
export function PatchyRunRow(props: { readonly row: PatchyRunTimelineRow }) {
  const environmentId = usePrimaryEnvironmentId();
  const { item } = props.row;
  const assistantId = item.kind === "card" ? item.card.assistantId : item.run.assistantId;
  if (environmentId === null) return null;
  return (
    <div className="w-full">
      {item.kind === "card" ? (
        <RunCard card={item.card} environmentId={environmentId} assistantId={assistantId} />
      ) : (
        <WaitingRun run={item.run} />
      )}
    </div>
  );
}

function RunCard(props: {
  readonly card: AssistantCard;
  readonly environmentId: EnvironmentId;
  readonly assistantId: string;
}) {
  const { card, environmentId } = props;
  const [open, setOpen] = useState(false);
  const reply = useAtomCommand(replyToAssistantCard, { reportFailure: false });
  const replyingTo =
    useEnvironmentQuery(
      assistantCardsQuery({
        environmentId,
        input: { assistantId: props.assistantId, includeAcknowledged: true },
      }),
    ).data?.replyingTo ?? null;
  const body =
    card.kind === "attention"
      ? card.summary
      : card.kind === "unreported"
        ? "Finished without a report."
        : (card.error ?? "It didn't finish.");
  return (
    <Card
      className={cn(
        "border-l-[3px]",
        card.kind === "failed" || card.kind === "timed_out"
          ? "border-l-destructive"
          : "border-l-[#ffbf35]",
      )}
    >
      <CardHead assistant={null} title={card.scheduleTitle} at={card.finishedAt} />
      <p className="whitespace-pre-line text-foreground">{body}</p>
      <div className="flex flex-wrap items-center gap-2">
        {replyingTo === card.id ? (
          <span className="text-xs text-muted-foreground">Replying</span>
        ) : card.acknowledgedAt === null ? (
          <Button
            size="xs"
            variant="outline"
            onClick={async () => {
              const result = await reply({ environmentId, input: { id: card.id } });
              if (result._tag === "Failure") {
                toastManager.add({ type: "error", title: "Couldn't reply to it" });
                return;
              }
              focusComposer();
            }}
          >
            <ReplyIcon className="size-3" />
            Reply
          </Button>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={open}
          onClick={() => setOpen((shown) => !shown)}
        >
          {open ? "Hide run" : "View run"}
        </Button>
      </div>
      {open ? <RunSteps runId={card.id} environmentId={environmentId} /> : null}
    </Card>
  );
}

/** What the run did, read only, in order. */
function RunSteps(props: { readonly runId: string; readonly environmentId: EnvironmentId }) {
  const query = useEnvironmentQuery(
    assistantRunStepsQuery({ environmentId: props.environmentId, input: { id: props.runId } }),
  );
  const steps = query.data?.steps ?? null;
  if (query.error !== null && steps === null) {
    return <p className="text-xs text-muted-foreground">{query.error}</p>;
  }
  if (steps === null) return null;
  if (steps.length === 0) return <p className="text-xs text-muted-foreground">Nothing to show.</p>;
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
            `Asked: ${step.text}`
          ) : (
            step.text
          )}
        </li>
      ))}
    </ol>
  );
}

/** A run waiting on the person: Today's card for it, or until its request is read, a plain one. */
function WaitingRun(props: { readonly run: AssistantRun }) {
  const { run } = props;
  const entry = useWaitingThreads().find((waiting) => waiting.shell.id === run.runThreadId);
  if (entry !== undefined) {
    return <WaitingCard entry={entry} assistant={null} run={run} title={run.scheduleTitle} />;
  }
  return (
    <Card>
      <CardHead assistant={null} title={run.scheduleTitle} at={run.waitingSince ?? run.startedAt} />
      <p className="text-foreground">Waiting for you.</p>
      <div className="flex flex-wrap items-center gap-2">
        <RunWaitControls run={run} />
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
 * "Replying to <card>" above the composer while a card is armed, with Cancel. Hook: ChatView.tsx's
 * composer banners.
 */
export function usePatchyComposerBanners(
  threadKey: string | null,
): ReadonlyArray<ComposerBannerStackItem> {
  const { assistant, environmentId, cards, replyingTo } = useConversationRuns(threadKey);
  const cancel = useAtomCommand(cancelAssistantCardReply, { reportFailure: false });
  const card = cards.find((entry) => entry.id === replyingTo);
  if (assistant === null || environmentId === null || card === undefined) return [];
  return [
    replyBanner(card, () => void cancel({ environmentId, input: { assistantId: assistant.id } })),
  ];
}

const replyBanner = (card: AssistantCard, onDismiss: () => void): ComposerBannerStackItem => ({
  id: "patchy-card-reply",
  variant: "default",
  icon: <ReplyIcon />,
  title: "Replying to",
  description: card.scheduleTitle,
  dismissLabel: "Cancel reply",
  onDismiss,
});

/**
 * The chip a reply's message shows for its card, by the card's title; null for any other kind the
 * base doesn't know. Hook: UserMessageContextChips.tsx's fallback.
 */
export function patchyContextChip(kind: string, label: string) {
  return kind === ASSISTANT_CARD_REPLY_KIND ? (
    <ContextChipShell icon={<ReplyIcon />} label={label} aria-label={`Reply to ${label}`} />
  ) : null;
}
