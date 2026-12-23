import type { KeybindingCommand } from "@patchy-desktop/contracts/keybindings";

import { isContextMenuOpen } from "../contextMenuFallback";

export function isRightPanelShortcutBlockedByContextMenu(command: KeybindingCommand | null) {
  return (command === "rightPanel.close" || command === "rightPanel.toggle") && isContextMenuOpen();
}
