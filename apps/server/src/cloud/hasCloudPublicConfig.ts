import { normalizeSecureRelayUrl } from "@patchy-desktop/shared/relayUrl";

declare const __PATCHY_DESKTOP_BUILD_RELAY_URL__: string | undefined;
declare const __PATCHY_DESKTOP_BUILD_CLERK_PUBLISHABLE_KEY__: string | undefined;
declare const __PATCHY_DESKTOP_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__: string | undefined;

export function readBuildTimeValue(value: string | undefined): string {
  return typeof value === "undefined" ? "" : value.trim();
}

export const buildTimeRelayUrl =
  typeof __PATCHY_DESKTOP_BUILD_RELAY_URL__ === "undefined"
    ? ""
    : (normalizeSecureRelayUrl(__PATCHY_DESKTOP_BUILD_RELAY_URL__) ?? "");

export const buildTimeClerkPublishableKey = readBuildTimeValue(
  typeof __PATCHY_DESKTOP_BUILD_CLERK_PUBLISHABLE_KEY__ === "undefined"
    ? undefined
    : __PATCHY_DESKTOP_BUILD_CLERK_PUBLISHABLE_KEY__,
);

export const buildTimeClerkCliOAuthClientId = readBuildTimeValue(
  typeof __PATCHY_DESKTOP_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__ === "undefined"
    ? undefined
    : __PATCHY_DESKTOP_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__,
);

export const hasCloudPublicConfig = Boolean(
  (normalizeSecureRelayUrl(process.env.PATCHY_DESKTOP_RELAY_URL ?? "") ?? buildTimeRelayUrl) &&
  (process.env.PATCHY_DESKTOP_CLERK_PUBLISHABLE_KEY?.trim() || buildTimeClerkPublishableKey) &&
  (process.env.PATCHY_DESKTOP_CLERK_CLI_OAUTH_CLIENT_ID?.trim() || buildTimeClerkCliOAuthClientId),
);
