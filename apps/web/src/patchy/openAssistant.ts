// Patchy prototype: where the screens go. A thread (an assistant's conversation, a run thread or a
// chat) opens in the base's chat view; an assistant's profile is a page of its own at
// `/patchy?assistant=<id>` (routes/_chat.patchy.tsx); Today is home (`/`).
import { scopeThreadRef } from "@patchy-desktop/client-runtime/environment";
import type { ThreadId } from "@patchy-desktop/contracts";
import { useNavigate } from "@tanstack/react-router";

import { usePrimaryEnvironmentId } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";

export function useOpenThread(): (threadId: ThreadId) => void {
  const navigate = useNavigate();
  const environmentId = usePrimaryEnvironmentId();
  return (threadId) => {
    if (environmentId === null) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };
}

export function useOpenProfile(): (assistantId: string) => void {
  const navigate = useNavigate();
  return (assistantId) => void navigate({ to: "/patchy", search: { assistant: assistantId } });
}
