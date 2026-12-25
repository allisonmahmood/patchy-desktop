// Signs a computer's connection in from this device, with nothing to copy back. The page opens in the
// system's sign-in browser and answers at a loopback address, where the app listens meanwhile
// (Modules/PatchyViews). The answer goes to the computer, which alone holds what makes it usable.
// Hook: features/thread/McpSignInSheet.tsx.
import { signInRedirect } from "@patchy-desktop/client-runtime/patchy/signInRedirect";
import { oauthCallbackUrl } from "@patchy-desktop/shared/oauthCallback";
import { PatchySignIn } from "app-patchyviews";
import { Platform } from "nitro-ui-core";

export const canCatchSignIn = Platform.OS === "ios";

type SignInAnswer =
  | { readonly kind: "answered"; readonly callbackUrl: string }
  /** The person closed the page. */
  | { readonly kind: "closed" }
  /** Its answer can't be caught here, so the person brings it back. */
  | { readonly kind: "paste" };

/** Opens the page and waits for its answer. `cancel` closes it, or keeps it from opening. */
export function catchSignIn(page: string): {
  readonly answer: Promise<SignInAnswer>;
  readonly cancel: () => void;
} {
  const redirect = signInRedirect(page);
  if (redirect === null) {
    return { answer: Promise.resolve({ kind: "paste" }), cancel: () => undefined };
  }
  const native = new PatchySignIn();
  return { answer: answerOf(native, page, redirect), cancel: () => native.cancel() };
}

async function answerOf(
  native: PatchySignIn,
  page: string,
  { redirectUri, state }: NonNullable<ReturnType<typeof signInRedirect>>,
): Promise<SignInAnswer> {
  try {
    const address = await native.open(page, redirectUri, state);
    return address === undefined
      ? { kind: "closed" }
      : {
          kind: "answered",
          callbackUrl: oauthCallbackUrl(address, redirectUri, state).toString(),
        };
  } catch {
    // Never logged: the address holds the code.
    return { kind: "paste" };
  }
}
