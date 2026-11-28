// Patchy prototype: the app's connection is the person's sign-in, so the app signs its own browser
// profile in to Patchy at startup, with no step for them. An unseen view on the shared profile
// loads the sign-in address; once it lands outside a sign-in page, every Patchy page opens signed
// in. If it can't (no session yet and no dev sign-in), the welcome page's Patchy row offers Sign in.
import { useEffect } from "react";

import { isElectron } from "~/env";
import { usePrimaryEnvironmentId } from "~/state/environments";

import { PatchyWebviewFrame } from "./PatchyFullPage";
import { usePatchySession, usePatchyStatus } from "./patchyState";

/** How long a page waits for the sign-in before it opens anyway. */
const SIGN_IN_WAIT_MS = 8_000;

export function PatchySessionHost() {
  const status = usePatchyStatus();
  const environmentId = usePrimaryEnvironmentId();
  const checking = usePatchySession((session) => session.state === "checking");
  const signInUrl = status?.connected === true ? status.signInUrl : null;
  const active = isElectron && checking && environmentId !== null && signInUrl !== null;

  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- gives up on an unreachable instance so pages stop waiting
  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => {
      if (usePatchySession.getState().state === "checking") {
        usePatchySession.setState({ state: "signedOut" });
      }
    }, SIGN_IN_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [active]);

  if (!active) return null;
  return (
    <div aria-hidden className="pointer-events-none fixed top-0 left-0 flex size-px opacity-0">
      <PatchyWebviewFrame
        environmentId={environmentId}
        url={signInUrl}
        onWebview={() => {}}
        onNavigate={(url) => {
          usePatchySession.setState({
            state: new URL(url).pathname.includes("sign-in") ? "signedOut" : "signedIn",
          });
        }}
      />
    </div>
  );
}
