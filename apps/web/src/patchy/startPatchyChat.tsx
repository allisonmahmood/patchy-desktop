// Patchy prototype: start a conversation with no project (the "No project" scratch project), the
// way New chat works outside developer mode (the sidebar's button and the palette).
import { useScratchProject } from "~/hooks/useScratchProject";
import { useGT } from "gt-react";
import { toastManager } from "~/components/ui/toast";
import { useEnvironmentIdentities } from "~/state/environments";
import { useWorkComputer } from "./patchyState";

/** Returns false while no environment can host a no-project chat yet. */
export function useStartPatchyChat(): () => boolean {
  const gt = useGT();
  const environmentId = useWorkComputer();
  const computers = useEnvironmentIdentities();
  const { scratchWorkspaceRootFor, startScratchThread } = useScratchProject();
  return () => {
    if (environmentId === null || scratchWorkspaceRootFor(environmentId) === null) {
      toastManager.add({
        type: "error",
        title: gt`This computer isn’t available for new chats.`,
        description:
          computers.length === 1 && computers[0]?.environmentId === environmentId
            ? gt`Check the connection or pair a computer in Settings → Environments.`
            : gt`Choose another computer in Settings → General → Patchy.`,
      });
      return false;
    }
    void startScratchThread(environmentId);
    return true;
  };
}
