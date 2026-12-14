import type { DesktopBridge, DesktopUpdateState } from "@patchy-desktop/contracts";
import { PATCHY_LATEST_RELEASE_URL } from "@patchy-desktop/shared/patchyReleases";
import { msg } from "gt-react";

import { openDesktopUpdateReleaseNotes } from "../components/desktopUpdate.toast";
import { m } from "../i18n/messages";

export function macReleaseAction(bridge: DesktopBridge, state: DesktopUpdateState) {
  if (!state.githubMacUpdate || state.status !== "error") return {};
  return {
    actionProps: {
      children: m(msg("Open GitHub")),
      onClick: () => void openDesktopUpdateReleaseNotes(bridge, PATCHY_LATEST_RELEASE_URL),
    },
  };
}
