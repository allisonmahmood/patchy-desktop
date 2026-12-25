// The app's first screen. Beside a detail column it is the sidebar: Today, the assistants, the
// tools and recent chats. With one column (a phone, a narrow window) it is Today itself, with the
// assistants on top and recent chats at the end.
import { useAtomValue } from "@effect/atom-react";
import type { PatchyPatch } from "@patchy-desktop/contracts/patchy";
import { msg } from "gt-i18n";
import { type ReactNode, useContext, useState } from "react";
import { StackActions } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { openNewChatWithDraft, useSelectedSplitDetail } from "../navigation/rootNavigation.ts";
import { InspectorColumnSupportedContext, useOptionalSplitView } from "../navigation/splitView.ts";
import { beginNewChat } from "../state/newChat.ts";
import { Icon } from "../ui/Icon.tsx";
import { NavigationBar } from "../ui/NavigationBar.tsx";
import { Pressable } from "../ui/Pressable.tsx";
import { ScrollPage } from "../ui/ScrollPage.tsx";
import { useTheme } from "../ui/theme.ts";
import { AssistantMark, Count, PatchMark } from "./marks.tsx";
import {
  besideChatAtom,
  openNewPatch,
  openSettings,
  setBesideChat,
  usePatchyNavigation,
} from "./navigation.ts";
import { BodyText, SectionTitle } from "./parts.tsx";
import {
  assistantKey,
  liveAssistantsAtom,
  needsYouCountAtom,
  pagePatchesAtom,
  patchyHostAtom,
  readableComputers,
  recentThreadsAtom,
  toolPatchesAtom,
  toolsStateAtom,
} from "./state.ts";
import { TodayContent, useConnectionStatus } from "./PatchyToday.tsx";

export function PatchyHome() {
  const split = useOptionalSplitView();
  const m = useMessages();
  const collapsed = split === null || split.isCollapsed;
  return (
    <>
      <NavigationBar
        title={{ text: "Patchy", brand: true }}
        actions={{
          items: [
            { id: "settings", title: m(msg("Settings")), systemImage: "gearshape" },
            { id: "new-chat", title: m(msg("New chat")), systemImage: "square.and.pencil" },
          ],
          onSelect: (id) => {
            if (id === "settings") {
              openSettings();
              return;
            }
            beginNewChat();
            openNewChatWithDraft();
          },
        }}
      />
      {collapsed ? <CompactHome /> : <Sidebar />}
    </>
  );
}

function CompactHome() {
  const theme = useTheme();
  return (
    <ScrollPage
      gap={30}
      paddingTop={8}
      paddingBottom={40}
      paddingHorizontal={20}
      background={theme.screen}
    >
      <ConnectionLine />
      <TodayContent compact />
      <RecentChats compact />
    </ScrollPage>
  );
}

function Sidebar() {
  const theme = useTheme();
  const m = useMessages();
  const { navigation, openAssistant, openPage } = usePatchyNavigation();
  const assistants = useAtomValue(liveAssistantsAtom);
  const answered = useAtomValue(readableComputers).length > 0;
  const tools = useAtomValue(toolPatchesAtom);
  const toolsState = useAtomValue(toolsStateAtom);
  const waiting = useAtomValue(needsYouCountAtom);
  const beside = useAtomValue(besideChatAtom);
  const detail = useSelectedSplitDetail("Chats");
  const inConversation = detail?.name === "Thread";
  // A narrow iPad has no room beside the conversation, so there a tool takes its place.
  const hasColumn = useContext(InspectorColumnSupportedContext);
  const patchRow = (patch: PatchyPatch) => (
    <SidebarRow
      key={patch.id}
      icon={<PatchMark patch={patch} size={32} />}
      title={patch.title}
      selected={
        (detail?.name === "PatchyPage" && detail.params.url === patch.address) ||
        (inConversation && hasColumn && beside?.url === patch.address)
      }
      // Beside the conversation the person is in, so a question and its evidence stay together.
      onPress={() => {
        if (!inConversation || !hasColumn) openPage(patch.address, patch.title);
        else if (beside?.url === patch.address) setBesideChat(null);
        else setBesideChat({ url: patch.address, title: patch.title });
      }}
    />
  );
  return (
    <ScrollPage
      gap={4}
      paddingTop={4}
      paddingBottom={32}
      paddingHorizontal={12}
      background={theme.drawer}
    >
      <ConnectionLine />
      <SidebarRow
        icon={<Icon name="sun.max" size={21} color={theme.drawerForeground} />}
        title={m(msg("Today"))}
        selected={detail === null}
        accessory={<Count value={waiting} />}
        onPress={() => {
          setBesideChat(null);
          if (detail !== null) navigation.dispatch(StackActions.popToTop());
        }}
      />
      {assistants.length === 0 && !answered ? null : (
        <SidebarLabel>{m(msg({ context: "a list heading" })`Assistants`)}</SidebarLabel>
      )}
      {assistants.length === 0 ? (
        answered ? (
          <SidebarNote>{m(msg("No assistants yet."))}</SidebarNote>
        ) : null
      ) : (
        assistants.map((assistant) => (
          <SidebarRow
            key={assistantKey(assistant)}
            icon={<AssistantMark assistant={assistant} size={32} />}
            title={assistant.name}
            selected={
              (inConversation && detail.params.threadId === assistant.threadId) ||
              (detail?.name === "PatchyAssistant" && detail.params.assistantId === assistant.id)
            }
            onPress={() => openAssistant(assistant)}
          />
        ))
      )}
      {toolsState === "unknown" ? null : (
        <SidebarLabel>{m(msg({ context: "company tools, a list heading" })`Tools`)}</SidebarLabel>
      )}
      {tools.map(patchRow)}
      <Pages row={patchRow} />
      <AllPatches />
      <RecentChats />
    </ScrollPage>
  );
}

/** Patches with nothing for agents: folded under the tools, or listed at once when there are none. */
function Pages(props: { readonly row: (patch: PatchyPatch) => ReactNode }) {
  const m = useMessages();
  const theme = useTheme();
  const pages = useAtomValue(pagePatchesAtom);
  const hasTools = useAtomValue(toolPatchesAtom).length > 0;
  const [open, setOpen] = useState(false);
  if (pages.length === 0) return null;
  if (!hasTools) return pages.map(props.row);
  return (
    <>
      <SidebarRow
        icon={
          <Icon
            name={open ? "chevron.down" : "chevron.right"}
            size={15}
            color={theme.drawerForegroundMuted}
          />
        }
        title={m(msg({ context: "company pages, a list heading" })`Pages`)}
        onPress={() => setOpen((shown) => !shown)}
      />
      {open ? pages.map(props.row) : null}
    </>
  );
}

function AllPatches() {
  const m = useMessages();
  const theme = useTheme();
  const host = useAtomValue(patchyHostAtom);
  const state = useAtomValue(toolsStateAtom);
  const { openPage } = usePatchyNavigation();
  if (state === "signedOut" || state === "ended") {
    return (
      <SidebarNote>{m(msg("Sign in to Patchy on your computer to see your tools."))}</SidebarNote>
    );
  }
  if (host?.homeUrl == null) return null;
  const { homeUrl } = host;
  return (
    <>
      <SidebarRow
        icon={<Icon name="square.grid.2x2" size={20} color={theme.drawerForegroundMuted} />}
        title={m(msg("All patches"))}
        onPress={() => openPage(homeUrl, m(msg("All patches")))}
      />
      <SidebarRow
        icon={<Icon name="plus" size={20} color={theme.drawerForegroundMuted} />}
        title={m(msg("New patch"))}
        onPress={openNewPatch}
      />
    </>
  );
}

function RecentChats(props: { readonly compact?: boolean }) {
  const m = useMessages();
  const theme = useTheme();
  const threads = useAtomValue(recentThreadsAtom);
  const detail = useSelectedSplitDetail("Chats");
  const { openConversation } = usePatchyNavigation();
  if (threads.length === 0) return null;
  const heading = m(msg({ context: "recent chats, a list heading" })`Recent`);
  return (
    <View layout={{ gap: props.compact === true ? 6 : 4 }}>
      {props.compact === true ? (
        <SectionTitle>{heading}</SectionTitle>
      ) : (
        <SidebarLabel>{heading}</SidebarLabel>
      )}
      {threads.map((thread) =>
        props.compact === true ? (
          <Pressable
            key={`${thread.environmentId}:${thread.id}`}
            onPress={() => openConversation(thread.environmentId, thread.id, thread.title)}
            layout={{ minHeight: 48, justifyContent: "center" }}
          >
            <Text fontSize={17} color={theme.foreground} numberOfLines={1} iosRenderer="core-text">
              {thread.title}
            </Text>
          </Pressable>
        ) : (
          <SidebarRow
            key={`${thread.environmentId}:${thread.id}`}
            title={thread.title}
            selected={detail?.name === "Thread" && detail.params.threadId === thread.id}
            onPress={() => openConversation(thread.environmentId, thread.id, thread.title)}
          />
        ),
      )}
    </View>
  );
}

/** Says when a computer can't be reached. Quiet while everything is connected. */
function ConnectionLine() {
  const theme = useTheme();
  const status = useConnectionStatus();
  if (status === null) return null;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        padding: 12,
        marginBottom: 8,
      }}
      style={{ background: theme.warningBackground, cornerRadius: 14 }}
    >
      <Icon name="wifi.slash" size={16} color={theme.warningForeground} />
      <Text fontSize={15} color={theme.foreground} numberOfLines={0} layout={{ flex: 1 }}>
        {status.label}
      </Text>
    </View>
  );
}

function SidebarLabel(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={14}
      fontWeight="semibold"
      color={theme.drawerForegroundMuted}
      layout={{ paddingLeft: 12, paddingTop: 20, paddingBottom: 6 }}
    >
      {props.children}
    </Text>
  );
}

function SidebarNote(props: { readonly children: string }) {
  return (
    <View layout={{ paddingLeft: 12, paddingRight: 12, paddingBottom: 6 }}>
      <BodyText muted small>
        {props.children}
      </BodyText>
    </View>
  );
}

function SidebarRow(props: {
  readonly title: string;
  readonly icon?: ReactNode;
  readonly accessory?: ReactNode;
  readonly selected?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const selected = props.selected === true;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        minHeight: 50,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingLeft: 12,
        paddingRight: 12,
      }}
      style={selected ? { background: theme.threadSelected, cornerRadius: 14 } : undefined}
    >
      {props.icon === undefined ? null : (
        <View layout={{ width: 32, alignItems: "center" }}>{props.icon}</View>
      )}
      <Text
        fontSize={17}
        fontWeight={selected ? "semibold" : "regular"}
        color={selected ? theme.threadSelectedForeground : theme.drawerForeground}
        numberOfLines={1}
        iosRenderer="core-text"
        layout={{ flex: 1 }}
      >
        {props.title}
      </Text>
      {props.accessory}
    </Pressable>
  );
}
