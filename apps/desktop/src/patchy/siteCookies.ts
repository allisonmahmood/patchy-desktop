// Patchy prototype: deletes the cookies a site is sent, by name, domain and path, as Patchy's own
// logout expires them: host-only ones at any path and its parents' domain-scoped ones. Nothing else
// of the profile is touched (no media-device salt reset). Hook: BrowserSession.ts's clearCookies
// with an origin ("Sign out here").

/** A cookie as a session's cookie store lists it. */
export interface SiteCookie {
  readonly name: string;
  readonly domain?: string | undefined;
  readonly hostOnly?: boolean | undefined;
  readonly path?: string | undefined;
}

/** Whether `host` is sent a cookie: a host-only one for that host, a domain one for it or a parent. */
export function sentTo(host: string, cookie: SiteCookie): boolean {
  const domain = (cookie.domain ?? "").replace(/^\./, "").toLowerCase();
  if (domain === "") return false;
  if (domain === host) return true;
  return cookie.hostOnly !== true && host.endsWith(`.${domain}`);
}

/** Deletes every cookie the site at `origin` is sent; how many. */
export async function clearSiteCookies(
  cookies: {
    readonly get: (filter: Electron.CookiesGetFilter) => Promise<ReadonlyArray<SiteCookie>>;
    readonly remove: (url: string, name: string) => Promise<void>;
  },
  origin: string,
): Promise<number> {
  const site = new URL(origin);
  const host = site.hostname.toLowerCase();
  const sent = (await cookies.get({})).filter((cookie) => sentTo(host, cookie));
  // Removed through an address it is sent to: the site, at the cookie's own path.
  for (const cookie of sent) {
    await cookies.remove(new URL(cookie.path ?? "/", site.origin).href, cookie.name);
  }
  return sent.length;
}
