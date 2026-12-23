// Patchy prototype: a Patchy page full-window, the default way a tool opens. Electron renders it in
// a webview on the default browser profile, the cookie jar the app signs in at startup; the page
// waits for that sign-in, and Close returns to where the person was. The browser client cannot
// host a signed-in page outside a chat, so it offers the system browser instead.
import { T, Var } from "gt-react";
import { DEFAULT_BROWSER_PROFILE_ID } from "@patchy-desktop/contracts/browserProfile";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import { usePreviewWebviewConfig } from "~/browser/previewWebviewConfigState";
import { Button } from "~/components/ui/button";
import { SidebarInset } from "~/components/ui/sidebar";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { usePrimaryEnvironmentId } from "~/state/environments";

import { PatchyPageHeader } from "./PatchyPageHeader";
import { finishedIconEdit, patchSettings } from "./patchyIconEditor";
import { useOpenPatchyPage } from "./openPatchyPage";
import { closePatchySignIn, openInSystemBrowser, usePatchySignInProgress } from "./patchySignIn";
import {
  recheckPatchyWindow,
  usePatchyCameFrom,
  usePatchyPage,
  useToolComputer,
  usePatchySession,
  usePatchyStatus,
} from "./patchyState";

/** Patchy's sign-in pages, which a window sign-in passes through before it lands signed in. */
const SIGN_IN_PATHS = ["/login", "/dev/sign-in", "/oauth/authorize", "/join", "/terms"];

export interface PatchyWebview extends HTMLElement {
  reload: () => void;
  getURL: () => string;
  getTitle: () => string;
  executeJavaScript: (code: string) => Promise<unknown>;
  loadURL: (url: string) => Promise<void>;
}

/** The view's title while adding this computer: the code to compare with Patchy's page. */
export const computerTitle = (code: string, where: "inline" | "page") =>
  where === "page" ? `Add this computer · ${code}` : `Code ${code}`;

/** Beside Patchy's approval page, which says a terminal ran `patchy login`: this app did. */
export function PatchyComputerNote() {
  return (
    <p className="border-b border-border/60 px-3 py-1.5 text-xs text-muted-foreground">
      <T>
        Patchy's page says a terminal ran patchy login: that was this app, adding this computer.
      </T>
    </p>
  );
}

export function PatchyFullPage(props: { readonly url: string }) {
  const router = useRouter();
  const openPage = useOpenPatchyPage();
  const cameFrom = usePatchyCameFrom();
  const status = usePatchyStatus();
  const { view, attemptOver } = usePatchySignInProgress();
  // Patchy's sign-in, opened here from the sidebar or Settings: it doesn't wait on the window's check.
  const signIn = view?.where === "page" && view.url === props.url ? view : null;
  // A page waits only for the window's first check; a later re-check never takes the page away.
  const firstCheck = usePatchySession(
    (session) => session.state === "checking" && !session.checked,
  );
  const signingIn = firstCheck && signIn === null;
  const [currentUrl, setCurrentUrl] = useState(props.url);
  const page = usePatchyPage(currentUrl, useToolComputer());
  const title =
    signIn?.computer !== undefined
      ? computerTitle(signIn.computer, "page")
      : signIn !== null
        ? "Sign in to Patchy"
        : (page?.title ?? "Patchy");
  const environmentId = usePrimaryEnvironmentId();
  const webviewRef = useRef<PatchyWebview | null>(null);
  const [reloads, setReloads] = useState(0);
  const close = () => {
    // A picker can open over another full-window tool. Leave that tool's own
    // return destination intact, and do not leave the editor on the back stack.
    if (
      router.state.location.state.__TSR_index > 0 &&
      patchSettings(URL.parse(props.url)?.pathname ?? "")?.editingIcon
    ) {
      router.history.back();
      return;
    }
    if (signIn !== null) void closePatchySignIn();
    router.history.push(cameFrom.href ?? "/");
  };
  const homeUrl = status?.homeUrl ?? null;
  const connected = status?.connected === true;

  const windowSignedIn = usePatchySession((session) => session.state === "signedIn");
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- the window's own check is outside React
  useEffect(() => {
    // The window's own sign-in is done once its check says signed in: on to All patches.
    if (signIn === null || signIn.attempt !== null || signIn.computer !== undefined) return;
    if (!windowSignedIn) return;
    void closePatchySignIn();
    if (homeUrl !== null) openPage(homeUrl);
  }, [signIn, windowSignedIn, homeUrl, openPage]);

  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- the server's sign-in attempt is outside React
  useEffect(() => {
    // Adding this computer comes next, in this view (PatchySessionHost's computer step).
    if (signIn === null || !attemptOver || status?.building.state === "settingUp") return;
    void closePatchySignIn();
    // Signed in: the view becomes All patches; otherwise back, where the sidebar says why.
    if (connected && homeUrl !== null) openPage(homeUrl);
    else router.history.push(cameFrom.href ?? "/");
  }, [signIn, attemptOver, connected, homeUrl, openPage, router, cameFrom.href, status]);

  return (
    <SidebarInset role="main" className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <PatchyPageHeader
          title={title}
          patch={page?.patch}
          onReload={() => {
            if (webviewRef.current) webviewRef.current.reload();
            else setReloads((count) => count + 1);
          }}
          onBesideChat={
            isElectron && cameFrom.threadRef !== null
              ? () => openPage(page?.patch ? currentUrl : props.url, { besideChat: true })
              : undefined
          }
          onOpenInBrowser={() => openInSystemBrowser(webviewRef.current?.getURL() ?? props.url)}
          onClose={close}
        />
        {signIn?.computer !== undefined ? <PatchyComputerNote /> : null}
        {isElectron && signingIn ? (
          <div className="flex-1" />
        ) : isElectron && environmentId !== null ? (
          <PatchyWebviewFrame
            key={`${props.url}#${reloads}`}
            environmentId={environmentId}
            url={props.url}
            onWebview={(webview) => {
              webviewRef.current = webview;
            }}
            onNavigate={(url) => {
              const destination = new URL(url);
              if (finishedIconEdit(props.url, destination)) {
                close();
                return;
              }
              setCurrentUrl(url);
              const path = destination.pathname;
              const onSignInPage = SIGN_IN_PATHS.some((prefix) => path.startsWith(prefix));
              // A tool Patchy sent to its sign-in, or the window's own sign-in past it: check the
              // window again, so the sidebar says what is true (signed out, or someone else).
              const openedAtSignIn = new URL(props.url).pathname.startsWith("/login");
              if (
                signIn === null
                  ? path.startsWith("/login") && !openedAtSignIn
                  : signIn.attempt === null && !onSignInPage
              ) {
                recheckPatchyWindow();
              }
            }}
          />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
            <p className="max-w-sm text-sm text-muted-foreground">
              <T>
                Open a conversation to see <Var>{title}</Var> beside it.
              </T>
            </p>
            <Button size="sm" variant="outline" onClick={() => openInSystemBrowser(props.url)}>
              <T>Open in a new tab</T>
            </Button>
          </div>
        )}
      </div>
    </SidebarInset>
  );
}

/** A Patchy page in Electron, on the default browser profile's partition; `onLoad` hears each load. */
export function PatchyWebviewFrame(props: {
  readonly environmentId: Parameters<typeof usePreviewWebviewConfig>[0];
  readonly url: string;
  readonly onWebview: (webview: PatchyWebview | null) => void;
  readonly onNavigate?: ((url: string) => void) | undefined;
  readonly onLoad?: ((webview: PatchyWebview) => void) | undefined;
}) {
  const config = usePreviewWebviewConfig(props.environmentId, DEFAULT_BROWSER_PROFILE_ID);
  const { onNavigate, onWebview, onLoad } = props;
  if (config === null) return <div className="flex-1" />;
  return (
    <div className="relative min-h-0 flex-1">
      <webview
        ref={(node) => {
          onWebview(node as unknown as PatchyWebview | null);
          if (node === null) return;
          const webview = node as unknown as PatchyWebview;
          const navigated = (event: Event) => onNavigate?.((event as Event & { url: string }).url);
          const loaded = () => onLoad?.(webview);
          node.addEventListener("did-navigate", navigated);
          node.addEventListener("did-finish-load", loaded);
          return () => {
            node.removeEventListener("did-navigate", navigated);
            node.removeEventListener("did-finish-load", loaded);
          };
        }}
        // Electron needs allowpopups at attachment. React drops boolean values for unknown attributes.
        {...({ allowpopups: "true" } as unknown as { readonly allowpopups?: boolean })}
        src={props.url}
        partition={config.partition}
        webpreferences={config.webPreferences}
        className="absolute inset-0 size-full"
      />
    </div>
  );
}
