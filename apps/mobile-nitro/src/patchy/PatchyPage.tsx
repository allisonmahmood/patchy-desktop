// A page on Patchy: a tool or All patches, in the app's own web view. Full view it is a screen;
// beside a conversation it is a pane of the third column, or a sheet where there is no room.
import { useAtomValue } from "@effect/atom-react";
import {
  PatchyPage as NativePatchyPage,
  type PatchyPageError,
  type PatchyPageNavigation,
} from "app-patchyviews";
import { msg } from "gt-i18n";
import { type Ref, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import {
  registerView,
  type SharedViewProps,
  Text,
  View,
  viewPropsSetters,
} from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { useInspectorPane } from "../navigation/splitView.ts";
import { openUrl } from "../platform/native.ts";
import { NavigationBar } from "../ui/NavigationBar.tsx";
import { useSafeArea } from "../ui/safeArea.ts";
import { useTheme } from "../ui/theme.ts";
import { PatchMark } from "./marks.tsx";
import { type PatchyRoutes, setBesideChat, usePatchyNavigation } from "./navigation.ts";
import { BodyText, IconButton, Pill } from "./parts.tsx";
import { isPatchyPage, patchesAtom, patchForAddress, patchyHostAtom } from "./state.ts";

interface NativeProps extends SharedViewProps {
  instance?: string;
  url?: string;
  background?: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    PatchyPage: { view: NativePatchyPage; props: NativeProps };
  }
}

const NativePage = registerView("PatchyPage", () => new NativePatchyPage(), {
  ...viewPropsSetters,
  instance: (view, value) => {
    view.instance = value ?? "";
  },
  url: (view, value) => {
    view.url = value ?? "";
  },
  background: (view, value) => {
    view.background = value ?? "";
  },
});

interface PageHandle {
  readonly reload: () => void;
  readonly goBack: () => void;
}

const NOTICEABLE_MS = 1_200;

function Page(props: {
  readonly ref: Ref<PageHandle>;
  readonly url: string;
  readonly title: string;
  readonly onNavigation: (navigation: PatchyPageNavigation) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [error, setError] = useState<PatchyPageError | null>(null);
  const [slow, setSlow] = useState(false);
  // The one it opened on: signing out on the computer mustn't blank a page in use.
  const host = useAtomValue(patchyHostAtom);
  const [instance] = useState(host?.instanceUrl ?? "");
  const native = useRef<NativePatchyPage | null>(null);
  const report = useRef(props.onNavigation);
  useLayoutEffect(() => {
    report.current = props.onNavigation;
  });
  useImperativeHandle(props.ref, () => ({
    reload: () => {
      setError(null);
      native.current?.reload();
    },
    goBack: () => native.current?.goBack(),
  }));
  const [attach] = useState(() => (view: NativePatchyPage | null) => {
    if (view === null) return;
    native.current = view;
    // Said only once a load is slow enough to wonder about.
    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(
      () => setSlow(true),
      NOTICEABLE_MS,
    );
    view.setOnNavigation((navigation) => {
      // Android's own Back can leave a page that failed for one that opens.
      if (navigation.loading) setError(null);
      else {
        clearTimeout(timer);
        timer = undefined;
        setSlow(false);
      }
      report.current(navigation);
    });
    view.setOnError(setError);
    return () => {
      clearTimeout(timer);
      if (native.current === view) native.current = null;
      view.setOnNavigation(undefined);
      view.setOnError(undefined);
    };
  });
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NativePage
        layout={{ flex: 1 }}
        instance={instance}
        url={props.url}
        background={theme.screen}
        ref={attach}
      />
      {slow && error === null ? (
        <View
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            padding: 24,
            alignItems: "center",
          }}
        >
          <BodyText muted>{m(msg`Opening ${{ title: props.title }}…`)}</BodyText>
        </View>
      ) : null}
      {error === null ? null : (
        <View
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
            gap: 16,
            padding: 32,
          }}
          style={{ background: theme.screen }}
        >
          <BodyText bold>
            {error.offline
              ? m(msg("You’re offline."))
              : m(msg`Couldn’t open ${{ title: props.title }}.`)}
          </BodyText>
          <Pill
            label={m(msg("Try again"))}
            onPress={() => {
              setError(null);
              native.current?.reload();
            }}
          />
        </View>
      )}
    </View>
  );
}

/** The page's own name and mark: its patch's while it stays on one, else what opened it. */
function usePageTitle(url: string, opened: string) {
  const patch = patchForAddress(useAtomValue(patchesAtom), url);
  return { patch, title: patch?.title ?? opened };
}

/** A tool in full view. */
export function PatchyPageScreen() {
  const m = useMessages();
  const params = useRoute().params as PatchyRoutes["PatchyPage"];
  const page = useRef<PageHandle>(null);
  const [at, setAt] = useState({ url: params.url, canGoBack: false });
  const { title } = usePageTitle(at.url, params.title);
  return (
    <>
      <NavigationBar
        title={{ text: title }}
        actions={{
          items: [
            ...(at.canGoBack
              ? [{ id: "back", title: m(msg("Go back")), systemImage: "chevron.left" }]
              : []),
            { id: "reload", title: m(msg`Reload ${{ title }}`), systemImage: "arrow.clockwise" },
            {
              id: "browser",
              title: m(msg`Open ${{ title }} in your browser`),
              systemImage: "safari",
            },
          ],
          onSelect: (id) => {
            if (id === "back") page.current?.goBack();
            else if (id === "reload") page.current?.reload();
            else openUrl(at.url);
          },
        }}
      />
      <Page
        ref={page}
        key={params.url}
        url={params.url}
        title={title}
        onNavigation={({ url, canGoBack }) => setAt({ url, canGoBack })}
      />
    </>
  );
}

/** A tool beside the conversation. */
export function PatchyPagePane(props: { readonly url: string; readonly title: string }) {
  const m = useMessages();
  const theme = useTheme();
  const page = useRef<PageHandle>(null);
  const pane = useInspectorPane();
  const insets = useSafeArea("top");
  const { openPage } = usePatchyNavigation();
  const host = useAtomValue(patchyHostAtom);
  const [at, setAt] = useState({ url: props.url, canGoBack: false });
  const { patch, title } = usePageTitle(at.url, props.title);
  return (
    <View
      layout={{ flex: 1, paddingTop: pane?.presentedInSheet === true ? 0 : insets.top }}
      style={{ background: theme.screen }}
    >
      <View
        layout={{
          height: 44,
          marginBottom: 6,
          flexDirection: "row",
          alignItems: "center",
          gap: 2,
          paddingLeft: at.canGoBack ? 4 : 16,
          paddingRight: 4,
        }}
      >
        {at.canGoBack ? (
          <IconButton
            icon="chevron.left"
            label={m(msg("Go back"))}
            onPress={() => page.current?.goBack()}
          />
        ) : null}
        {patch === null ? null : (
          <View layout={{ marginRight: 10 }}>
            <PatchMark patch={patch} size={28} />
          </View>
        )}
        <Text
          fontSize={17}
          fontWeight="semibold"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="core-text"
          layout={{ flex: 1 }}
        >
          {title}
        </Text>
        <IconButton
          icon="rectangle.lefthalf.inset.filled.arrow.left"
          label={m(msg`Show ${{ title }} in full view`)}
          size={16}
          onPress={() => {
            setBesideChat(null);
            // Mid sign-in the page is on another host, which would lead nowhere on its own.
            openPage(isPatchyPage(at.url, host) ? at.url : props.url, title);
          }}
        />
        <IconButton
          icon="xmark"
          label={m(msg`Close ${{ title }}`)}
          size={16}
          onPress={() => {
            setBesideChat(null);
            pane?.close();
          }}
        />
      </View>
      <Page
        ref={page}
        key={props.url}
        url={props.url}
        title={title}
        onNavigation={({ url, canGoBack }) => setAt({ url, canGoBack })}
      />
    </View>
  );
}
