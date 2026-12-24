// New chat outside Developer mode: a conversation of its own with no project to pick, on the
// computer whose Patchy account the app shows, else the first one connected. Hooks:
// navigation/rootNavigation.ts, where every way of starting one passes, and
// features/newChat/NewChatScreen.tsx (its header, and no project picker).
import { runAtomCommand } from "@patchy-desktop/client-runtime/state/runtime";
import type { ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import { msg } from "gt-i18n";

import { m as mNow, type MessageResolver } from "../i18n/messages.ts";
import { newChatDraftAtom, updateNewChat } from "../state/newChat.ts";
import { projectEnvironment } from "../state/projects.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { showAlert } from "../ui/uikit.ts";
import { isDeveloperMode } from "./developerMode.ts";
import { patchyHostAtom, readableComputers } from "./state.ts";

/** The draft whose own chat isn't ready: until it is, sending would go to the last project. */
let pinning: ThreadId | null = null;
export const isPinningDraft = (threadId: ThreadId) => pinning === threadId;

/**
 * Pins the draft to a chat of its own, then `open`s it: never before, since a draft made from the
 * last project would send there. False in Developer mode, where the base's own draft opens as it is.
 */
export function openPatchyDraft(open: () => void): boolean {
  if (isDeveloperMode()) return false;
  const computers = appAtomRegistry.get(readableComputers);
  const host = appAtomRegistry.get(patchyHostAtom)?.environmentId;
  const environmentId = host !== undefined && computers.includes(host) ? host : computers[0];
  const threadId = appAtomRegistry.get(newChatDraftAtom)?.threadId;
  if (environmentId === undefined || threadId === undefined) {
    void showAlert(mNow(msg("Your computer is offline.")), "", [{ title: mNow("OK") }]);
    return true;
  }
  pinning = threadId;
  void runAtomCommand(
    appAtomRegistry,
    projectEnvironment.openScratch,
    { environmentId, input: {} },
    { reportFailure: false },
  ).then(async (result) => {
    // Another draft may have replaced this one while the computer answered.
    if (appAtomRegistry.get(newChatDraftAtom)?.threadId !== threadId) return;
    if (result._tag === "Success") {
      updateNewChat({
        environmentId: result.value.environmentId,
        projectId: result.value.id,
        workspaceMode: "local",
        baseBranch: null,
        repositories: null,
      });
      pinning = null;
      open();
      return;
    }
    const choice = await showAlert(mNow(msg("Couldn’t start a new chat.")), "", [
      { title: mNow(msg("Cancel")), style: "cancel" },
      { title: mNow(msg("Try again")) },
    ]);
    if (choice === 1) openPatchyDraft(open);
  });
  return true;
}

/** The draft's header outside Developer mode, without the base's file and Git buttons. */
export const patchyNewChatBar = (m: MessageResolver) =>
  isDeveloperMode()
    ? {}
    : {
        title: { text: m(msg("New chat")) },
        menus: [],
        actions: { items: [], onSelect: () => {} },
      };
