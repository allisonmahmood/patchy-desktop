// Patchy prototype: where the screens go. A thread (an assistant's conversation, a run thread or a
// chat) opens in the base's chat view; an assistant's profile is a page of its own at
// `/patchy?assistant=<id>` (routes/_chat.patchy.tsx); Today is home (`/`).
import { scopeThreadRef } from "@patchy-desktop/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";

import { buildThreadRouteParams } from "~/threadRoutes";

/** Opens a thread on the computer it lives on (`environmentId`, from the item that names it). */
export function useOpenThread(): (environmentId: EnvironmentId, threadId: ThreadId) => void {
  const navigate = useNavigate();
  return (environmentId, threadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
}

export function useOpenProfile(): (environmentId: EnvironmentId, assistantId: string) => void {
  const navigate = useNavigate();
  return (environmentId, assistantId) =>
    void navigate({ to: "/patchy", search: { assistant: assistantId, computer: environmentId } });
}
