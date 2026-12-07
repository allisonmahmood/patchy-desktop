// Patchy prototype: the app's own window and Patchy (PATCHY.md › One sign-in). Unseen views read the
// window's sign-in from the page Home lands on (windowCheckOf); run a logout through Patchy's own
// form, confirmed by a fresh Home; and open a browser sign-in's handed-over address, then check
// again. Script only ever runs on the configured instance's own origin.
import { useEffect, useRef, useState } from "react";

import { isElectron } from "~/env";
import { usePrimaryEnvironment, usePrimaryEnvironmentId } from "~/state/environments";

import { type PatchyWebview, PatchyWebviewFrame } from "./PatchyFullPage";
import { useOpenPatchyPage } from "./openPatchyPage";
import {
  clearWindowLogout,
  useComputerStep,
  logOutWindow,
  settleHandoff,
  useBrowserSignInFinish,
  usePatchyHandoff,
  usePatchyWindowLogout,
  windowLoggedOut,
} from "./patchySignIn";
import { type HomePage, windowCheckOf, windowLogoutStep } from "./patchySignIn.logic";
import {
  type PatchyWindowAccount,
  usePatchySession,
  usePatchyStatus,
  usePatchyWindowRecheck,
} from "./patchyState";

/** How long a check waits for Home before its answer is unknown. */
const CHECK_WAIT_MS = 8_000;
/** How long a sign-out waits for Patchy's logout before saying the window couldn't sign out. */
const LOGOUT_WAIT_MS = 15_000;
/** How long a lost acknowledgement of a finished window logout waits before it is sent again. */
const ACKNOWLEDGE_RETRY_MS = 2_000;
/** The window coming back after this long checks again. */
const RECHECK_AFTER_MS = 5 * 60_000;
/** How long the window's handed-over sign-in may take to come back to the instance. */
const HANDOFF_WAIT_MS = 20_000;

/**
 * The page just loaded, as windowCheckOf reads it: how Patchy served it (its navigation's own
 * status: a fetch would be refused by the CSP of most of Patchy's doors), its path, the forms that
 * say what it is, and who its account menu names, when it has one.
 */
const PAGE = `(() => {
  const status = performance.getEntriesByType("navigation")[0]?.responseStatus ?? null;
  const head = document.querySelector("#account-menu .menu-head");
  const name = head?.querySelector("strong")?.textContent?.trim() || null;
  const email = head === null ? null : Array.from(head.childNodes)
    .filter((node) => node.nodeType === Node.TEXT_NODE)
    .map((node) => node.textContent ?? "")
    .join("")
    .trim() || null;
  return {
    status,
    path: location.pathname,
    accountMenu: head !== null,
    termsForm: document.querySelector('form[action="/auth/terms"]') !== null,
    logoutForm: document.querySelector('form[action="/logout"]') !== null,
    name,
    email,
  };
})()`;

/**
 * Submits Patchy's own sign-out form from the page it is on (every page for someone with a session
 * carries one; form-action allows it where a fetch isn't), or the same form if this page lacks it.
 */
const LOGOUT = `(() => {
  const form = document.querySelector('form[action="/logout"]') ??
    Object.assign(document.createElement("form"), { method: "post", action: "/logout" });
  if (!form.isConnected) document.body.append(form);
  form.submit();
  return true;
})()`;

const originOf = (url: string) => URL.parse(url)?.origin ?? null;
const pathOf = (url: string) => URL.parse(url)?.pathname ?? "";

interface Page extends HomePage {
  readonly name: string | null;
  readonly email: string | null;
}

/** Runs `script` only on the instance's own origin; elsewhere, undefined. */
const onInstance = (webview: PatchyWebview, instance: string, script: string): Promise<unknown> =>
  originOf(webview.getURL()) === instance
    ? webview.executeJavaScript(script).catch(() => undefined)
    : Promise.resolve(undefined);

const readPage = (webview: PatchyWebview, instance: string): Promise<Page | null> =>
  onInstance(webview, instance, PAGE).then((value) =>
    typeof value === "object" && value !== null ? (value as Page) : null,
  );

/** When the window was last checked, so coming back soon after doesn't check again. */
let lastCheckAt = 0;

/** Records a check's answer, unless a newer check was asked for since; the settled check unmounts. */
function settleCheck(key: string, page: Page | null) {
  if (usePatchySession.getState().wanted !== key) return;
  const state = windowCheckOf(page);
  const account: PatchyWindowAccount | null =
    state === "signedIn" ? { name: page?.name ?? null, email: page?.email ?? null } : null;
  usePatchySession.setState({ state, account, checked: true, settled: key });
}

export function PatchySessionHost() {
  const status = usePatchyStatus();
  // Adding this computer follows consent in the same view.
  useComputerStep(useOpenPatchyPage());
  // A sign-in in the person's browser comes back here: the window is signed in from it.
  useBrowserSignInFinish();
  const handoff = usePatchyHandoff();
  const environmentId = usePrimaryEnvironmentId();
  // Only while the server is there to hear an acknowledgement is one sent, or sent again.
  const serverThere = usePrimaryEnvironment()?.connection.phase === "connected";
  const logout = usePatchyWindowLogout();
  const [focusCheck, setCheck] = useState(0);
  const asked = usePatchyWindowRecheck((state) => state.count);
  const settled = usePatchySession((state) => state.settled);
  const instance = status?.instanceUrl ?? null;
  // Pair or no pair: a person whose consent was refused may still be signed in to Patchy here.
  const checking =
    isElectron && environmentId !== null && instance !== null && status?.homeUrl !== null;
  const generation = status?.generation ?? 0;
  const signingIn = status?.signingIn === true;
  // The test file's dev sign-in link names its person (`as`) and signs the window in on the way.
  const devLink =
    status?.signInUrl != null && URL.parse(status.signInUrl)?.searchParams.has("as") === true;
  const checkUrl = devLink && status?.connected ? status.signInUrl! : (status?.homeUrl ?? null);
  const key = `check:${generation}:${signingIn}:${logout.round}:${focusCheck + asked}`;
  const pendingLogout = status?.windowLogout ?? null;

  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- the server keeps a sign-out's window logout pending across a quit and across windows
  useEffect(() => {
    // The browser client has no window of its own to sign out: nothing to wait for.
    if (!isElectron) {
      if (pendingLogout !== null && serverThere) void windowLoggedOut(pendingLogout.id, true);
      return;
    }
    const step = windowLogoutStep(pendingLogout, logout);
    if (step.kind === "start") logOutWindow(step.url, step.id);
    else if (step.kind === "clear") clearWindowLogout();
    else if (step.kind === "acknowledge" && serverThere) {
      // A lost acknowledgement, confirmed or finished here, is sent again until the server lets go
      // of the id; with the server gone this stops, and its return starts it again.
      let stopped = false;
      let timer: number | undefined;
      const acknowledge = async () => {
        if (stopped || (await windowLoggedOut(step.id, step.confirmed)) || stopped) return;
        timer = window.setTimeout(() => void acknowledge(), ACKNOWLEDGE_RETRY_MS);
      };
      void acknowledge();
      return () => {
        stopped = true;
        window.clearTimeout(timer);
      };
    }
    return undefined;
  }, [pendingLogout, logout, serverThere]);

  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- with no instance there is no window sign-in to check
  useEffect(() => {
    if (!checking) usePatchySession.setState({ state: "signedOut", account: null, checked: false });
  }, [checking]);

  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- names the check wanted now, so an older one's answer is dropped
  useEffect(() => {
    usePatchySession.setState({ wanted: key });
  }, [key]);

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
      {checking &&
      checkUrl !== null &&
      instance !== null &&
      logout.outcome !== "pending" &&
      settled !== key ? (
        <WindowCheck
          key={key}
          checkKey={key}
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
      {isElectron &&
      environmentId !== null &&
      instance !== null &&
      handoff.phase === "redeeming" &&
      handoff.url !== null &&
      handoff.generation === generation ? (
        <WindowHandoff
          key={`handoff:${handoff.attempt}`}
          environmentId={environmentId}
          instance={instance}
          url={handoff.url}
        />
      ) : null}
    </>
  );
}

/**
 * Opens the window's sign-in a browser sign-in handed over, unseen, on the shared profile, and lets
 * it go once a page of the instance loads (Home, or Patchy's refusal) or after a wait. Arriving isn't
 * proof: settling checks the window afresh, and that check is the answer.
 */
function WindowHandoff(props: {
  readonly environmentId: Parameters<typeof PatchyWebviewFrame>[0]["environmentId"];
  readonly instance: string;
  readonly url: string;
}) {
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- gives up on an address that doesn't come back
  useEffect(() => {
    const timer = window.setTimeout(settleHandoff, HANDOFF_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <Unseen
      environmentId={props.environmentId}
      url={props.url}
      onLoad={(webview) => {
        if (originOf(webview.getURL()) === props.instance) settleHandoff();
      }}
    />
  );
}

/** One check of the window's sign-in; it settles on Home's answer, or unknown after a wait. */
function WindowCheck(props: {
  readonly checkKey: string;
  readonly environmentId: Parameters<typeof PatchyWebviewFrame>[0]["environmentId"];
  readonly instance: string;
  readonly url: string;
}) {
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- gives up on an instance that doesn't answer, so pages stop waiting
  useEffect(() => {
    lastCheckAt = Date.now();
    usePatchySession.setState({ state: "checking" });
    const timer = window.setTimeout(() => settleCheck(props.checkKey, null), CHECK_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [props.checkKey]);
  return (
    <Unseen
      environmentId={props.environmentId}
      url={props.url}
      onLoad={(webview) => {
        if (pathOf(webview.getURL()) === "/dev/sign-in") return;
        void readPage(webview, props.instance).then((page) => {
          if (page !== null) settleCheck(props.checkKey, page);
        });
      }}
    />
  );
}

/**
 * Ends the window's Patchy session, then has Patchy confirm it: a first page served as the door means
 * already signed out; otherwise Patchy's own logout form is submitted, a 5xx answer fails, and Home is
 * loaded afresh, where only the door says done. Anything else, or no answer in time, leaves "couldn't
 * sign out", with Try again.
 */
function WindowLogout(props: {
  readonly environmentId: Parameters<typeof PatchyWebviewFrame>[0]["environmentId"];
  readonly instance: string;
  readonly url: string;
}) {
  const stage = useRef<"start" | "posted" | "confirming" | "settled">("start");
  const finish = (outcome: "done" | "failed") => {
    if (stage.current === "settled") return;
    stage.current = "settled";
    settleLogout(outcome);
  };
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- gives up on an instance that doesn't answer
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (usePatchyWindowLogout.getState().outcome === "pending") settleLogout("failed");
    }, LOGOUT_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <Unseen
      environmentId={props.environmentId}
      url={props.url}
      onLoad={(webview) => {
        const url = webview.getURL();
        const home = `${props.instance}/`;
        if (stage.current === "start") {
          if (originOf(url) !== props.instance) return;
          stage.current = "posted";
          void readPage(webview, props.instance).then((page) => {
            if (page?.status === 401) return finish("done");
            void onInstance(webview, props.instance, LOGOUT);
          });
        } else if (stage.current === "posted") {
          // Patchy's answer to the logout landed here (its sign-in page, or an identity provider's).
          stage.current = "confirming";
          void readPage(webview, props.instance).then((page) => {
            if (page?.status != null && page.status >= 500) return finish("failed");
            void webview.loadURL(home);
          });
        } else if (stage.current === "confirming") {
          if (originOf(url) !== props.instance || pathOf(url) !== "/") return;
          void readPage(webview, props.instance).then((page) =>
            finish(page?.status === 401 ? "done" : "failed"),
          );
        }
      }}
    />
  );
}

/**
 * How a logout ended. The window's alone (no id: the connection stays) leaves nothing to report;
 * the check that follows says where the window stands.
 */
function settleLogout(outcome: "done" | "failed") {
  if (usePatchyWindowLogout.getState().id === null) {
    usePatchyWindowLogout.setState({ url: null, outcome: null });
  } else {
    usePatchyWindowLogout.setState({ outcome });
  }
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
