// Patchy prototype: the cards of what the default assistant proposes (make_assistant), for its
// conversation and Today's Needs you (packages/contracts/src/patchyProposals.ts). Asked again when
// the server says something changed and on focus, as schedules are; never on a timer.
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@patchy-desktop/client-runtime/state/runtime";
import { type AssistantProposal, ThreadId, WS_METHODS } from "@patchy-desktop/contracts";

import { connectionAtomRuntime } from "~/connection/runtime";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";

import { changedOrFocus } from "./patchyAssistants";
import { useDeveloperMode } from "./patchyState";

export const assistantProposalsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:assistant-proposals",
  tag: WS_METHODS.listAssistantProposals,
  staleTimeMs: 5_000,
  refreshTrigger: ({ environmentId }) => changedOrFocus(environmentId),
});

export const answerAssistantProposal = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:answer-assistant-proposal",
  tag: WS_METHODS.answerAssistantProposal,
});

const NONE: ReadonlyArray<AssistantProposal> = [];

/** Every card of the conversation `threadId` (one of this app's own threads), oldest first. */
export function useConversationProposals(
  threadId: string | null,
): ReadonlyArray<AssistantProposal> {
  const environmentId = usePrimaryEnvironmentId();
  const developerMode = useDeveloperMode();
  return (
    useEnvironmentQuery(
      environmentId === null || threadId === null || developerMode
        ? null
        : assistantProposalsQuery({ environmentId, input: { threadId: ThreadId.make(threadId) } }),
    ).data?.proposals ?? NONE
  );
}

/** Every card still waiting for the person, for Needs you and the sidebar's count. */
export function useWaitingProposals(): ReadonlyArray<AssistantProposal> {
  const environmentId = usePrimaryEnvironmentId();
  return (
    useEnvironmentQuery(
      environmentId === null
        ? null
        : assistantProposalsQuery({ environmentId, input: { waiting: true } }),
    ).data?.proposals ?? NONE
  );
}
