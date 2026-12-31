// A message from one assistant to another with more access, once the person allows it: what of it a
// card can show, and how Allow sends exactly that. PatchyMessageGate.ts asks for the card and
// AssistantProposals.ts keeps it.
import { CommandId, MessageId, type ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import { withMessageSenderNote } from "@patchy-desktop/contracts/orchestrationV2";
import { type AssistantMessageCard, PatchyAssistantError } from "@patchy-desktop/contracts/patchy";
import { projectComposerContextForProvider } from "@patchy-desktop/shared/composerContextReferences";
import * as Effect from "effect/Effect";

import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { BLANK, UNDRAWN } from "./AssistantProposal.ts";

/** What a person can read on one card, in code points. */
const MESSAGE_MAX = 4_000;

const SENT_BY_AGENT = { createdBy: "agent", creationSource: "mcp" } as const;

/**
 * The message as the card shows it and Allow sends it: its lines kept, and everything a screen
 * doesn't draw dropped, so nothing is sent that the person couldn't see. Or why it can't be asked.
 */
export function messageText(
  raw: string,
  senderThreadId: ThreadId,
): { readonly text: string } | { readonly refused: string } {
  const text = raw
    .toWellFormed()
    .replaceAll(/\r\n?|[\u2028\u2029]/g, "\n")
    .replaceAll("\t", "  ")
    .replaceAll(UNDRAWN, (character) => (character === "\n" ? character : ""))
    .replaceAll(BLANK, "")
    .replaceAll(/\n\s*\n\s*\n/g, "\n\n")
    .trim();
  if (text === "") return { refused: "The message is empty." };
  if (Array.from(text).length > MESSAGE_MAX) {
    return {
      refused: `The person has to read it on a card, so keep it under ${MESSAGE_MAX} characters.`,
    };
  }
  // What the other agent will read. The base leaves a command without the line saying an agent sent
  // it, and spells out quotes and chips the card shows as links.
  const given = withMessageSenderNote(
    { ...SENT_BY_AGENT, senderThreadId },
    projectComposerContextForProvider({ text, records: [] }),
  );
  return given !== text && given.endsWith(text)
    ? { text }
    : {
        refused:
          "It can't start with a command or a skill, or hold a quote or context link. Write it out in words.",
      };
}

interface AllowedMessage {
  /** Its card's, which makes a second try the same message. */
  readonly id: string;
  /** The sending assistant's conversation, where a reply goes, also for one of its scheduled runs. */
  readonly senderThreadId: ThreadId;
  readonly card: AssistantMessageCard;
}

type Threads = ThreadManagement.ThreadManagementService["Service"];

const messageIdOf = (message: AllowedMessage) => MessageId.make(`patchy-message:${message.id}`);

const notSent = (message: string) => new PatchyAssistantError({ reason: "failed", message });

/** Whether the receiving conversation has the message; fails when that can't be told. */
export const messageArrived = (threads: Threads, message: AllowedMessage) =>
  threads.getMessagesById(message.card.toThreadId, [messageIdOf(message)]).pipe(
    Effect.map((found) => found.size > 0),
    Effect.mapError(() =>
      notSent(`${message.card.to}'s conversation couldn't be read. Try again.`),
    ),
  );

/** Sends an allowed message after whatever its assistant is doing, or fails with a line for the card. */
export const deliverMessage = Effect.fn("AssistantMessages.deliver")(function* (
  threads: Threads,
  message: AllowedMessage,
) {
  const { from, to, toThreadId, toModes, text } = message.card;
  const conversationOf = Effect.fnUntraced(function* (name: string, threadId: ThreadId) {
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(() => notSent(`${name} couldn't be reached.`)));
    return shell === null || shell.deletedAt !== null || shell.archivedAt !== null
      ? yield* notSent(`${name} was archived or deleted.`)
      : shell;
  });
  yield* conversationOf(from, message.senderThreadId);
  const target = yield* conversationOf(to, toThreadId);
  yield* threads
    .sendToThread({
      ...SENT_BY_AGENT,
      projectId: target.projectId,
      threadId: toThreadId,
      senderThreadId: message.senderThreadId,
      commandId: CommandId.make(`patchy-message:${message.id}`),
      messageId: messageIdOf(message),
      text,
      attachments: [],
      mode: "queue",
    })
    .pipe(
      // The base checks this again under its lock.
      Effect.provideService(DispatchModeLimit, toModes),
      Effect.tapError((error) => Effect.logWarning("An allowed message wasn't sent", { error })),
      Effect.mapError((error) =>
        notSent(
          error._tag === "OrchestratorThreadAboveModeLimitError"
            ? `${to} has more access now than when this was asked.`
            : `${to} couldn't take it.`,
        ),
      ),
    );
});
