// Patchy prototype: a Patchy page full-window, opened from the sidebar when no conversation is open.
import { createFileRoute } from "@tanstack/react-router";

import { PatchyFullPage } from "../patchy/PatchyFullPage";

function PatchyRouteView() {
  const { url } = Route.useSearch();
  return <PatchyFullPage key={url} url={url} />;
}

export const Route = createFileRoute("/_chat/patchy")({
  validateSearch: (raw: Record<string, unknown>): { url: string } => ({
    url: typeof raw.url === "string" ? raw.url : "",
  }),
  component: PatchyRouteView,
});
