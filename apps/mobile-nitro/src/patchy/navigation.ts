// Where Patchy's screens go. A conversation is the base app's thread view; a tool, an assistant's
// profile and Today are ours. Everything opens in the detail column, or is pushed on a phone.
import type { Hosted } from "@patchy-desktop/client-runtime/patchy/computers";
import type { EnvironmentId, ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import type { Assistant } from "@patchy-desktop/contracts/patchy";
import * as Atom from "effect/reactivity/Atom";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import type { TabStackRoutes } from "../routes.ts";
import { selectSplitDetail } from "../navigation/splitView.ts";
import { appAtomRegistry } from "../state/registry.ts";

export type PatchyRoutes = {
  /** A page on Patchy, full view. */
  PatchyPage: { readonly url: string; readonly title: string };
  PatchyAssistant: { readonly environmentId: EnvironmentId; readonly assistantId: Assistant["id"] };
};
export type PatchyStackRoutes = TabStackRoutes & PatchyRoutes;

type Navigation = StackNavigationProp<PatchyStackRoutes>;

export function usePatchyNavigation() {
  const navigation = useNavigation<Navigation>();
  const openConversation = (environmentId: EnvironmentId, threadId: ThreadId, title: string) =>
    selectSplitDetail<PatchyStackRoutes, "Thread">(navigation, "sidebar", "Thread", {
      environmentId,
      threadId,
      title,
      subtitle: "",
    });
  const openProfile = (environmentId: EnvironmentId, assistantId: Assistant["id"]) =>
    navigation.push("PatchyAssistant", { environmentId, assistantId });
  return {
    navigation,
    openConversation,
    openProfile,
    /** An assistant's conversation, or its profile while it has none. */
    openAssistant: ({ environmentId, id, name, threadId }: Hosted<Assistant>) =>
      threadId === null
        ? openProfile(environmentId, id)
        : openConversation(environmentId, threadId, name),
    openPage: (url: string, title: string) =>
      selectSplitDetail<PatchyStackRoutes, "PatchyPage">(navigation, "sidebar", "PatchyPage", {
        url,
        title,
      }),
  };
}

interface BesideChat {
  readonly url: string;
  readonly title: string;
  /** Counts openings, so a page the person closed shows again when they ask for it again. */
  readonly opened: number;
}

/** The page open beside a conversation, if one is. It stays as the person moves between chats. */
export const besideChatAtom = Atom.make<BesideChat | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:patchy:beside-chat"),
);

let openings = 0;
export function setBesideChat(page: { readonly url: string; readonly title: string } | null): void {
  if (page !== null) openings += 1;
  appAtomRegistry.set(besideChatAtom, page === null ? null : { ...page, opened: openings });
}

export const settingsOpenAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:patchy:settings-open"),
);
export const newPatchOpenAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:patchy:new-patch-open"),
);
export const openNewPatch = () => appAtomRegistry.set(newPatchOpenAtom, true);
export const openSettings = () => appAtomRegistry.set(settingsOpenAtom, true);
