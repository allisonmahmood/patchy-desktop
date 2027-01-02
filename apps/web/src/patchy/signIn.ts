// Patchy: in the desktop app a connection's sign-in needs nothing pasted. The app catches the page's
// answer (apps/desktop/src/patchy/signInCallback.ts) and sends it to the computer that started the
// sign-in, this one or another. A plain browser or an older app can't, so there the person pastes.
// Hook: components/chat/McpSignInDialog.tsx.
import { signInRedirect } from "@patchy-desktop/client-runtime/patchy/signInRedirect";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type { DesktopSignInAnswer } from "@patchy-desktop/contracts/patchy";
import type { ProviderMcpSignInStartResult } from "@patchy-desktop/contracts/provider";
import { useEffect, useEffectEvent, useState } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { randomUUID } from "~/lib/utils";
import { ensureLocalApi } from "~/localApi";
import { useThreadPopoutStore } from "~/threadPopoutStore";

import type { McpSignInStep } from "../components/chat/McpSignInDialog";
import { readProviderAuthCallbackMode } from "../components/settings/providerSignInRouting";

const AGENT_CHECK_MS = 2_000;
/** As long as the app itself listens. An agent may never say that a sign-in was declined. */
const AGENT_WAIT_MS = 10 * 60_000;
/**
 * Not an address. Given it, an agent that already finished its own sign-in says so, and any other
 * refuses it and keeps waiting (`mcpSignIn.complete` in the server's Codex and Claude adapters).
 */
const NO_ADDRESS = "?";

/** A chat's sign-in as the dialog starts it: only an agent on this computer can hold an address here. */
export const startedSignIn = (
  environmentId: EnvironmentId,
  { authorizationUrl, agentListens = false }: ProviderMcpSignInStartResult,
) => ({
  authorizationUrl,
  agentListens: agentListens && readProviderAuthCallbackMode(environmentId) === "server",
});

type Caught = DesktopSignInAnswer | { readonly kind: "paste" };

function catchSignIn(page: string): { readonly answer: Promise<Caught>; cancel: () => void } {
  const bridge = window.desktopBridge;
  if (!bridge?.receiveSignInCallback || signInRedirect(page) === null) {
    return { answer: Promise.resolve({ kind: "paste" }), cancel: () => undefined };
  }
  const attempt = randomUUID();
  return {
    answer: bridge
      .receiveSignInCallback({ attempt, authorizationUrl: page })
      .catch(() => ({ kind: "paste" }) as const),
    cancel: () => void bridge.cancelSignInCallback?.(attempt).catch(() => undefined),
  };
}

/**
 * Opens a sign-in's page and settles it without the person bringing anything back. `pasting` says
 * they have to after all; `paste` lets them, while the app goes on listening.
 */
export function useCaughtSignIn({
  url,
  waiting,
  askAgent,
  onAnswer,
  onSignedIn,
  onFailed,
}: {
  readonly url: string | null;
  /** Whether the page still owes its answer; the app stops listening once it doesn't. */
  readonly waiting: boolean;
  /** Completes a sign-in the agent runs, which it may have finished itself; only for one of those. */
  readonly askAgent: ((callbackUrl: string) => Promise<McpSignInStep<unknown>>) | undefined;
  readonly onAnswer: (callbackUrl: string) => void;
  readonly onSignedIn: () => void;
  /** Without a message, the time ran out. */
  readonly onFailed: (message?: string) => void;
}) {
  const [pasted, setPasted] = useState<string | null>(null);
  const page = waiting ? url : null;
  const view = useOwnerWindow();
  const reveal = () => {
    const popout = useThreadPopoutStore.getState().popouts.find((open) => open.window === view);
    const bridge = window.desktopBridge;
    const revealed = popout ? bridge?.revealThreadPopout(popout.name) : bridge?.revealWindow();
    void revealed?.catch(() => undefined);
  };

  const run = useEffectEvent(
    async (opened: string, answer: Promise<Caught>, over: () => boolean) => {
      const caught = await answer;
      if (over()) return;
      if (caught.kind === "answered") {
        reveal();
        onAnswer(caught.callbackUrl);
        return;
      }
      if (caught.kind === "ended") return onFailed();
      if (caught.kind === "paste" || askAgent === undefined) return setPasted(opened);
      // The agent runs here and listens itself, so its answer never passes through the app.
      await ensureLocalApi()
        .shell.openExternal(opened)
        .catch(() => undefined);
      let pending: string | undefined;
      const until = Date.now() + AGENT_WAIT_MS;
      while (!over()) {
        if (Date.now() > until) return onFailed();
        const step = await askAgent(NO_ADDRESS);
        if (over()) return;
        if (step.ok) {
          reveal();
          onSignedIn();
          return;
        }
        // Its refusal of no address stays the same until the sign-in itself fails.
        pending = pending ?? step.message;
        if (step.message !== pending) return onFailed(step.message);
        await new Promise((resolve) => setTimeout(resolve, AGENT_CHECK_MS));
      }
    },
  );
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- the browser and the app's listener are outside React
  useEffect(() => {
    if (page === null) return;
    let over = false;
    let cancel = () => {};
    // Cancellable, so a remount never opens the page twice.
    const timer = setTimeout(() => {
      const caught = catchSignIn(page);
      cancel = caught.cancel;
      void run(page, caught.answer, () => over);
    }, 0);
    return () => {
      over = true;
      clearTimeout(timer);
      cancel();
    };
  }, [page]);

  const canCatch = window.desktopBridge?.receiveSignInCallback !== undefined;
  return {
    pasting: !canCatch || (url !== null && pasted === url),
    paste: () => setPasted(url),
  };
}
