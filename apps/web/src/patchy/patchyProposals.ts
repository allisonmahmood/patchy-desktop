// Patchy prototype: the cards of what an agent proposes, for its
// conversation and Today's Needs you (packages/contracts/src/patchyProposals.ts). Asked again when
// the server says something changed and on focus, as schedules are; never on a timer.
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@patchy-desktop/client-runtime/state/runtime";
import { ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import type { AssistantProposal } from "@patchy-desktop/contracts/patchy";
import { WS_METHODS } from "@patchy-desktop/contracts/rpc";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import { computerRows } from "./patchyComputers";
import { useEnvironmentQuery } from "~/state/query";

import { changedOrFocus } from "./patchyAssistants";

const assistantProposalsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistant-proposals",
  tag: WS_METHODS.listAssistantProposals,
  staleTimeMs: 5_000,
  refreshTrigger: ({ environmentId }) => changedOrFocus(environmentId),
});

export const answerAssistantProposal = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:answer-assistant-proposal",
  tag: WS_METHODS.answerAssistantProposal,
});

export const answerConnectionAccess = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:answer-connection-access",
  tag: WS_METHODS.answerConnectionAccess,
});

const NONE: ReadonlyArray<AssistantProposal> = [];

/** Every card of the conversation `threadId` (one of this app's own threads), oldest first. */
export function useConversationProposals(
  environmentId: EnvironmentId | null,
  threadId: string | null,
): ReadonlyArray<AssistantProposal> {
  return (
    useEnvironmentQuery(
      environmentId === null || threadId === null
        ? null
        : assistantProposalsQuery({
            environmentId,
            input: { threadId: ThreadId.make(threadId), messages: true },
          }),
    ).data?.proposals ?? NONE
  );
}

const waiting = computerRows(
  (environmentId) =>
    assistantProposalsQuery({ environmentId, input: { waiting: true, messages: true } }),
  (data) => data.proposals,
);

export function useWaitingProposals() {
  return useAtomValue(waiting);
}
