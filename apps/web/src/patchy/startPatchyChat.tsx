// Patchy prototype: start a conversation with no project (the "No project" scratch project), the
// way New chat works outside developer mode (the sidebar's button and the palette).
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
