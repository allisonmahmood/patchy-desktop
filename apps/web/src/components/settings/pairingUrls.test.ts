import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { resolveRemotePairingTarget } from "@patchy-desktop/shared/remote";
import { resolveDesktopPairingUrl, resolveHostedPairingUrl } from "./pairingUrls";

describe("settings pairing URL helpers", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("uses direct backend pairing URLs for HTTP endpoints", () => {
    expect(resolveHostedPairingUrl("http://192.168.1.44:4773", "PAIRCODE")).toBeNull();
    expect(resolveDesktopPairingUrl("http://192.168.1.44:4773", "PAIRCODE")).toBe(
      "http://192.168.1.44:4773/pair#token=PAIRCODE",
    );
  });

  it("pairs directly with a tailnet HTTPS endpoint in standalone builds", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "");
    const endpoint = "https://host.tailnet.example.ts.net:8443";
    const pairingUrl =
      resolveHostedPairingUrl(endpoint, "PAIR+CODE") ??
      resolveDesktopPairingUrl(endpoint, "PAIR+CODE");
    expect(pairingUrl).toBe(endpoint + "/pair#token=PAIR%2BCODE");
    expect(resolveRemotePairingTarget({ pairingUrl })).toEqual({
      credential: "PAIR+CODE",
      httpBaseUrl: endpoint + "/",
      wsBaseUrl: "wss://host.tailnet.example.ts.net:8443/",
    });
  });

  it("uses hosted pairing URLs for HTTPS endpoints", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.hosted.invalid");

    expect(resolveHostedPairingUrl("https://host.tailnet.example.ts.net:4773", "PAIRCODE")).toBe(
      "https://preview.hosted.invalid/pair?host=https%3A%2F%2Fhost.tailnet.example.ts.net%3A4773#token=PAIRCODE",
    );
  });
});
