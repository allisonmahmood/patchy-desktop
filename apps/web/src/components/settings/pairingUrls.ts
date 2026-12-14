import { DEFAULT_HOSTED_APP_URL } from "@patchy-desktop/shared/connectAuth";
import { buildHostedPairingUrl, configuredHostedAppUrl } from "../../hostedPairing";
import { setPairingTokenOnUrl } from "@patchy-desktop/shared/remote";

export function resolveDesktopPairingUrl(endpointUrl: string, credential: string): string {
  const url = new URL(endpointUrl);
  url.pathname = "/pair";
  return setPairingTokenOnUrl(url, credential).toString();
}

export function resolveHostedPairingUrl(endpointUrl: string, credential: string): string | null {
  const url = new URL(endpointUrl);
  // Patchy serves its own pairing page unless a hosted client was explicitly configured.
  if (url.protocol !== "https:" || configuredHostedAppUrl() === DEFAULT_HOSTED_APP_URL) {
    return null;
  }

  return buildHostedPairingUrl({
    host: endpointUrl,
    token: credential,
  });
}
