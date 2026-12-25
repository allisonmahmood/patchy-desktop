/**
 * Where a sign-in page sends the browser back to, when that is a loopback address this device can
 * listen on; null for any other page, whose answer the person has to bring back.
 */
export function signInRedirect(
  page: string,
): { readonly redirectUri: string; readonly state: string } | null {
  if (!URL.canParse(page)) return null;
  const { searchParams } = new URL(page);
  const redirectUri = searchParams.get("redirect_uri");
  const state = searchParams.get("state");
  if (!redirectUri || !state || !URL.canParse(redirectUri)) return null;
  const { protocol, hostname, port } = new URL(redirectUri);
  const loopback = hostname === "127.0.0.1" || hostname === "localhost";
  return protocol === "http:" && loopback && port !== "" ? { redirectUri, state } : null;
}
