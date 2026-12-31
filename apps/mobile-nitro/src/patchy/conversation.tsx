// What Patchy adds to the base app's conversation: a tool beside it, its agent's proposals and the
// tool it opened above the composer, and outside Developer mode a plain header with none of the
// base's project controls. Hooks: features/thread/ThreadScreen.tsx, MessageMarkdown.tsx (links to
// Patchy) and features/browser/ThreadBrowserFloat.tsx (a tool isn't shown a second time).
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@patchy-desktop/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import type { ScopedThreadRef } from "@patchy-desktop/contracts/environment";
import type { OrchestrationV2PromptSuggestion } from "@patchy-desktop/contracts/orchestrationV2";
import type { PreviewSessionSnapshot } from "@patchy-desktop/contracts/preview";
import { msg } from "gt-i18n";
import { type ComponentProps, type ReactNode, useMemo, useState } from "react";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useScreenSize } from "../features/thread/embedWidth.ts";
import { type Composer, queueComposerDraft } from "../features/thread/Composer.tsx";
import { PendingUserInputCard } from "../features/thread/RequestCards.tsx";
import { useMessages } from "../i18n/messages.ts";
import { type SplitInspectorConfig, useCanUseSplitInspector } from "../navigation/splitView.ts";
import { useThreadServerBrowserTabs } from "../state/preview.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { environmentThreadShells } from "../state/threads.ts";
import { Icon } from "../ui/Icon.tsx";
import { Pressable } from "../ui/Pressable.tsx";
import { useTheme } from "../ui/theme.ts";
import { impactHaptic } from "../ui/uikit.ts";
import { ProposalCard, RunControls, scheduleTitle, useCancelRun } from "./cards.tsx";
import { useDeveloperMode } from "./developerMode.ts";
import { AssistantMark, PatchMark } from "./marks.tsx";
import {
  besideChatAtom,
  type PatchyStackRoutes,
  setBesideChat,
  usePatchyNavigation,
} from "./navigation.ts";
import { Pill } from "./parts.tsx";
import { PatchyPagePane } from "./PatchyPage.tsx";
import {
  activeRunsAtom,
  conversationAssistantAtom,
  isPatchyPage,
  isRunThreadAtom,
  patchesAtom,
  patchForAddress,
  patchyHostAtom,
  threadOwnerAtom,
  waitingProposalsAtom,
} from "./state.ts";

/** The tool open beside this conversation, as its third column; null leaves the column alone. */
export function usePatchyBesideChat(): SplitInspectorConfig | null {
  const page = useAtomValue(besideChatAtom);
  const hasColumn = useCanUseSplitInspector();
  return useMemo(
    () =>
      page === null || !hasColumn
        ? null
        : {
            active: "patchy-page",
            revealKey: `patchy-page:${page.opened}`,
            panes: [
              {
                key: "patchy-page",
                title: page.title,
                headerShown: false,
                render: () => <PatchyPagePane url={page.url} title={page.title} />,
              },
            ],
          },
    [page, hasColumn],
  );
}

/** Opens a page on Patchy from a conversation: beside it, or over it where there is no room. */
export function openPatchyPageFromChat(
  url: string,
  navigation: Pick<StackNavigationProp<PatchyStackRoutes>, "push">,
  hasColumn: boolean,
): boolean {
  if (!isPatchyPage(url, appAtomRegistry.get(patchyHostAtom))) return false;
  const title = patchForAddress(appAtomRegistry.get(patchesAtom), url)?.title ?? "Patchy";
  impactHaptic();
  if (hasColumn) setBesideChat({ url, title });
  else navigation.push("PatchyPage", { url, title });
  return true;
}

const tabUrl = (tab: PreviewSessionSnapshot) =>
  tab.navStatus._tag === "Idle" ? "" : tab.navStatus.url;

/** Whether the agent's browser tab shows a page on Patchy, which the app opens itself. */
export const isPatchyTab = (tab: PreviewSessionSnapshot) =>
  isPatchyPage(tabUrl(tab), appAtomRegistry.get(patchyHostAtom));

/**
 * Above the composer: what the agent proposes, or else the tool its answer came from and the
 * question it suggests next. A decision that waits is never crowded by an offer.
 */
export function PatchyConversationCards(props: {
  readonly threadRef: ScopedThreadRef;
  readonly suggestion: OrchestrationV2PromptSuggestion | null;
}) {
  const { environmentId, threadId } = props.threadRef;
  const proposals = useAtomValue(waitingProposalsAtom).filter(
    (proposal) => proposal.environmentId === environmentId && proposal.threadId === threadId,
  );
  // One at a time, with its text held to what is left above the keyboard.
  const { height } = useScreenSize();
  // A message can wait for days; anything else has an agent waiting on the answer.
  const proposal = proposals.find(({ card }) => card.kind !== "message") ?? proposals[0];
  if (proposal !== undefined) {
    return (
      <ProposalCard
        key={proposal.id}
        proposal={proposal}
        maxTextHeight={Math.max(140, Math.round(height * 0.32))}
      />
    );
  }
  return (
    <>
      <AgentsTool environmentId={environmentId} threadId={threadId} />
      <SuggestedQuestion {...props} />
    </>
  );
}

/** The next question the agent suggests. A tap puts it in the composer, to send or change. */
function SuggestedQuestion(props: {
  readonly threadRef: ScopedThreadRef;
  readonly suggestion: OrchestrationV2PromptSuggestion | null;
}) {
  const theme = useTheme();
  const developerMode = useDeveloperMode();
  const [taken, setTaken] = useState<string | null>(null);
  const { suggestion } = props;
  // In Developer mode the composer offers it itself, as the base does.
  if (developerMode || suggestion === null || taken === suggestion.runId) return null;
  return (
    <Pressable
      onPress={() => {
        setTaken(suggestion.runId);
        queueComposerDraft(props.threadRef, suggestion.text);
      }}
      layout={{
        minHeight: 48,
        alignSelf: "flex-start",
        flexShrink: 1,
        justifyContent: "center",
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 10,
        paddingBottom: 10,
        borderWidth: 1,
      }}
      style={{ background: theme.screen, cornerRadius: 24, borderColor: theme.border }}
    >
      <Text fontSize={16} lineHeight={21} color={theme.foreground} numberOfLines={3}>
        {suggestion.text}
      </Text>
    </Pressable>
  );
}

/** The tool the agent last opened for its answer, one tap from being beside the conversation. */
function AgentsTool(props: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }) {
  const theme = useTheme();
  const { navigation } = usePatchyNavigation();
  const hasColumn = useCanUseSplitInspector();
  const patches = useAtomValue(patchesAtom);
  const beside = useAtomValue(besideChatAtom);
  const { tabs } = useThreadServerBrowserTabs({ ...props, enabled: true });
  // Its tab outlives the answer it was opened for, so an older one isn't offered again.
  const answering = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(
      scopeThreadRef(props.environmentId, props.threadId),
    ),
  )?.latestRun;
  const since = answering?.requestedAt ?? answering?.startedAt ?? null;
  const tab = tabs.findLast(
    (entry) =>
      isPatchyTab(entry) && since !== null && Date.parse(entry.updatedAt) >= Date.parse(since),
  );
  const url = tab === undefined ? "" : tabUrl(tab);
  const patch = patchForAddress(patches, url);
  const shown =
    beside !== null && hasColumn && patchForAddress(patches, beside.url)?.id === patch?.id;
  if (patch === null || shown) return null;
  return (
    <Pressable
      onPress={() => openPatchyPageFromChat(url, navigation, hasColumn)}
      layout={{
        height: 60,
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        paddingLeft: 14,
        paddingRight: 18,
        borderWidth: 1,
      }}
      style={{ background: theme.card, cornerRadius: 18, borderColor: theme.border }}
    >
      <PatchMark patch={patch} size={34} />
      <Text
        fontSize={17}
        fontWeight="semibold"
        color={theme.foreground}
        numberOfLines={1}
        iosRenderer="core-text"
        layout={{ flex: 1 }}
      >
        {patch.title}
      </Text>
      <Icon name="arrow.right" size={17} color={theme.iconMuted} />
    </Pressable>
  );
}

/**
 * In place of a run's composer: the server takes no messages there, its assistant does. What the
 * composer would have carried stays: the run's question, and stopping it.
 */
export function PatchyRunBar(props: {
  readonly threadRef: ScopedThreadRef;
  readonly canOperate: boolean;
  readonly sides: { readonly left: number; readonly right: number };
  readonly bottomInset: number;
  /** The cards the composer shows above itself. */
  readonly children: ReactNode;
  readonly run: Pick<NonNullable<ComponentProps<typeof Composer>["run"]>, "userInput">;
}) {
  const m = useMessages();
  const owner = useAtomValue(
    threadOwnerAtom(`${props.threadRef.environmentId}:${props.threadRef.threadId}`),
  );
  const { openConversation } = usePatchyNavigation();
  const { environmentId, threadId } = props.threadRef;
  const { userInput } = props.run;
  const active = useAtomValue(activeRunsAtom).find(
    (run) => run.environmentId === environmentId && run.runThreadId === threadId,
  );
  const run = props.canOperate ? (active ?? null) : null;
  const { cancel } = useCancelRun(run);
  return (
    <View
      layout={{
        position: "absolute",
        left: props.sides.left + 12,
        right: props.sides.right + 12,
        bottom: props.bottomInset + 8,
        gap: 10,
      }}
    >
      {props.children}
      {userInput === null ? null : (
        <PendingUserInputCard
          key={userInput.requestId}
          threadRef={props.threadRef}
          request={userInput}
          canOperate={props.canOperate}
          onStop={run === null ? null : () => void cancel()}
          composerShowsStop={false}
        />
      )}
      <View layout={{ flexDirection: "row", justifyContent: "center", gap: 10 }}>
        {userInput === null ? <RunControls run={run} /> : null}
        {owner === null || owner.threadId === null ? null : (
          <Pill
            tone="primary"
            label={m(msg`Talk to ${{ name: owner.name }}`)}
            onPress={() => openConversation(owner.environmentId, owner.threadId!, owner.name)}
          />
        )}
      </View>
    </View>
  );
}

/** A conversation nobody has written in yet: whose it is, and nothing to read. */
export function PatchyEmptyConversation(props: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const assistant = useAtomValue(
    conversationAssistantAtom(`${props.threadRef.environmentId}:${props.threadRef.threadId}`),
  );
  if (assistant === null) return null;
  return (
    <View
      layout={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 120,
        alignItems: "center",
        justifyContent: "center",
        gap: 14,
      }}
    >
      <AssistantMark assistant={assistant} size={96} />
      <Text fontSize={24} fontWeight="bold" color={theme.foreground}>
        {assistant.name}
      </Text>
    </View>
  );
}

/**
 * The conversation outside Developer mode: titled with its assistant, with the profile where the
 * base has its project, terminal and source control buttons. Both empty in Developer mode.
 */
export function usePatchyThread(threadRef: ScopedThreadRef, title: string) {
  const m = useMessages();
  const developerMode = useDeveloperMode();
  const assistant = useAtomValue(
    conversationAssistantAtom(`${threadRef.environmentId}:${threadRef.threadId}`),
  );
  const { openProfile } = usePatchyNavigation();
  const isRun = useAtomValue(isRunThreadAtom(`${threadRef.environmentId}:${threadRef.threadId}`));
  if (developerMode) return { bar: {}, composer: {}, isRun: false };
  const composer =
    assistant === null ? {} : { placeholder: m(msg`Message ${{ name: assistant.name }}`) };
  return {
    isRun,
    composer,
    bar: {
      title: { text: assistant?.name ?? (isRun ? scheduleTitle(title) : title) },
      menus: [],
      actions: {
        items:
          assistant === null
            ? []
            : [
                {
                  id: "profile",
                  title: m(msg`View ${{ name: assistant.name }}’s profile`),
                  systemImage: "person.crop.circle",
                },
              ],
        onSelect: () => {
          if (assistant !== null) openProfile(assistant.environmentId, assistant.id);
        },
      },
    },
  };
}
