// Approval cards for assistants, schedules, connection access and messages between assistants
// (AssistantProposals.ts).
// A card is answered by its id, so an old card can never create what a newer one replaced.
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { McpServerName } from "./agentTools.ts";
import { ThreadId } from "./baseSchemas.ts";
import { AssistantId, PatchyAssistantError } from "./patchyAssistants.ts";
import { ApprovedAssistantCheck, AssistantScheduleWhen } from "./patchySchedules.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const PATCHY_PROPOSAL_WS_METHODS = {
  listAssistantProposals: "patchy.listAssistantProposals",
  answerConnectionAccess: "patchy.answerConnectionAccess",
  listConnectionGrants: "patchy.listConnectionGrants",
  removeConnectionGrant: "patchy.removeConnectionGrant",
  renewConnectionGrant: "patchy.renewConnectionGrant",
  answerAssistantProposal: "patchy.answerAssistantProposal",
} as const;

export const AssistantProposalId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
);

/** A new assistant as Create makes it. Every value is one paragraph the server already cleaned. */
export const AssistantProposalCardAssistant = Schema.Struct({
  kind: Schema.Literal("assistant"),
  name: Schema.String,
  job: Schema.String,
  never: Schema.String,
  quietWhen: Schema.String,
  /** What it can reach, one sentence each, worded by the server. */
  reach: Schema.Array(Schema.String),
  /** The agent, model and mode it runs in, worded by the server. */
  agent: Schema.String,
  /** When it runs by itself, approved on the schedules card that follows; empty: only when asked. */
  runs: Schema.Array(AssistantScheduleWhen),
});

/** An assistant's schedules as Allow makes them, each with its first run as the scheduler has it. */
export const AssistantProposalCardSchedules = Schema.Struct({
  kind: Schema.Literal("schedules"),
  /** The previous schedule's title, when Allow replaces and enables that one schedule. */
  replaces: Schema.optionalKey(Schema.String),
  /** The assistant they are for. */
  name: Schema.String,
  schedules: Schema.Array(
    Schema.Struct({
      when: AssistantScheduleWhen,
      instruction: Schema.String,
      firstRunAt: Schema.String,
      check: Schema.optionalKey(ApprovedAssistantCheck),
    }),
  ),
});

export const ConnectionAccessCard = Schema.Struct({
  kind: Schema.Literal("connection-access"),
  label: Schema.String,
  connections: Schema.Array(
    Schema.Struct({
      server: McpServerName,
      origin: Schema.String,
      tools: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          changes: Schema.Boolean,
          description: Schema.String,
          /** The app may pass on the person's answer when the connection asks them to confirm. */
          answers: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    }),
  ),
});

/**
 * A message from the assistant whose conversation the card is in to one with more access. Allow
 * sends `text` as it is, once.
 */
export const AssistantMessageCard = Schema.Struct({
  kind: Schema.Literal("message"),
  from: Schema.String,
  to: Schema.String,
  text: Schema.String,
  toThreadId: ThreadId,
  /** What `to` could do when the card was written. Allow sends nothing once it can do more. */
  toModes: Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }),
});
export type AssistantMessageCard = typeof AssistantMessageCard.Type;

export const ConnectionGrantRow = Schema.Struct({
  id: AssistantProposalId,
  label: Schema.String,
  server: Schema.NullOr(McpServerName),
  tools: Schema.Array(Schema.String),
  /** The tools whose confirmation questions the app may answer for the person. */
  answers: Schema.optionalKey(Schema.Array(Schema.String)),
  lastUsedAt: Schema.NullOr(Schema.String),
  state: Schema.Literals(["active", "signed-out", "changed", "removed", "paused"]),
  renewal: Schema.NullOr(Schema.String),
});
export type ConnectionGrantRow = typeof ConnectionGrantRow.Type;

export const AssistantProposalCard = Schema.Union([
  AssistantProposalCardAssistant,
  AssistantProposalCardSchedules,
  ConnectionAccessCard,
  AssistantMessageCard,
]);
export type AssistantProposalCard = typeof AssistantProposalCard.Type;

/**
 * `waiting` for the person; `created` (Create or Allow made or sent it); `declined` (Not now); `replaced`
 * (the person wrote to the assistant instead, so it may propose again); `stopped` (the
 * conversation stopped, or Patchy closed, before an answer); `failed` (`outcome` says why).
 */
export const AssistantProposalState = Schema.Literals([
  "waiting",
  "created",
  "declined",
  "replaced",
  "stopped",
  "failed",
]);
export type AssistantProposalState = typeof AssistantProposalState.Type;

export const AssistantProposal = Schema.Struct({
  id: AssistantProposalId,
  /** The conversation it was proposed in. */
  threadId: ThreadId,
  card: AssistantProposalCard,
  state: AssistantProposalState,
  /** Why it failed or stopped, in plain words; null otherwise. */
  outcome: Schema.NullOr(Schema.String),
  /** The assistant it made (an assistant card) or scheduled (a schedules card). */
  assistantId: Schema.NullOr(AssistantId),
  createdAt: Schema.String,
  decidedAt: Schema.NullOr(Schema.String),
});
export type AssistantProposal = typeof AssistantProposal.Type;

/** A conversation's cards, oldest first; or with `waiting`, every card still waiting. */
export const ListAssistantProposalsInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  waiting: Schema.optionalKey(Schema.Boolean),
  /** This client can read message cards. Left out of the list for older ones, which can't. */
  messages: Schema.optionalKey(Schema.Boolean),
});
export type ListAssistantProposalsInput = typeof ListAssistantProposalsInput.Type;

export const AssistantProposalList = Schema.Struct({
  proposals: Schema.Array(AssistantProposal),
});
export type AssistantProposalList = typeof AssistantProposalList.Type;

/**
 * Create (`create: true`) or Not now. Refused (`invalid`) once the card no longer waits; answers the
 * card as it stands once what Create does has finished.
 */
export const AnswerAssistantProposalInput = Schema.Struct({
  id: AssistantProposalId,
  create: Schema.Boolean,
  /** This client's card says when an app may pass on the person's answers. Older ones don't. */
  showsAnswers: Schema.optionalKey(Schema.Boolean),
});
export type AnswerAssistantProposalInput = typeof AnswerAssistantProposalInput.Type;

const errors = Schema.Union([PatchyAssistantError, EnvironmentAuthorizationError]);
const M = PATCHY_PROPOSAL_WS_METHODS;

export const PATCHY_PROPOSAL_RPCS = [
  Rpc.make(M.listAssistantProposals, {
    payload: ListAssistantProposalsInput,
    success: AssistantProposalList,
    error: errors,
  }),
  Rpc.make(M.answerConnectionAccess, {
    payload: AnswerAssistantProposalInput,
    success: AssistantProposal,
    error: errors,
  }),
  Rpc.make(M.listConnectionGrants, {
    payload: Schema.Struct({}),
    success: Schema.Array(ConnectionGrantRow),
    error: errors,
  }),
  Rpc.make(M.removeConnectionGrant, {
    payload: Schema.Struct({ id: AssistantProposalId }),
    success: Schema.Void,
    error: errors,
  }),
  Rpc.make(M.renewConnectionGrant, {
    payload: Schema.Struct({
      id: AssistantProposalId,
      server: McpServerName,
      binding: Schema.String,
    }),
    success: Schema.Void,
    error: errors,
  }),
  Rpc.make(M.answerAssistantProposal, {
    payload: AnswerAssistantProposalInput,
    success: AssistantProposal,
    error: errors,
  }),
] as const;

/**
 * `@` in the composer mentions an assistant or a patch with a context record of one of these kinds.
 * An assistant's record carries `MentionedAssistant`, which the server swaps for what the
 * conversation may know of it (its name and job, never its reach or memory); a patch's carries the
 * text the agent reads.
 */
export const PATCHY_ASSISTANT_MENTION_KIND = "patchy-assistant";
export const PATCHY_PATCH_MENTION_KIND = "patchy-patch";
export const MentionedAssistant = Schema.Struct({ assistantId: AssistantId });
export type MentionedAssistant = typeof MentionedAssistant.Type;
