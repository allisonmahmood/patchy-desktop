import { describe, expect, it } from "vite-plus/test";

import { clearSiteCookies, type SiteCookie } from "./siteCookies.ts";

describe("finishing a window sign-out here", () => {
  it("deletes every cookie Patchy's site is sent, domain-scoped ones too, and no other site's", async () => {
    const jar: ReadonlyArray<SiteCookie> = [
      { name: "__session", domain: "cloud.patchyhq.com", hostOnly: true, path: "/" },
      {
        name: "__clerk_redirect_count",
        domain: "cloud.patchyhq.com",
        hostOnly: true,
        path: "/login",
      },
      // Patchy's own logout expires these on its parent domain.
      { name: "__client_uat", domain: ".patchyhq.com", hostOnly: false, path: "/" },
      // Another site's, and a sibling host's that Patchy's site is never sent.
      { name: "__client_uat", domain: ".example.com", hostOnly: false, path: "/" },
      { name: "theme", domain: "www.patchyhq.com", hostOnly: true, path: "/" },
    ];
    const removed: Array<string> = [];
    const cleared = await clearSiteCookies(
      {
        get: () => Promise.resolve(jar),
        remove: (url, name) => Promise.resolve(void removed.push(`${name} ${url}`)),
      },
      "https://cloud.patchyhq.com",
    );
    expect(cleared).toBe(3);
    expect(removed).toEqual([
      "__session https://cloud.patchyhq.com/",
      "__clerk_redirect_count https://cloud.patchyhq.com/login",
      "__client_uat https://cloud.patchyhq.com/",
    ]);
  });
});
