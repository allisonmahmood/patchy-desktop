// Patchy prototype: the app's own window and Patchy (PATCHY.md › One sign-in). An unseen view on
// Patchy's Home asks Patchy whether the window is signed in, pair or no pair, and reads who from the
// account menu when the page has one; it also runs a sign-out's same-origin logout and has Patchy
// confirm it. Both only ever run script on the configured instance's own origin.
import { useEffect, useRef, useState } from "react";

import { isElectron } from "~/env";
import { usePrimaryEnvironmentId } from "~/state/environments";

import { type PatchyWebview, PatchyWebviewFrame } from "./PatchyFullPage";
import { usePatchyWindowLogout } from "./patchySignIn";
import {
  type PatchyWindowAccount,
  usePatchySession,
  usePatchyStatus,
  usePatchyWindowRecheck,
} from "./patchyState";

/** How long a page waits for the check before it opens anyway. */
const CHECK_WAIT_MS = 8_000;
/** How long a sign-out waits for Patchy's logout before saying the window couldn't sign out. */
const LOGOUT_WAIT_MS = 15_000;
/** The window coming back after this long checks again. */
const RECHECK_AFTER_MS = 5 * 60_000;

/**
 * Patchy's own answer to whether this window is signed in, read from how it served the page just
 * loaded: its sign-in door answers 401, a page for someone signed in 200. Read from the page's own
 * navigation, not a fetch: the door's CSP (`default-src 'none'`) refuses every fetch.
 */
const ADMISSION = `(() => {
  const status = performance.getEntriesByType("navigation")[0]?.responseStatus;
  return status === 401 ? "signedOut" : status === 200 ? "signedIn" : "unknown";
})()`;

/** Who the page is signed in as, from Patchy's account menu, or null on a page without one. */
const READ_ACCOUNT = `(() => {
  const head = document.querySelector("#account-menu .menu-head");
  if (head === null) return null;
  const name = head.querySelector("strong")?.textContent?.trim() || null;
  const email = Array.from(head.childNodes)
    .filter((node) => node.nodeType === Node.TEXT_NODE)
    .map((node) => node.textContent ?? "")
    .join("")
    .trim() || null;
  return { name, email };
})()`;

/**
 * Patchy's own same-origin sign-out, from the page just loaded, without leaving it. A page served
 * as the door means already signed out. Otherwise it is a page for someone signed in, whose CSP
 * allows same-origin fetches: post `/logout` (Patchy answers 303 once it has cleared the session,
 * 502 when it could not), then ask Patchy for "/", "signedOut" only when the door answers.
 */
const LOGOUT = `(async () => {
  if (performance.getEntriesByType("navigation")[0]?.responseStatus === 401) return "signedOut";
  const posted = await fetch("/logout", {
    method: "POST",
    credentials: "include",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "",
  }).then((response) => response.type === "opaqueredirect", () => false);
  if (!posted) return "failed";
  return fetch("/", { credentials: "include", redirect: "manual", cache: "no-store" }).then(
    (response) =>
      response.status === 401 && response.headers.has("x-patchy-sign-in-url") ? "signedOut" : "unknown",
    () => "unknown",
  );
})()`;

const originOf = (url: string) => URL.parse(url)?.origin ?? null;

/** Runs `script` only on the instance's own origin; elsewhere, undefined. */
const onInstance = (webview: PatchyWebview, instance: string, script: string): Promise<unknown> =>
  originOf(webview.getURL()) === instance
    ? webview.executeJavaScript(script).catch(() => undefined)
    : Promise.resolve(undefined);

const admission = (webview: PatchyWebview, instance: string) =>
  onInstance(webview, instance, ADMISSION).then((answer) =>
    answer === "signedIn" || answer === "signedOut" ? answer : "unknown",
  );

const readAccount = (webview: PatchyWebview, instance: string) =>
  onInstance(webview, instance, READ_ACCOUNT).then((value) =>
    typeof value === "object" && value !== null ? (value as PatchyWindowAccount) : null,
  );

const pathOf = (url: string) => URL.parse(url)?.pathname ?? "";

/** When the window was last checked, so coming back soon after doesn't check again. */
let lastCheckAt = 0;

export function PatchySessionHost() {
  const status = usePatchyStatus();
  const environmentId = usePrimaryEnvironmentId();
  const logout = usePatchyWindowLogout();
  const [focusCheck, setCheck] = useState(0);
  const asked = usePatchyWindowRecheck((state) => state.count);
  const instance = status?.instanceUrl ?? null;
  // Pair or no pair: a person whose consent was refused may still be signed in to Patchy here.
  const checking =
    isElectron && environmentId !== null && instance !== null && status?.homeUrl !== null;
  const generation = status?.generation ?? 0;
  const signingIn = status?.signingIn === true;
  // The test file's dev sign-in signs the window in on the way to Home.
  const devSignIn = status?.signInUrl != null && pathOf(status.signInUrl) === "/dev/sign-in";
  const checkUrl = devSignIn && status?.connected ? status.signInUrl! : (status?.homeUrl ?? null);

  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- with no instance there is no window sign-in to check
  useEffect(() => {
    if (!checking) usePatchySession.setState({ state: "signedOut", account: null, checked: false });
  }, [checking]);

  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- the window's focus is outside React
  useEffect(() => {
    const onFocus = () => {
      if (Date.now() - lastCheckAt > RECHECK_AFTER_MS) setCheck((count) => count + 1);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  return (
    <>
      {checking && checkUrl !== null && instance !== null && logout.outcome !== "pending" ? (
        <WindowCheck
          key={`check:${generation}:${signingIn}:${logout.round}:${focusCheck + asked}`}
          environmentId={environmentId}
          instance={instance}
          url={checkUrl}
        />
      ) : null}
      {isElectron &&
      environmentId !== null &&
      logout.url !== null &&
      logout.outcome === "pending" ? (
        <WindowLogout
          key={`logout:${logout.round}`}
          environmentId={environmentId}
          instance={originOf(logout.url) ?? ""}
          url={logout.url}
        />
      ) : null}
    </>
  );
}

/** One check of the window's sign-in; a new one mounts for every reason to check again. */
function WindowCheck(props: {
  readonly environmentId: Parameters<typeof PatchyWebviewFrame>[0]["environmentId"];
  readonly instance: string;
  readonly url: string;
}) {
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- gives up on an unreachable instance so pages stop waiting
  useEffect(() => {
    lastCheckAt = Date.now();
    usePatchySession.setState({ state: "checking" });
    const timer = window.setTimeout(() => {
      if (usePatchySession.getState().state === "checking") {
        usePatchySession.setState({ state: "signedOut", account: null, checked: true });
      }
    }, CHECK_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <Unseen
      environmentId={props.environmentId}
      url={props.url}
      onLoad={(webview) => {
        if (pathOf(webview.getURL()) === "/dev/sign-in") return;
        void admission(webview, props.instance).then(async (answer) => {
          const account = answer === "signedIn" ? await readAccount(webview, props.instance) : null;
          usePatchySession.setState(
            answer === "signedIn"
              ? {
                  state: "signedIn",
                  account: account ?? { name: null, email: null },
                  checked: true,
                }
              : { state: "signedOut", account: null, checked: true },
          );
        });
      }}
    />
  );
}

/**
 * Runs Patchy's logout once, from the first page the view loads on the instance, and says done
 * only when Patchy confirms the window signed out. Patchy's own failure (a 502 that clears nothing),
 * a page that refuses the fetch, or no answer leaves "couldn't sign out", with Try again.
 */
function WindowLogout(props: {
  readonly environmentId: Parameters<typeof PatchyWebviewFrame>[0]["environmentId"];
  readonly instance: string;
  readonly url: string;
}) {
  // Once per mount: a page can report more than one finished load.
  const posted = useRef(false);
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- gives up on an unreachable instance
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (usePatchyWindowLogout.getState().outcome === "pending") {
        usePatchyWindowLogout.setState({ outcome: "failed" });
      }
    }, LOGOUT_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <Unseen
      environmentId={props.environmentId}
      url={props.url}
      onLoad={(webview) => {
        if (originOf(webview.getURL()) !== props.instance || posted.current) return;
        posted.current = true;
        void onInstance(webview, props.instance, LOGOUT).then((answer) =>
          usePatchyWindowLogout.setState({ outcome: answer === "signedOut" ? "done" : "failed" }),
        );
      }}
    />
  );
}

function Unseen(props: {
  readonly environmentId: Parameters<typeof PatchyWebviewFrame>[0]["environmentId"];
  readonly url: string;
  readonly onLoad: (webview: PatchyWebview) => void;
}) {
  return (
    <div aria-hidden className="pointer-events-none fixed top-0 left-0 flex size-px opacity-0">
      <PatchyWebviewFrame
        environmentId={props.environmentId}
        url={props.url}
        onWebview={() => {}}
        onLoad={props.onLoad}
      />
    </div>
  );
}
