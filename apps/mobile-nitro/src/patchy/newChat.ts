// New chat outside Developer mode: a conversation of its own with no project to pick, on the
// computer whose Patchy account the app shows, else the first one connected. Hooks:
// navigation/rootNavigation.ts, where every way of starting one passes, and
// features/newChat/NewChatScreen.tsx (its header, and no project picker).
import { isPatchProjectRoot } from "@patchy-desktop/client-runtime/patchy/newPatch";
import { runAtomCommand } from "@patchy-desktop/client-runtime/state/runtime";
import type { EnvironmentProject } from "@patchy-desktop/client-runtime/state/shell";
import type { ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import { msg } from "gt-i18n";

import { m as mNow, type MessageResolver } from "../i18n/messages.ts";
import { beginNewChat, newChatDraftAtom, updateNewChat } from "../state/newChat.ts";
import { projectEnvironment } from "../state/projects.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { showAlert } from "../ui/uikit.ts";
import { isDeveloperMode } from "./developerMode.ts";
import { patchProjectsFolder, patchyHostAtom, readableComputers } from "./state.ts";

/** The draft whose own chat isn't ready: until it is, sending would go to the last project. */
let pinning: ThreadId | null = null;
export const isPinningDraft = (threadId: ThreadId) => pinning === threadId;

/** The draft made for a patch, which already has its place: the patch's own project. */
let placed: ThreadId | null = null;

/** Makes the draft a new patch's first conversation. Opened as any other. */
export function beginPatchChat(project: Pick<EnvironmentProject, "environmentId" | "id">): void {
  beginNewChat();
  updateNewChat({
    environmentId: project.environmentId,
    projectId: project.id,
    workspaceMode: "local",
    baseBranch: null,
    repositories: null,
  });
  placed = appAtomRegistry.get(newChatDraftAtom)?.threadId ?? null;
}

/**
 * Pins the draft to a chat of its own, then `open`s it: never before, since a draft made from the
 * last project would send there. False in Developer mode, where the base's own draft opens as it is.
 */
export function openPatchyDraft(open: () => void): boolean {
  if (isDeveloperMode()) return false;
  const threadId = appAtomRegistry.get(newChatDraftAtom)?.threadId;
  if (threadId !== undefined && threadId === placed) {
    open();
    return true;
  }
  const computers = appAtomRegistry.get(readableComputers);
  const host = appAtomRegistry.get(patchyHostAtom)?.environmentId;
  const environmentId = host !== undefined && computers.includes(host) ? host : computers[0];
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

/** The patch a draft is for, by its project, or null for a plain chat. */
const patchOf = (project: EnvironmentProject | null) =>
  project !== null &&
  isPatchProjectRoot(project.workspaceRoot, patchProjectsFolder(project.environmentId))
    ? project.title
    : null;

/** What the empty draft asks outside Developer mode, where there is no project to pick. */
export function patchyDraftQuestion(m: MessageResolver, project: EnvironmentProject | null) {
  const patch = patchOf(project);
  return patch === null
    ? m(msg("What should we work on?"))
    : m(msg`What should ${{ patchName: patch }} do?`);
}

/** The draft's header outside Developer mode, without the base's file and Git buttons. */
export const patchyNewChatBar = (m: MessageResolver, project: EnvironmentProject | null) =>
  isDeveloperMode()
    ? {}
    : {
        title: { text: patchOf(project) ?? m(msg("New chat")) },
        menus: [],
        actions: { items: [], onSelect: () => {} },
      };
