// Patchy prototype: the welcome page's Patchy row, also the first-open card's Patchy step. One line
// says where the connection stands (patchySignIn.logic.ts) with its way out. Sign in opens Patchy's
// consent in the person's own browser where Patchy offers it, else in an embedded view right here,
// which folds once the app is connected and its own window is checked signed in.
import { T, useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { Button } from "~/components/ui/button";
import { isElectron } from "~/env";
import { usePrimaryEnvironmentId } from "~/state/environments";

import { PatchyGlyph } from "./PatchyMark";
import { PatchyPageHeader } from "./PatchyPageHeader";
import {
  computerTitle,
  PatchyComputerNote,
  type PatchyWebview,
  PatchyWebviewFrame,
} from "./PatchyFullPage";
import {
  closePatchySignIn,
  finishWindowLogoutHere,
  openBrowserSignInAgain,
  openInSystemBrowser,
  retryPatchy,
  retryWindowLogout,
  setUpBuilding,
  signInWindow,
  signOutOfPatchy,
  signOutWindowOnly,
  startPatchySignIn,
  usePatchySignInProgress,
  usePatchyWindow,
} from "./patchySignIn";
import { actionLabel, buildingLine, type PatchyAction, patchyLine } from "./patchySignIn.logic";
import { recheckPatchyWindow, usePatchyStatus } from "./patchyState";

/**
 * Runs a line's way out; the welcome row shows Patchy's pages inline. Returns the address of a page
 * to open in the app, or null (nothing to open, or it opened in the person's browser).
 */
export async function runPatchyAction(action: PatchyAction, where: "inline" | "page") {
  switch (action) {
    case "signIn":
    case "reconnect": {
      const url = await startPatchySignIn(isElectron ? where : "page");
      // The browser client has no window of its own: Patchy's page opens in the system browser.
      if (url !== null && !isElectron) openInSystemBrowser(url);
      return url;
    }
    case "signInWindow":
      return signInWindow(where);
    case "openBrowserAgain":
      openBrowserSignInAgain();
      return null;
    case "cancelSignIn":
      await closePatchySignIn();
      return null;
    case "signOutWindow":
      signOutWindowOnly();
      return null;
    case "signOut":
    case "retrySignOut":
      await signOutOfPatchy();
      return null;
    case "retryWindowLogout":
      retryWindowLogout();
      return null;
    case "finishWindowLogoutHere":
      await finishWindowLogoutHere();
      return null;
    case "retryWindowCheck":
      recheckPatchyWindow();
      return null;
    case "retry":
      // Asks Patchy again (the tool list), not just this app's own status.
      await retryPatchy();
      return null;
    case "finishSetup":
    case "reconnectBuilding":
    case "retryBuilding":
      await setUpBuilding(where);
      return null;
  }
}

export function PatchyWelcomeSection({ signInOnly = false }: { readonly signInOnly?: boolean }) {
  const gt = useGT();
  const status = usePatchyStatus();
  const environmentId = usePrimaryEnvironmentId();
  const webviewRef = useRef<PatchyWebview | null>(null);
  const { view, attemptOver } = usePatchySignInProgress();
  const patchyWindow = usePatchyWindow(status?.person ?? null);
  const windowState = patchyWindow.signIn;
  // A sign-in in the person's browser has no view here: the line speaks for it.
  const inline =
    view?.where === "inline" && view.browser !== true && isElectron && environmentId !== null
      ? view
      : null;
  const line = status === null ? null : patchyLine(status, patchyWindow);
  // Building's own line, beneath, only while it isn't ready.
  const building = signInOnly || status === null || line?.ok !== true ? null : buildingLine(status);
  const connected = status?.connected === true;
  // Adding this computer comes next, in this same view, while building sets up.
  const buildingNext = status?.building.state === "settingUp";
  const done =
    inline !== null &&
    inline.computer === undefined &&
    ((inline.attempt !== null &&
      attemptOver &&
      !buildingNext &&
      (!connected || windowState === "signedIn")) ||
      // The window's own sign-in folds once checked, as someone else too: the line then says so.
      (inline.attempt === null && (windowState === "signedIn" || windowState === "otherAccount")));

  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- folds the view once the server and the window agree
  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => void closePatchySignIn(), connected ? 1200 : 0);
    return () => window.clearTimeout(timer);
  }, [done, connected]);

  if (signInOnly && line?.signedOut && inline === null) {
    return (
      <Button size="lg" onClick={() => void runPatchyAction("signIn", "inline")}>
        <T>Sign in to Patchy</T>
      </Button>
    );
  }
  return (
    <section className="grid gap-x-10 border-b border-border/60 py-4 sm:grid-cols-[6rem_minmax(0,1fr)]">
      <h2 className="text-sm leading-10 text-muted-foreground">Patchy</h2>
      <div className="min-w-0">
        <div className="flex h-10 items-center gap-3">
          <PatchyGlyph className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate text-sm text-foreground">
            {line?.text ?? gt`Checking Patchy…`}
          </span>
          {line?.ok ? (
            <span className="inline-flex items-center gap-1 text-xs text-success-foreground">
              <CheckIcon className="size-3.5" />
              <T>Signed in</T>
            </span>
          ) : line?.action != null && inline === null ? (
            [line.action, ...(line.secondary === undefined ? [] : [line.secondary])].map((each) => (
              <Button
                key={each}
                size="xs"
                variant={signInOnly && each === "signIn" ? "default" : "outline"}
                onClick={() => void runPatchyAction(each, "inline")}
              >
                {actionLabel[each]}
              </Button>
            ))
          ) : null}
        </div>
        {building !== null && !building.ok && inline === null ? (
          <div className="flex h-8 items-center gap-3 ps-7">
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              {building.text}
            </span>
            {building.action !== null ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => void runPatchyAction(building.action!, "inline")}
              >
                {actionLabel[building.action]}
              </Button>
            ) : null}
          </div>
        ) : null}
        {inline !== null && environmentId !== null ? (
          <div className="mt-2 flex h-96 flex-col overflow-hidden rounded-lg border border-border">
            <PatchyPageHeader
              title={
                inline.computer === undefined
                  ? gt`Sign in to Patchy`
                  : computerTitle(inline.computer, "inline")
              }
              onReload={() => webviewRef.current?.reload()}
              onClose={() => void closePatchySignIn()}
            />
            {inline.computer === undefined ? null : <PatchyComputerNote />}
            <PatchyWebviewFrame
              key={inline.url}
              environmentId={environmentId}
              url={inline.url}
              onWebview={(webview) => {
                webviewRef.current = webview;
              }}
              onNavigate={
                inline.attempt !== null
                  ? undefined
                  : (url) => {
                      // Past Patchy's sign-in pages: check who the window is signed in as now.
                      const path = new URL(url).pathname;
                      if (
                        !["/login", "/dev/sign-in", "/join", "/terms"].some((p) =>
                          path.startsWith(p),
                        )
                      ) {
                        recheckPatchyWindow();
                      }
                    }
              }
            />
          </div>
        ) : null}
      </div>
    </section>
  );
}
