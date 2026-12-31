// The base refuses a message to a conversation with more access than the sender's, so an assistant that
// read something bad can't steer one that can do more. Between two of the person's assistants they
// decide instead: the refused `pd_thread_send` leaves them a card with the exact message. Hook:
// McpToolAccess.ts, `writesThreads`, which handlers.ts passes this for `pd_thread_send` only.
import { ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@patchy-desktop/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadSendInput,
} from "@patchy-desktop/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { assertSameLink } from "../mcp/linkOrigin.ts";
import type { Caller } from "../mcp/threadAccess.ts";
import { messageText } from "./AssistantMessages.ts";
import * as AssistantProposals from "./AssistantProposals.ts";
import { assistantForThread } from "./AssistantRegistry.ts";

/** What a call does once refused because its target has more access. It never goes through. */
export type WhenAbove<P> = (call: {
  readonly params: P;
  readonly caller: Caller;
  readonly target: OrchestrationV2ThreadShell;
  readonly refused: OrchestratorMcpFailure;
}) => Effect.Effect<never, OrchestratorMcpFailure>;

/**
 * What a send does once the base refused it because its thread has more access. Between two of the
 * person's assistants it leaves them a card; anything else stays refused. It always fails, since
 * nothing was sent, and says what happens next.
 */
export const askToSend: WhenAbove<OrchestratorMcpThreadSendInput> = Effect.fn(
  "PatchyMessageGate.askToSend",
)(function* ({ params, caller, target, refused }) {
  const proposals = yield* Effect.serviceOption(AssistantProposals.AssistantProposals);
  const { thread } = caller.scope;
  const from = thread?.subagent ? undefined : assistantForThread(thread?.threadId);
  const to = assistantForThread(target.id);
  if (
    Option.isNone(proposals) ||
    from === undefined ||
    // Its own conversation, never a scheduled run's.
    to?.threadId !== target.id ||
    from.id === to.id ||
    target.archivedAt !== null
  ) {
    return yield* refused;
  }
  yield* assertSameLink(caller, target);
  const cannotAsk = (why: string) =>
    new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Not sent. This assistant has more access than you, so the person has to allow the message. ${why}`,
    });
  if (params.freshContext || params.outputSchema !== undefined) {
    return yield* cannotAsk("Send it without freshContext or outputSchema and they'll be asked.");
  }
  const message = messageText(params.message, ThreadId.make(from.threadId));
  if ("refused" in message) return yield* cannotAsk(message.refused);
  const card = yield* proposals.value
    .askToSend({
      from: from.id,
      to: to.id,
      text: message.text,
      toModes: { runtimeMode: target.runtimeMode, interactionMode: target.interactionMode },
    })
    .pipe(Effect.mapError((error) => cannotAsk(error.message)));
  return yield* new OrchestratorMcpFailure({
    code: refused.code,
    message: `Not sent yet. ${card.to} has more access than you, so the person has a card with your exact message, in your conversation and on Today. If they allow it, ${card.to} gets it as a new turn, even after you finish. Don't send it again, wait for it or ask them to pass it on.`,
  });
});
