import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { useCaughtSignIn } from "../../patchy/signIn";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";

/** A step's outcome, or why it failed. */
export type McpSignInStep<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly message: string };

/** The page to approve on (null: already signed in), and whether the agent takes its answer itself. */
interface McpSignInStart {
  readonly authorizationUrl: string | null;
  readonly agentListens?: boolean;
}

type SignIn =
  | { readonly phase: "starting" }
  | { readonly phase: "ready"; readonly url: string; readonly agentListens: boolean }
  | { readonly phase: "finishing"; readonly url: string }
  | { readonly phase: "failed"; readonly url: string | null; readonly message: string };

/**
 * The paste-back sign-in for an MCP server: the user approves in a browser, then pastes the
 * address it lands on, which is often a localhost page on another machine. Callers decide who
 * signs in, the agent or Patchy.
 */
export function useMcpSignInDialog(
  options: {
    readonly server: string;
    readonly successAction?: { children: string; onClick: () => void } | undefined;
    readonly start: () => Promise<McpSignInStep<McpSignInStart>>;
    readonly complete: (callbackUrl: string) => Promise<McpSignInStep<unknown>>;
  } | null,
) {
  const gt = useGT();
  const formId = useId();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [signIn, setSignIn] = useState<SignIn | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  // Counts attempts, so a result that lands after a close or a restart changes nothing.
  const attempt = useRef(0);
  // A second thread may report the same failure while the browser is open.
  const [active, setActive] = useState<typeof options>(null);

  const close = () => {
    attempt.current += 1;
    setSignIn(null);
    setActive(null);
  };
  const done = ({ server, successAction }: NonNullable<typeof options>) => {
    close();
    toastManager.add({
      type: "success",
      title: gt`Signed in to ${{ server }}`,
      ...(successAction ? { actionProps: successAction } : {}),
    });
  };
  const begin = async () => {
    const flow = active ?? options;
    if (!flow) return;
    const current = ++attempt.current;
    setActive(flow);
    setSignIn({ phase: "starting" });
    setCallbackUrl("");
    const result = await flow.start();
    if (current !== attempt.current) return;
    if (!result.ok) {
      setSignIn({ phase: "failed", url: null, message: result.message });
    } else if (result.value.authorizationUrl === null) {
      done(flow);
    } else {
      const { authorizationUrl, agentListens = false } = result.value;
      setSignIn({ phase: "ready", url: authorizationUrl, agentListens });
    }
  };
  const finish = async (url: string, address: string) => {
    if (!active || address.length === 0) return;
    const current = attempt.current;
    setSignIn({ phase: "finishing", url });
    const result = await active.complete(address);
    if (current !== attempt.current) return;
    if (!result.ok) {
      setSignIn({ phase: "failed", url, message: result.message });
    } else {
      done(active);
    }
  };
  const url = signIn !== null && signIn.phase !== "starting" ? signIn.url : null;
  const { pasting, paste } = useCaughtSignIn({
    url,
    waiting: signIn?.phase === "ready",
    askAgent: signIn?.phase === "ready" && signIn.agentListens ? active?.complete : undefined,
    onAnswer: (address) => url !== null && void finish(url, address),
    onSignedIn: () => active && done(active),
    onFailed: (message) =>
      setSignIn({
        phase: "failed",
        url: null,
        message: message ?? gt`The sign-in ran out of time.`,
      }),
  });
  // Caught answers can't be corrected by hand, so a failure starts over.
  const startsOver = signIn?.phase === "failed" && (url === null || !pasting);

  const dialog = active && (
    <Dialog
      open={signIn !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Sign in to ${{ server: active.server }}`}</DialogTitle>
          <DialogDescription aria-live="polite">
            {pasting ? (
              <T>
                Approve access in your browser. It then opens a page that may not load: copy that
                page's address and paste it here.
              </T>
            ) : signIn?.phase === "ready" ? (
              <T>Finish in your browser.</T>
            ) : signIn?.phase === "finishing" ? (
              <T>Finishing sign-in...</T>
            ) : null}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {signIn?.phase === "starting" ? (
            <p className="text-sm text-muted-foreground">
              <T>Starting the sign-in…</T>
            </p>
          ) : null}
          {url !== null && !startsOver ? (
            <form
              id={formId}
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void finish(url, callbackUrl.trim());
              }}
            >
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void ensureLocalApi().shell.openExternal(url)}
                >
                  <ExternalLinkIcon aria-hidden />
                  {pasting ? <T>Open sign-in page</T> : <T>Open again</T>}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => copyToClipboard(url)}>
                  {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                  <T>Copy link</T>
                </Button>
                {pasting ? null : (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={signIn?.phase !== "ready"}
                    onClick={paste}
                  >
                    <T>Paste the address instead</T>
                  </Button>
                )}
              </div>
              {pasting ? (
                <label className="grid gap-1.5 text-sm">
                  <T>Address of the page your browser opened</T>
                  <Input
                    // Browsers can hide `http://`, which the environment adds back.
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    value={callbackUrl}
                    maxLength={16_384}
                    disabled={signIn?.phase === "finishing"}
                    onChange={(event) => setCallbackUrl(event.target.value)}
                  />
                </label>
              ) : null}
            </form>
          ) : null}
          {signIn?.phase === "failed" ? (
            <p role="alert" className="mt-3 text-sm text-destructive-foreground">
              {signIn.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={close}>
            <T>Cancel</T>
          </Button>
          {startsOver ? (
            <Button onClick={() => void begin()}>
              <T>Try again</T>
            </Button>
          ) : !pasting ? null : (
            <Button
              type="submit"
              form={formId}
              disabled={
                url === null || signIn?.phase === "finishing" || callbackUrl.trim().length === 0
              }
            >
              <T>Finish sign-in</T>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );

  return { begin, dialog };
}
