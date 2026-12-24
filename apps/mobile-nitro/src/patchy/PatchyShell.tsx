// Patchy's shell around the base app: outside Developer mode one split view of Today, assistants,
// tools and chats; in Developer mode the base's own tabs. Hooks: App.tsx (the tabs screen and the
// sheets above everything).
import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { type ComponentType, useLayoutEffect } from "react";
import { createStackNavigator, NavigationContainer } from "nitro-ui-navigation";
import { useRootContext } from "nitro-ui-renderer";

import { SettingsTab } from "../features/settings/SettingsTab.tsx";
import { useMessages } from "../i18n/messages.ts";
import { createSheetSplitNavigator } from "../navigation/createSheetSplitNavigator.tsx";
import { PresentedGroup, useViewControllerSize } from "../navigation/createSheetStackNavigator.tsx";
import { detailScreens } from "../navigation/detailScreens.tsx";
import { routePresentation } from "../navigation/routePresentations.ts";
import { useOptionalSplitView } from "../navigation/splitView.ts";
import type { TabRoutes } from "../routes.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { NavigationBar } from "../ui/NavigationBar.tsx";
import { ScrollPage } from "../ui/ScrollPage.tsx";
import { useTheme } from "../ui/theme.ts";
import { setAlertButtonTitles } from "../ui/uikit.ts";
import { useDeveloperMode } from "./developerMode.ts";
import {
  besideChatAtom,
  newPatchOpenAtom,
  type PatchyStackRoutes,
  settingsOpenAtom,
} from "./navigation.ts";
import { connectOpenAtom } from "./pairingLink.ts";
import { PatchyAssistantScreen } from "./PatchyAssistant.tsx";
import { PatchyConnect } from "./PatchyConnect.tsx";
import { PatchyHome } from "./PatchyHome.tsx";
import { PatchyNewPatch } from "./PatchyNewPatch.tsx";
import { PatchyPageScreen } from "./PatchyPage.tsx";
import { TodayContent } from "./PatchyToday.tsx";

const Root = createStackNavigator<Pick<TabRoutes, "Chats">>();
const Split = createSheetSplitNavigator<PatchyStackRoutes>();
const PatchyStack = createStackNavigator<PatchyStackRoutes>();

const SIDEBAR_WIDTH = 296;
/** A conversation's narrowest width beside a tool, and the widest a tool takes. */
const CHAT_WIDTH = 430;
const TOOL_WIDTH = { min: 380, max: 760 } as const;

/** The base's tabs in Developer mode, Patchy's own shell otherwise. */
export function withPatchyShell(DeveloperTabs: ComponentType): ComponentType {
  return function PatchyTabsScreen() {
    return useDeveloperMode() ? <DeveloperTabs /> : <EverydayTabs />;
  };
}

// One screen where the base has its tabs, under the name of its Chats tab, so the links,
// notifications and shortcuts that open a chat there still do. A stack, since one tab needs no bar.
function EverydayTabs() {
  const m = useMessages();
  const cancel = m(msg("Cancel"));
  const ok = m(msg("OK"));
  useLayoutEffect(() => {
    setAlertButtonTitles(cancel, ok);
  }, [cancel, ok]);
  return (
    <Root.Navigator initialRouteName="Chats">
      <Root.Screen name="Chats" component={EverydaySplit} options={{ headerShown: false }} />
    </Root.Navigator>
  );
}

function EverydaySplit() {
  const m = useMessages();
  const { width } = useViewControllerSize(useRootContext());
  const toolOpen = useAtomValue(besideChatAtom) !== null;
  // The sidebar steps aside for a tool where the three columns would crowd the conversation.
  const roomForAll = width >= SIDEBAR_WIDTH + CHAT_WIDTH + 560;
  const free = width - CHAT_WIDTH - (roomForAll ? SIDEBAR_WIDTH : 0);
  return (
    <Split.Navigator
      tabName="Chats"
      initialRouteName="Chats"
      screenOptions={routePresentation}
      sidebarWidth={SIDEBAR_WIDTH}
      minimumSidebarWidth={SIDEBAR_WIDTH - 16}
      maximumSidebarWidth={SIDEBAR_WIDTH + 40}
      inspectorWidth={Math.max(TOOL_WIDTH.min, Math.min(TOOL_WIDTH.max, free))}
      minimumDetailWidth={360}
      displayMode={toolOpen && !roomForAll ? "detailOnly" : "sidebarBesideDetail"}
      placeholder={<TodayDetail />}
    >
      <Split.Screen name="Chats" component={PatchyHome} options={{ title: "Patchy" }} />
      <PatchyStack.Screen
        name="PatchyPage"
        component={PatchyPageScreen}
        getId={({ params }) => params.url}
        options={({ route }) => ({ title: route.params.title })}
      />
      <PatchyStack.Screen
        name="PatchyAssistant"
        component={PatchyAssistantScreen}
        getId={({ params }) => `${params.environmentId}:${params.assistantId}`}
        options={{ title: m(msg("Profile")) }}
      />
      {detailScreens(m)}
    </Split.Navigator>
  );
}

/** Today in the detail column, until something opens there. */
function TodayDetail() {
  const theme = useTheme();
  const split = useOptionalSplitView();
  if (split === null || split.isCollapsed) return null;
  return (
    <>
      <NavigationBar title={{ text: "" }} />
      <ScrollPage
        gap={0}
        paddingTop={12}
        paddingBottom={48}
        paddingHorizontal={36}
        background={theme.screen}
      >
        <TodayContent compact={false} />
      </ScrollPage>
    </>
  );
}

const closeSettings = () => appAtomRegistry.set(settingsOpenAtom, false);
const closeNewPatch = () => appAtomRegistry.set(newPatchOpenAtom, false);
const closeConnect = () => appAtomRegistry.set(connectOpenAtom, false);

/** Settings (the base's own pages), New patch and connecting another computer, over everything. */
export function PatchySheets() {
  const open = useAtomValue(settingsOpenAtom);
  const developerMode = useDeveloperMode();
  const connecting = useAtomValue(connectOpenAtom);
  const namingPatch = useAtomValue(newPatchOpenAtom);
  if (developerMode) return null;
  return (
    <>
      {open ? (
        <PresentedGroup presentation="formSheet" detents={[1]} onDismiss={closeSettings}>
          <NavigationContainer>
            <SettingsTab />
          </NavigationContainer>
        </PresentedGroup>
      ) : null}
      {namingPatch ? (
        <PresentedGroup presentation="formSheet" detents={[1]} onDismiss={closeNewPatch}>
          <PatchyNewPatch />
        </PresentedGroup>
      ) : null}
      {connecting ? (
        <PresentedGroup presentation="formSheet" detents={[1]} onDismiss={closeConnect}>
          <PatchyConnect />
        </PresentedGroup>
      ) : null}
    </>
  );
}
