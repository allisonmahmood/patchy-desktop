// Patchy prototype: opens a Patchy page full-window at /patchy (a tool is opened to be used) or,
// with besideChat, beside the conversation, both on the default browser profile the app signs in.
// A page already open beside the chat shows its tab again, opening a patch clears its new dot, and
// beside the chat the composer keeps focus (panel focus would land on Reload and show its tooltip).
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import { scopedThreadKey } from "@patchy-desktop/client-runtime/environment";
import { DEFAULT_BROWSER_PROFILE_ID } from "@patchy-desktop/contracts";
import { useNavigate, useParams, useRouter } from "@tanstack/react-router";

import { openUrlInPreview } from "~/browser/openFileInPreview";
import { toastManager } from "~/components/ui/toast";
import { requestWorkspaceContentFocus } from "~/lib/workspaceFocus";
import { readThreadPreviewState, setActivePreviewTab } from "~/previewStateStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import { resolveThreadRouteRef } from "~/threadRoutes";

import {
  notePatchyOpened,
  patchForAddress,
  usePatchyCameFrom,
  usePatchyPatches,
  useToolComputer,
} from "./patchyState";

/** Tabs this shell opened, by conversation and address, so a second click reuses the tab. */
const openedTabs = new Map<string, string>();

export function useOpenPatchyPage(): (
  url: string,
  options?: { readonly besideChat?: boolean },
) => void {
  const params = useParams({ strict: false });
  const routeThreadRef = resolveThreadRouteRef(params);
  const router = useRouter();
  const navigate = useNavigate();
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const patches = usePatchyPatches(useToolComputer()).data?.patches ?? [];
  return (url, options) => {
    const patch = patchForAddress(patches, url);
    if (patch) notePatchyOpened(patch.id);
    const here = router.state.location;
    const cameFrom = usePatchyCameFrom.getState();
    // `/patchy` is also an assistant's profile; only a page there is the full-window view.
    const inFullView =
      here.pathname === "/patchy" && (here.search as { url?: string }).url !== undefined;
    // In the full-window view the conversation is the one the person came from.
    const threadRef = inFullView ? cameFrom.threadRef : routeThreadRef;
    if (threadRef === null || options?.besideChat !== true) {
      if (!inFullView) {
        usePatchyCameFrom.setState({ href: here.href, threadRef: routeThreadRef });
      }
      void navigate({ to: "/patchy", search: { url } });
      return;
    }
    if (routeThreadRef === null && cameFrom.href !== null) router.history.push(cameFrom.href);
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
        toastManager.add({ type: "error", title: m(msg("Could not open it beside the chat")) });
        void navigate({ to: "/patchy", search: { url } });
        return;
      }
      requestWorkspaceContentFocus();
      const tabId = readThreadPreviewState(threadRef).activeTabId;
      if (tabId) openedTabs.set(key, tabId);
    });
  };
}
