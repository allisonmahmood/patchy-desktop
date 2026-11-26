// Patchy prototype: opening a Patchy page from the shell. Beside the conversation when one is open,
// otherwise full-window at /patchy. Every Patchy page uses the default browser profile, so one
// sign-in covers the pages the person opens and the ones the agent opens. Opening a page that is
// already open beside the conversation, by the person or the agent, shows its tab again. Opening a
// patch clears its new dot. Focus stays with the composer, as when the agent opens a page: the
// panel's own focus would land on the reduced header's Reload button and show its tooltip.
import { scopedThreadKey } from "@patchy-desktop/client-runtime/environment";
import { DEFAULT_BROWSER_PROFILE_ID } from "@patchy-desktop/contracts";
import { useNavigate, useParams } from "@tanstack/react-router";

import { openUrlInPreview } from "~/browser/openFileInPreview";
import { toastManager } from "~/components/ui/toast";
import { requestWorkspaceContentFocus } from "~/lib/workspaceFocus";
import { readThreadPreviewState, setActivePreviewTab } from "~/previewStateStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import { resolveThreadRouteRef } from "~/threadRoutes";

import { notePatchyOpened, patchForAddress, usePatchyPatches } from "./patchyState";

/** Tabs this shell opened, by conversation and address, so a second click reuses the tab. */
const openedTabs = new Map<string, string>();

export function useOpenPatchyPage(): (
  url: string,
  options?: { readonly fullWindow?: boolean },
) => void {
  const params = useParams({ strict: false });
  const threadRef = resolveThreadRouteRef(params);
  const navigate = useNavigate();
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const patches = usePatchyPatches().data?.patches ?? [];
  return (url, options) => {
    const patch = patchForAddress(patches, url);
    if (patch) notePatchyOpened(patch.id);
    if (threadRef === null || options?.fullWindow === true) {
      void navigate({ to: "/patchy", search: { url } });
      return;
    }
    const key = `${scopedThreadKey(threadRef)} ${url}`;
    const sessions = readThreadPreviewState(threadRef).sessions;
    // A tab already showing this page, opened here or by the agent, is shown instead of a second.
    const existing =
      openedTabs.get(key) ??
      Object.values(sessions).find((session) => {
        const at = session.navStatus._tag === "Idle" ? "" : session.navStatus.url;
        return at === url || at.startsWith(`${url}/`) || at.startsWith(`${url}?`);
      })?.tabId;
    if (existing !== undefined && sessions[existing]) {
      setActivePreviewTab(threadRef, existing);
      useRightPanelStore.getState().openBrowser(threadRef, existing);
      requestWorkspaceContentFocus();
      return;
    }
    void openUrlInPreview({
      threadRef,
      url,
      openPreview,
      profileId: DEFAULT_BROWSER_PROFILE_ID,
    }).then((result) => {
      if (result._tag === "Failure") {
        toastManager.add({ type: "error", title: "Could not open it beside the chat" });
        void navigate({ to: "/patchy", search: { url } });
        return;
      }
      requestWorkspaceContentFocus();
      const tabId = readThreadPreviewState(threadRef).activeTabId;
      if (tabId) openedTabs.set(key, tabId);
    });
  };
}
