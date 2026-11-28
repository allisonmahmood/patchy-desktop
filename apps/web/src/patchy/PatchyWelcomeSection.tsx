// Patchy prototype: the welcome page's Patchy row. Shows who this app acts for and at which
// company, and that the app has signed its browser profile in to Patchy (PatchySessionHost). Only
// when that could not happen by itself does the row offer Sign in, in an embedded Patchy view.
import { CheckIcon } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { isElectron } from "~/env";
import { usePrimaryEnvironmentId } from "~/state/environments";

import { PatchyGlyph } from "./PatchyMark";
import { PatchyPageHeader } from "./PatchyPageHeader";
import { openInSystemBrowser, type PatchyWebview, PatchyWebviewFrame } from "./PatchyFullPage";
import { usePatchySession, usePatchyStatus } from "./patchyState";

export function PatchyWelcomeSection() {
  const status = usePatchyStatus();
  const environmentId = usePrimaryEnvironmentId();
  const webviewRef = useRef<PatchyWebview | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const session = usePatchySession((state) => state.state);
  const signedIn = session === "signedIn";
  const signInUrl = status?.signInUrl ?? null;

  const startSignIn = () => {
    if (signInUrl === null) return;
    if (isElectron && environmentId !== null) setSigningIn(true);
    else openInSystemBrowser(signInUrl);
  };

  return (
    <section className="grid gap-x-10 border-b border-border/60 py-4 sm:grid-cols-[6rem_minmax(0,1fr)]">
      <h2 className="text-sm leading-10 text-muted-foreground">Patchy</h2>
      <div className="min-w-0">
        <div className="flex h-10 items-center gap-3">
          <PatchyGlyph className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate text-sm text-foreground">
            {status === null
              ? "Checking Patchy…"
              : status.connected
                ? `${status.person ?? "You"} at ${status.company ?? "your company"}`
                : "Not connected to Patchy"}
          </span>
          {signedIn ? (
            <span className="inline-flex items-center gap-1 text-xs text-success-foreground">
              <CheckIcon className="size-3.5" />
              Signed in
            </span>
          ) : session === "signedOut" && signInUrl !== null && !signingIn ? (
            <Button size="xs" variant="outline" onClick={startSignIn}>
              Sign in
            </Button>
          ) : null}
        </div>
        {signingIn && environmentId !== null && signInUrl !== null ? (
          <div className="mt-2 flex h-96 flex-col overflow-hidden rounded-lg border border-border">
            <PatchyPageHeader
              title="Sign in to Patchy"
              onReload={() => webviewRef.current?.reload()}
              onClose={() => setSigningIn(false)}
            />
            <PatchyWebviewFrame
              environmentId={environmentId}
              url={signInUrl}
              onWebview={(webview) => {
                webviewRef.current = webview;
              }}
              onNavigate={(url) => {
                if (new URL(url).pathname.includes("sign-in")) return;
                usePatchySession.setState({ state: "signedIn" });
                // Signed in: the embedded view has done its job; leave the tick a moment, then fold it.
                window.setTimeout(() => setSigningIn(false), 1200);
              }}
            />
          </div>
        ) : null}
      </div>
    </section>
  );
}
