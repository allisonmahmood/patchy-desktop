import type { DesktopBridge, DesktopUpdateState } from "@patchy-desktop/contracts/ipc";
import { PATCHY_LATEST_RELEASE_URL } from "@patchy-desktop/shared/patchyReleases";
import { mSource as m, msg } from "gt-react";

import { openDesktopUpdateReleaseNotes } from "../components/desktopUpdate.toast";

export function macReleaseAction(bridge: DesktopBridge, state: DesktopUpdateState) {
  if (!state.githubMacUpdate || state.status !== "error") return {};
  return {
    actionProps: {
      children: m(msg("Open GitHub")),
      onClick: () => void openDesktopUpdateReleaseNotes(bridge, PATCHY_LATEST_RELEASE_URL),
    },
  };
}
