// Patchy prototype: a Patchy page full-window, used when no conversation is open (and for sign-in).
// Electron renders it in a webview on the default browser profile's partition, the same cookie jar
// as Patchy pages beside a chat. The browser client cannot host a signed-in page outside a chat, so
// it offers the system browser instead.
import { DEFAULT_BROWSER_PROFILE_ID } from "@patchy-desktop/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";

import { usePreviewWebviewConfig } from "~/browser/previewWebviewConfigState";
import { Button } from "~/components/ui/button";
import { SidebarInset } from "~/components/ui/sidebar";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { readLocalApi } from "~/localApi";
import { usePrimaryEnvironmentId } from "~/state/environments";

import { PatchyPageHeader } from "./PatchyPageHeader";
import { usePatchyPageTitle } from "./patchyState";

export interface PatchyWebview extends HTMLElement {
  reload: () => void;
  getURL: () => string;
}

export function openInSystemBrowser(url: string) {
  const api = readLocalApi();
  if (api) void api.shell.openExternal(url);
  else window.open(url, "_blank", "noopener");
}

export function PatchyFullPage(props: { readonly url: string }) {
  const navigate = useNavigate();
  const title = usePatchyPageTitle(props.url) ?? "Patchy";
  const environmentId = usePrimaryEnvironmentId();
  const webviewRef = useRef<PatchyWebview | null>(null);
  const [reloads, setReloads] = useState(0);
  const close = () => void navigate({ to: "/" });

  return (
    <SidebarInset role="main" className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <PatchyPageHeader
          title={title}
          onReload={() => {
            if (webviewRef.current) webviewRef.current.reload();
            else setReloads((count) => count + 1);
          }}
          onOpenInBrowser={() => openInSystemBrowser(webviewRef.current?.getURL() ?? props.url)}
          onClose={close}
        />
        {isElectron && environmentId !== null ? (
          <PatchyWebviewFrame
            key={`${props.url}#${reloads}`}
            environmentId={environmentId}
            url={props.url}
            onWebview={(webview) => {
              webviewRef.current = webview;
            }}
          />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
            <p className="max-w-sm text-sm text-muted-foreground">
              Open a conversation to see {title} beside it.
            </p>
            <Button size="sm" variant="outline" onClick={() => openInSystemBrowser(props.url)}>
              Open in a new tab
            </Button>
          </div>
        )}
      </div>
    </SidebarInset>
  );
}

/** A Patchy page in Electron, on the default browser profile's partition. */
export function PatchyWebviewFrame(props: {
  readonly environmentId: Parameters<typeof usePreviewWebviewConfig>[0];
  readonly url: string;
  readonly onWebview: (webview: PatchyWebview | null) => void;
  readonly onNavigate?: ((url: string) => void) | undefined;
}) {
  const config = usePreviewWebviewConfig(props.environmentId, DEFAULT_BROWSER_PROFILE_ID);
  const { onNavigate, onWebview } = props;
  if (config === null) return <div className="flex-1" />;
  return (
    <div className="relative min-h-0 flex-1">
      <webview
        ref={(node) => {
          onWebview(node as unknown as PatchyWebview | null);
          if (node === null || onNavigate === undefined) return;
          const listener = (event: Event) => onNavigate((event as Event & { url: string }).url);
          node.addEventListener("did-navigate", listener);
          return () => node.removeEventListener("did-navigate", listener);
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
