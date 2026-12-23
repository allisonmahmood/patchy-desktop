import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type { DesktopPreviewBridge } from "@patchy-desktop/contracts/ipc";
import type { PatchySignInStarted, PatchyStatus } from "@patchy-desktop/contracts/patchy";

export const localDevelopmentHostError = new Error("Sign in on the development host.");

type Ports = Pick<
  DesktopPreviewBridge,
  "forwardPort" | "listPortForwards" | "stopPortForward" | "sharesLoopback"
>;

export function remotePageAllowed(address: string, instance: string | null): boolean {
  const page = URL.parse(address);
  return (
    page !== null &&
    page.origin === instance &&
    !page.username &&
    !page.password &&
    (page.protocol === "https:" ||
      (page.protocol === "http:" &&
        (page.hostname === "127.0.0.1" ||
          page.hostname === "[::1]" ||
          page.hostname === "localhost" ||
          page.hostname.endsWith(".localhost"))))
  );
}

/**
 * The host owns the listener, verifier and exchange. Carry just the browser's callback through
 * Desktop's ordinary tunnel. An OAuth redirect must come back on the exact port in the grant.
 */
export async function connectRemoteCallback(
  ports: Ports,
  environmentId: EnvironmentId,
  instance: string | null,
  { callbackUrl, authorizeUrl }: PatchySignInStarted,
): Promise<() => Promise<void>> {
  const port = Number(URL.parse(callbackUrl)?.port);
  const redirect = URL.parse(authorizeUrl)?.searchParams.getAll("redirect_uri");
  if (
    !remotePageAllowed(authorizeUrl, instance) ||
    !Number.isInteger(port) ||
    port < 1024 ||
    callbackUrl !== `http://127.0.0.1:${port}/callback` ||
    redirect?.length !== 1 ||
    redirect[0] !== callbackUrl
  ) {
    throw new Error("Invalid sign-in callback.");
  }
  if (await ports.sharesLoopback(environmentId)) return async () => {};
  // A dev instance on the host's localhost wouldn't be the same site on this computer.
  if (!authorizeUrl.startsWith("https:")) throw localDevelopmentHostError;
  const existing = (await ports.listPortForwards()).find(
    (entry) => entry.environmentId === environmentId && entry.remotePort === port,
  );
  const forward = existing ?? (await ports.forwardPort(environmentId, port));
  const close = async () => {
    if (!existing) await ports.stopPortForward(environmentId, port);
  };
  if (forward.localPort !== port) {
    await close();
    throw new Error("Sign-in port unavailable.");
  }
  return close;
}

/** Ignore a pre-start snapshot. A replacement attempt must close this callback even when both wait. */
export function watchRemoteAttempt(attempt: number, generation: number) {
  let waiting = false;
  return (status: PatchyStatus) => {
    if (status.signInAttempt !== undefined) {
      // An earlier id after this attempt was seen means the server restarted.
      if (status.signInAttempt !== attempt) return waiting || status.signInAttempt > attempt;
      waiting = true;
      return !status.signingIn;
    }
    // Older hosts only reported whether an attempt was in progress.
    if (status.signingIn) {
      waiting = true;
      return false;
    }
    return waiting || status.generation !== generation;
  };
}
