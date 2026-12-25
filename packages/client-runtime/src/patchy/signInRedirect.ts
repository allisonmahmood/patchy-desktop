/**
 * Where a sign-in page sends the browser back to, when that is a loopback address this device can
 * listen on; null for any other page, whose answer the person has to bring back.
 */
export function signInRedirect(
  page: string,
): { readonly redirectUri: string; readonly state: string } | null {
  if (!URL.canParse(page)) return null;
  const { protocol, searchParams } = new URL(page);
  const redirects = searchParams.getAll("redirect_uri");
  const states = searchParams.getAll("state");
  const [redirectUri] = redirects;
  const [state] = states;
  if (protocol !== "https:" && protocol !== "http:") return null;
  if (!redirectUri || !state || redirects.length > 1 || states.length > 1) return null;
  if (!URL.canParse(redirectUri)) return null;
  const { href, hostname, port, pathname, search } = new URL(redirectUri);
  if (hostname !== "127.0.0.1" && hostname !== "localhost") return null;
  // Rebuilt from its parts, so a fragment or a password in it doesn't match.
  const plain = port !== "0" && href === `http://${hostname}:${port}${pathname}${search}`;
  return plain ? { redirectUri: href, state } : null;
}
