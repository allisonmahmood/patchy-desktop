// Patchy prototype: start a conversation with no project (the "No project" scratch project), the
// way New chat works outside developer mode.
import { useEffect, useRef } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useScratchProject } from "~/hooks/useScratchProject";
import { usePrimaryEnvironmentId } from "~/state/environments";

/** Returns false while no environment can host a no-project chat yet. */
export function useStartPatchyChat(): () => boolean {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { scratchEnvironmentId, startScratchThread } = useScratchProject();
  return () => {
    const environmentId = scratchEnvironmentId(primaryEnvironmentId);
    if (environmentId === null) return false;
    void startScratchThread(environmentId);
    return true;
  };
}

/**
 * Rendered where the base app shows the empty home: opens a new no-project chat instead, once first-run
 * setup is done. Before then the home route must stay put, since setup opens only from there.
 */
export function PatchyStartChat() {
  const start = useStartPatchyChat();
  const onboarded = useClientSettings((settings) => settings.onboardingCompletedAt !== null);
  const startedRef = useRef(false);
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- starts one chat once an environment can host it
  useEffect(() => {
    if (onboarded && !startedRef.current) startedRef.current = start();
  });
  return null;
}
