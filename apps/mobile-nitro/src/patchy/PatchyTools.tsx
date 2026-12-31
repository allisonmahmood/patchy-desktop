// The company's tools, in a panel that stays at the foot of the sidebar and of a phone's home, as on
// the desktop: pinned ones as tiles, the rest in a list the person can hide.
import { useAtomValue } from "@effect/atom-react";
import { arrangePatches, movePin } from "@patchy-desktop/client-runtime/patchy/patchPanel";
import type { PatchyPatch } from "@patchy-desktop/contracts/patchy";
import { msg } from "gt-i18n";
import { useContext, useState } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useScreenSize } from "../features/thread/embedWidth.ts";
import { useMessages } from "../i18n/messages.ts";
import { useSelectedSplitDetail } from "../navigation/rootNavigation.ts";
import { InspectorColumnSupportedContext } from "../navigation/splitView.ts";
import { useBottomInset } from "../ui/bottomInsets.ts";
import { ContextMenu, type MenuEntry } from "../ui/ContextMenu.tsx";
import { Icon } from "../ui/Icon.tsx";
import { Pressable } from "../ui/Pressable.tsx";
import { useSafeArea } from "../ui/safeArea.ts";
import { useTheme } from "../ui/theme.ts";
import { PatchMark } from "./marks.tsx";
import { besideChatAtom, openNewPatch, setBesideChat, usePatchyNavigation } from "./navigation.ts";
import { IconButton, SIDEBAR_ROW, SidebarNote, SidebarRow } from "./parts.tsx";
import { patchesAtom, patchyHostAtom, toolsStateAtom } from "./state.ts";
import { saveToolsPanel, useToolsPanel } from "./toolsPanel.ts";

/** The most of the screen the list takes before it scrolls. */
const LIST_SHARE = 0.3;
const TILE = 48;

export function PatchyTools() {
  const theme = useTheme();
  const state = useAtomValue(toolsStateAtom);
  const host = useAtomValue(patchyHostAtom);
  const sides = useSafeArea("left", "right");
  const bottom = useBottomInset();
  if (state === "unknown") return null;
  return (
    <View style={{ background: theme.drawer }}>
      <View layout={{ height: 1 }} style={{ background: theme.separator }} />
      <View
        layout={{
          paddingTop: 4,
          paddingBottom: Math.max(bottom, 8),
          paddingLeft: sides.left + 12,
          paddingRight: sides.right + 12,
        }}
      >
        {host === null ? <SignedOut /> : <Panel account={host.account} homeUrl={host.homeUrl} />}
      </View>
    </View>
  );
}

function SignedOut() {
  const m = useMessages();
  return (
    <View layout={{ paddingTop: 10 }}>
      <SidebarNote>{m(msg("Sign in to Patchy on your computer to see your tools."))}</SidebarNote>
    </View>
  );
}

function Panel(props: { readonly account: string; readonly homeUrl: string | null }) {
  const { account, homeUrl } = props;
  const m = useMessages();
  const theme = useTheme();
  const { height } = useScreenSize();
  const { openPage } = usePatchyNavigation();
  const patch = useOpenPatch();
  const saved = useToolsPanel(account);
  const [pagesOpen, setPagesOpen] = useState(false);
  const { pins, tools, pages } = arrangePatches(useAtomValue(patchesAtom), saved.pins);
  // Pages are folded under the tools, or listed at once when there are none.
  const folded = pages.length > 0 && tools.length > 0;
  const rows = [...tools, ...(folded && !pagesOpen ? [] : pages)];
  const listHeight = (rows.length + (folded ? 1 : 0)) * SIDEBAR_ROW;
  const title = m(msg({ context: "company tools, a list heading" })`Tools`);
  const save = (change: Partial<typeof saved>) => saveToolsPanel(account, { ...saved, ...change });
  const row = (entry: PatchyPatch) => (
    <ToolRow
      key={entry.id}
      patch={entry}
      selected={patch.isOpen(entry)}
      onOpen={() => patch.open(entry)}
      onPin={() => save({ pins: [...saved.pins, entry.id] })}
    />
  );
  const heading = (
    <Text fontSize={14} fontWeight="semibold" color={theme.drawerForegroundMuted}>
      {title}
    </Text>
  );
  return (
    <>
      <View layout={{ flexDirection: "row", alignItems: "center", height: 44 }}>
        {listHeight === 0 ? (
          <View layout={{ flex: 1, paddingLeft: 12 }}>{heading}</View>
        ) : (
          <Pressable
            accessibilityTitle={saved.hidden ? m(msg("Show tools")) : m(msg("Hide tools"))}
            onPress={() => save({ hidden: !saved.hidden })}
            layout={{
              flex: 1,
              height: 44,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingLeft: 12,
            }}
          >
            {heading}
            <Icon
              name={saved.hidden ? "chevron.up" : "chevron.down"}
              size={12}
              color={theme.drawerForegroundMuted}
            />
          </Pressable>
        )}
        {homeUrl === null ? null : (
          <IconButton
            icon="square.grid.2x2"
            label={m(msg("All patches"))}
            onPress={() => openPage(homeUrl, m(msg("All patches")))}
          />
        )}
        <IconButton icon="plus" label={m(msg("New patch"))} onPress={openNewPatch} />
      </View>
      {pins.length === 0 ? null : (
        <View
          layout={{
            flexDirection: "row",
            flexWrap: "wrap",
            gap: 8,
            paddingTop: 2,
            paddingBottom: 8,
          }}
        >
          {pins.map((entry, index) => (
            <PinnedTool
              key={entry.id}
              patch={entry}
              before={pins[index - 1]?.id}
              after={pins[index + 1]?.id}
              selected={patch.isOpen(entry)}
              onOpen={() => patch.open(entry)}
              onMove={(to) => save({ pins: movePin(saved.pins, entry.id, to) })}
              onUnpin={() => save({ pins: saved.pins.filter((id) => id !== entry.id) })}
            />
          ))}
        </View>
      )}
      {saved.hidden || listHeight === 0 ? null : (
        <ScrollView
          contentInsetAdjustmentBehavior="never"
          isNestedScrollingEnabled
          layout={{
            flex: undefined,
            height: Math.min(listHeight, Math.max(SIDEBAR_ROW, height * LIST_SHARE)),
          }}
        >
          <ScrollViewContent>
            {tools.map(row)}
            {folded ? (
              <SidebarRow
                icon={
                  <Icon
                    name={pagesOpen ? "chevron.down" : "chevron.right"}
                    size={15}
                    color={theme.drawerForegroundMuted}
                  />
                }
                title={m(msg({ context: "company pages, a list heading" })`Pages`)}
                onPress={() => setPagesOpen((shown) => !shown)}
              />
            ) : null}
            {folded && !pagesOpen ? null : pages.map(row)}
          </ScrollViewContent>
        </ScrollView>
      )}
    </>
  );
}

/** Opens a patch beside the conversation the person is in, so a question and its evidence stay together. */
function useOpenPatch() {
  const { openPage } = usePatchyNavigation();
  const beside = useAtomValue(besideChatAtom);
  const detail = useSelectedSplitDetail("Chats");
  // A narrow iPad has no room beside the conversation, so there a tool takes its place.
  const fitsBeside = useContext(InspectorColumnSupportedContext) && detail?.name === "Thread";
  return {
    isOpen: ({ address }: PatchyPatch) =>
      (detail?.name === "PatchyPage" && detail.params.url === address) ||
      (fitsBeside && beside?.url === address),
    open: ({ address, title }: PatchyPatch) => {
      if (!fitsBeside) openPage(address, title);
      else setBesideChat(beside?.url === address ? null : { url: address, title });
    },
  };
}

function ToolRow(props: {
  readonly patch: PatchyPatch;
  readonly selected: boolean;
  readonly onOpen: () => void;
  readonly onPin: () => void;
}) {
  const { patch } = props;
  const m = useMessages();
  return (
    <ContextMenu
      items={[{ id: "pin", title: m(msg("Pin")), systemImage: "pin" }]}
      onSelect={props.onPin}
    >
      <SidebarRow
        icon={<PatchMark patch={patch} size={32} />}
        title={patch.title}
        selected={props.selected}
        accessory={
          // Out to the row's edge, under the heading's own buttons.
          <View layout={{ marginRight: -12 }}>
            <IconButton
              icon="pin"
              size={16}
              label={m(msg`Pin ${{ title: patch.title }}`)}
              onPress={props.onPin}
            />
          </View>
        }
        onPress={props.onOpen}
      />
    </ContextMenu>
  );
}

function PinnedTool(props: {
  readonly patch: PatchyPatch;
  /** The pins on either side, where Move puts it. */
  readonly before: string | undefined;
  readonly after: string | undefined;
  readonly selected: boolean;
  readonly onOpen: () => void;
  readonly onMove: (to: string) => void;
  readonly onUnpin: () => void;
}) {
  const { patch, before, after } = props;
  const m = useMessages();
  const theme = useTheme();
  const items: MenuEntry[] = [
    ...(before === undefined
      ? []
      : [{ id: "before", title: m(msg("Move left")), systemImage: "arrow.left" }]),
    ...(after === undefined
      ? []
      : [{ id: "after", title: m(msg("Move right")), systemImage: "arrow.right" }]),
    { id: "unpin", title: m(msg("Unpin")), systemImage: "pin.slash" },
  ];
  return (
    <ContextMenu
      title={patch.title}
      items={items}
      onSelect={(id) => {
        const to = id === "before" ? before : id === "after" ? after : undefined;
        if (to === undefined) props.onUnpin();
        else props.onMove(to);
      }}
    >
      <Pressable
        accessibilityTitle={patch.title}
        onPress={props.onOpen}
        layout={{ width: TILE, height: TILE, alignItems: "center", justifyContent: "center" }}
        style={{
          background: props.selected ? theme.threadSelected : theme.subtle,
          cornerRadius: 14,
        }}
      >
        <PatchMark patch={patch} size={32} />
      </Pressable>
    </ContextMenu>
  );
}
