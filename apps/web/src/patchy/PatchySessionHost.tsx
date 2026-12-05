// Patchy prototype: checks the app's own window is signed in, and as whom, from the account menu on
// Patchy's own Home, whenever the connection changes, a tool lands on sign-in or the window returns
// after five minutes; and runs a sign-out's Patchy logout in an unseen view (PATCHY.md › One sign-in).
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

/** Who the page is signed in as, from Patchy's account menu, or null on a signed-out page. */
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

/** Patchy's own sign-out form, posted from Patchy's own page. */
const LOGOUT = `(() => {
  const form = document.createElement("form");
  form.method = "post";
  form.action = "/logout";
  document.body.append(form);
  form.submit();
  return true;
})()`;

const readAccount = (webview: PatchyWebview): Promise<PatchyWindowAccount | null> =>
  webview
    .executeJavaScript(READ_ACCOUNT)
    .then((value) =>
      typeof value === "object" && value !== null ? (value as PatchyWindowAccount) : null,
    )
    .catch(() => null);

const pathOf = (url: string) => {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
};

/** When the window was last checked, so coming back soon after doesn't check again. */
let lastCheckAt = 0;

export function PatchySessionHost() {
  const status = usePatchyStatus();
  const environmentId = usePrimaryEnvironmentId();
  const logout = usePatchyWindowLogout((state) => state.url);
  const [focusCheck, setCheck] = useState(0);
  const asked = usePatchyWindowRecheck((state) => state.count);
  const connected =
    isElectron && environmentId !== null && status?.connected === true && status.homeUrl !== null;
  const generation = status?.generation ?? 0;
  // The test file's dev sign-in signs the window in on the way to Home; a real sign-in already has.
  const devSignIn =
    status?.signInUrl !== null &&
    status?.signInUrl !== undefined &&
    pathOf(status.signInUrl) === "/dev/sign-in";
  const checkUrl = devSignIn ? status!.signInUrl! : (status?.homeUrl ?? null);

  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- not connected, there is no window sign-in to check
  useEffect(() => {
    if (!connected)
      usePatchySession.setState({ state: "signedOut", account: null, checked: false });
  }, [connected]);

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
      {connected && checkUrl !== null ? (
        <WindowCheck
          key={`check:${generation}:${focusCheck + asked}`}
          environmentId={environmentId}
          url={checkUrl}
        />
      ) : null}
      {isElectron && environmentId !== null && logout !== null ? (
        <WindowLogout key={`logout:${logout}`} environmentId={environmentId} url={logout} />
      ) : null}
    </>
  );
}

/** One check of the window's sign-in; a new one mounts for every reason to check again. */
function WindowCheck(props: {
  readonly environmentId: Parameters<typeof PatchyWebviewFrame>[0]["environmentId"];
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
        void readAccount(webview).then((account) =>
          usePatchySession.setState(
            account === null
              ? { state: "signedOut", account: null, checked: true }
              : { state: "signedIn", account, checked: true },
          ),
        );
      }}
    />
  );
}

/** Posts Patchy's logout from its own page once, and reports whether the window signed out. */
function WindowLogout(props: {
  readonly environmentId: Parameters<typeof PatchyWebviewFrame>[0]["environmentId"];
  readonly url: string;
}) {
  const submitted = useRef(false);
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- gives up on an unreachable instance
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (usePatchyWindowLogout.getState().outcome === "pending") {
        usePatchyWindowLogout.setState({ url: null, outcome: "failed" });
      }
    }, LOGOUT_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <Unseen
      environmentId={props.environmentId}
      url={props.url}
      onLoad={(webview) => {
        void readAccount(webview).then((account) => {
          if (account === null) {
            usePatchyWindowLogout.setState({ url: null, outcome: "done" });
          } else if (!submitted.current) {
            submitted.current = true;
            void webview.executeJavaScript(LOGOUT).catch(() => undefined);
          } else {
            usePatchyWindowLogout.setState({ url: null, outcome: "failed" });
          }
        });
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
