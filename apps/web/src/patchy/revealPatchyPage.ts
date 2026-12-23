// Patchy prototype: when the agent opens a page with preview_open, show it as a tab in the panel
// beside the conversation: every page outside developer mode (a patch's dev preview included),
// Patchy pages in it. Opening the panel does not move focus out of the composer.
import type { ScopedThreadRef } from "@patchy-desktop/contracts/environment";
import { isPatchyAddress } from "@patchy-desktop/contracts/patchy";
import type { PreviewSessionSnapshot } from "@patchy-desktop/contracts/preview";

import { useRightPanelStore } from "~/rightPanelStore";

import { isDeveloperMode, readPatchyStatus } from "./patchyState";

export function revealPatchyPageBeside(
  threadRef: ScopedThreadRef,
  session: PreviewSessionSnapshot,
): boolean {
  const status = readPatchyStatus(threadRef.environmentId);
  if (status?.connected !== true) return false;
  const url = session.navStatus._tag === "Idle" ? "" : session.navStatus.url;
  if (isDeveloperMode() && !isPatchyAddress(url, status.instanceUrl)) return false;
  useRightPanelStore.getState().openBrowser(threadRef, session.tabId, true);
  return true;
}
