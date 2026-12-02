// Patchy prototype: a Patchy page full-window, opened from the sidebar when no conversation is open
// (`?url=`), or an assistant's profile (`?assistant=`).
import { createFileRoute } from "@tanstack/react-router";

import { PatchyAssistantProfile } from "../patchy/PatchyAssistantProfile";
import { PatchyFullPage } from "../patchy/PatchyFullPage";

function PatchyRouteView() {
  const { url = "", assistant } = Route.useSearch();
  if (assistant !== undefined) {
    return <PatchyAssistantProfile key={assistant} assistantId={assistant} />;
  }
  return <PatchyFullPage key={url} url={url} />;
}

export const Route = createFileRoute("/_chat/patchy")({
  validateSearch: (raw: Record<string, unknown>): { url?: string; assistant?: string } => ({
    ...(typeof raw.url === "string" ? { url: raw.url } : {}),
    ...(typeof raw.assistant === "string" ? { assistant: raw.assistant } : {}),
  }),
  component: PatchyRouteView,
});
