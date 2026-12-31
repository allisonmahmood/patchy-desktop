// Patchy prototype: how a proposal's card words what became of it, as a plain function.
import { mSource as m, msg } from "gt-i18n";
import type { AssistantProposal } from "@patchy-desktop/contracts/patchy";

/** What became of a card that no longer waits, in one line. */
export function proposalOutcome(proposal: AssistantProposal): string {
  const why = proposal.outcome === null ? "" : `: ${proposal.outcome}`;
  if (proposal.card.kind === "connection-access") {
    if (proposal.state === "waiting") return "";
    return proposal.state === "created"
      ? m(msg("Access allowed"))
      : m(msg`Access not granted${{ why }}`);
  }
  if (proposal.card.kind === "message") {
    switch (proposal.state) {
      case "waiting":
        return "";
      case "created":
        return m(msg`Sent to ${{ name: proposal.card.to }}`);
      default:
        return m(msg`Not sent${{ why }}`);
    }
  }
  if (proposal.card.kind === "assistant") {
    switch (proposal.state) {
      case "waiting":
        return "";
      case "created":
        return m(msg`${{ name: proposal.card.name }} joined your assistants`);
      case "declined":
        return m(msg("Not created"));
      case "replaced":
        return m(msg("Not created: you replied instead"));
      case "stopped":
      case "failed":
        return m(msg`Not created${{ why }}`);
    }
  }
  switch (proposal.state) {
    case "waiting":
      return "";
    case "created":
      return m(msg("Scheduled"));
    case "declined":
      return m(msg("Not scheduled"));
    case "replaced":
      return m(msg("Not scheduled: you replied instead"));
    case "stopped":
    case "failed":
      return m(msg`Not scheduled${{ why }}`);
  }
}
