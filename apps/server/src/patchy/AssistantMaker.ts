// Patchy prototype: making another assistant from the default assistant's proposal. The proposal is
// checked, shown to the person through `ask` (the base's own approval, from the `make_assistant`
// tool in PatchyMakeAssistantTool.ts) and made only on their yes, from the very value the approval
// was rendered from. Nothing is kept between asking and acting: the proposal lives in the call.
import { PatchyAssistantError, ThreadId } from "@patchy-desktop/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { Approval } from "../mcp/McpClientInput.ts";
import { localTimeZone } from "./AssistantContext.ts";
import {
  describeWhen,
  type MakeAssistantInput,
  normalizeProposal,
  proposalState,
  refusalFor,
  renderApproval,
} from "./AssistantProposal.ts";
import { isDefaultConversation } from "./AssistantRegistry.ts";
import * as Assistants from "./Assistants.ts";
import * as AssistantSchedules from "./AssistantSchedules.ts";

/** Asks the person to approve `message`; an answer counts only for the `state` it was given for. */
export type Ask = (request: {
  readonly message: string;
  readonly state: string;
}) => Effect.Effect<Approval>;

export interface MakeOutcome {
  readonly made: boolean;
  /** For the agent to relay in its own words. */
  readonly message: string;
}

export const NOT_HERE =
  "make_assistant works only in the default assistant's own conversation. Here, just answer.";

const NOT_MADE: Record<Exclude<Approval, "accepted">, string> = {
  declined: "The person declined, so nothing was made. Carry on with the conversation.",
  unconfirmed:
    "No approval came back from the person for this proposal, so nothing was made. Call again to ask them.",
  unavailable:
    "This conversation's agent can't show the person an approval, so nothing was made. In a conversation on Claude or Codex it can be asked.",
  // Never read: the question is this call's answer, and the client calls again with the reply.
  asked: "Waiting for the person's answer.",
};

const invalid = (message: string) => new PatchyAssistantError({ reason: "invalid", message });

/**
 * Proposes a new assistant from the default assistant's conversation `threadId`, made only if the
 * person approves. Refused, with a reason to relay, anywhere else or when a check fails before
 * asking or again on acting. One approval covers its schedules too (see where they are made).
 */
export const makeFromProposal = Effect.fn("AssistantMaker.makeFromProposal")(function* (input: {
  readonly threadId: string;
  readonly proposal: MakeAssistantInput;
  readonly ask: Ask;
  readonly timeZone?: string;
}) {
  if (!isDefaultConversation(input.threadId)) return yield* invalid(NOT_HERE);
  const assistants = yield* Assistants.Assistants;
  const schedules = yield* AssistantSchedules.AssistantSchedules;
  const timeZone = input.timeZone ?? localTimeZone();

  const normalized = normalizeProposal(input.proposal);
  if ("refused" in normalized) return yield* invalid(normalized.refused);
  const proposal = normalized.ok;
  const facts = yield* assistants.proposalFacts;
  const refusal = refusalFor(proposal, {
    ...facts,
    now: DateTime.toEpochMillis(yield* DateTime.now),
  });
  if (refusal !== undefined) return yield* invalid(refusal);

  const answer = yield* input.ask({
    message: renderApproval(proposal, timeZone),
    state: proposalState(proposal),
  });
  if (answer !== "accepted")
    return { made: false, message: NOT_MADE[answer] } satisfies MakeOutcome;

  // Checked again inside, against what exists now.
  const made = yield* assistants.createProposed(proposal, ThreadId.make(input.threadId));
  // The approval showed when it runs, so it covers the schedules. To ask for them apart, leave them
  // out of the approval above and ask again here, with a state of their own.
  const runs = yield* Effect.forEach(proposal.schedules, (schedule) =>
    schedules.create({
      assistantId: made.id,
      when: schedule.when,
      instruction: schedule.instruction,
      title: schedule.title,
    }),
  ).pipe(
    // All of it or none of it: an assistant without the schedule that was approved isn't kept.
    Effect.tapError(() =>
      assistants
        .remove(made.id)
        .pipe(Effect.ignoreCause({ log: true, message: "A half-made assistant was left" })),
    ),
  );
  const when = runs.map(
    (run) =>
      `${describeWhen(run.when, timeZone)}${run.nextRunAt === null ? "" : `, first at ${run.nextRunAt}`}`,
  );
  return {
    made: true,
    message: `${made.name} is made and listed under Assistants. ${
      when.length === 0 ? "It runs only when asked." : `It runs ${when.join("; ")}.`
    }`,
  } satisfies MakeOutcome;
});
