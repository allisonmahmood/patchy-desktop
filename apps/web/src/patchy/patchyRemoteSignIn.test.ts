import { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type { PatchySignInStarted } from "@patchy-desktop/contracts/patchy";
import { describe, expect, it, vi } from "vite-plus/test";

import { connectRemoteCallback } from "./patchyRemoteSignIn";

const environmentId = EnvironmentId.make("studio");
const instance = "https://studio.example";
const callbackUrl = "http://127.0.0.1:51860/callback";
const signIn = {
  authorizeUrl: `${instance}/oauth/authorize?redirect_uri=${encodeURIComponent(callbackUrl)}`,
  callbackUrl,
  route: "browser",
  attempt: 9,
} satisfies PatchySignInStarted;

function desktop(input: { local?: boolean; taken?: boolean; preexisting?: boolean } = {}) {
  const forward = { environmentId, remotePort: 51860, localPort: input.taken ? 51999 : 51860 };
  return {
    sharesLoopback: vi.fn(async () => input.local === true),
    listPortForwards: vi.fn(async () => (input.preexisting ? [forward] : [])),
    forwardPort: vi.fn(async () => forward),
    stopPortForward: vi.fn(async () => {}),
  };
}

describe("browser callback on a paired machine", () => {
  it("uses the listening host and its exact callback port, then releases it", async () => {
    const ports = desktop();
    const close = await connectRemoteCallback(ports, environmentId, instance, signIn);
    expect(ports.forwardPort).toHaveBeenCalledWith(environmentId, 51860);
    expect(ports.stopPortForward).not.toHaveBeenCalled();
    await close();
    expect(ports.stopPortForward).toHaveBeenCalledWith(environmentId, 51860);
  });

  it("refuses a substitute port and releases it before consent opens", async () => {
    const ports = desktop({ taken: true });
    await expect(connectRemoteCallback(ports, environmentId, instance, signIn)).rejects.toThrow(
      "unavailable",
    );
    expect(ports.stopPortForward).toHaveBeenCalledWith(environmentId, 51860);
  });

  it("leaves an existing user forward and a host on this computer alone", async () => {
    for (const ports of [desktop({ local: true }), desktop({ preexisting: true })]) {
      const close = await connectRemoteCallback(ports, environmentId, instance, signIn);
      await close();
      expect(ports.forwardPort).not.toHaveBeenCalled();
      expect(ports.stopPortForward).not.toHaveBeenCalled();
    }
  });

  it("requires a remote development instance to be opened on its own host", async () => {
    const ports = desktop();
    const local = "http://cloud.localhost:4000";
    await expect(
      connectRemoteCallback(ports, environmentId, local, {
        ...signIn,
        authorizeUrl: signIn.authorizeUrl.replace(instance, local),
      }),
    ).rejects.toThrow("Sign in on the development host");
    expect(ports.forwardPort).not.toHaveBeenCalled();
  });

  it("never forwards to a mismatched redirect or a non-loopback listener", async () => {
    const ports = desktop();
    for (const started of [
      { ...signIn, callbackUrl: "http://127.0.0.1:56000/callback" },
      { ...signIn, authorizeUrl: signIn.authorizeUrl + "&redirect_uri=other" },
      { ...signIn, authorizeUrl: signIn.authorizeUrl.replace("studio.example", "other.example") },
      {
        ...signIn,
        callbackUrl: "http://studio.example:51860/callback",
        authorizeUrl:
          instance + "/oauth/authorize?redirect_uri=http://studio.example:51860/callback",
      },
    ]) {
      await expect(connectRemoteCallback(ports, environmentId, instance, started)).rejects.toThrow(
        "Invalid",
      );
    }
    expect(ports.forwardPort).not.toHaveBeenCalled();
  });
});
