import { afterEach, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig } from "../cloud/publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("keeps Remote access off, even fully configured, unless VITE_PATCHY_ALLOW_REMOTE_ACCESS is 1", () => {
  vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("clerk.example.com$")}`);
  vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "patchy-desktop-relay");
  vi.stubEnv("VITE_PATCHY_DESKTOP_RELAY_URL", "https://relay.example.test");
  vi.stubGlobal("window", { location: new URL("https://example.com") });
  expect(hasCloudPublicConfig()).toBe(false);

  vi.stubEnv("VITE_PATCHY_ALLOW_REMOTE_ACCESS", "1");
  expect(hasCloudPublicConfig()).toBe(true);
});
