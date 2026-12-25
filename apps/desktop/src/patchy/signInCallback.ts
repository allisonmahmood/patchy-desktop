// Patchy: signs a connection in with nothing to copy back. The page a computer's gateway or its agent
// hands out answers at a loopback address, which is the device its browser runs on, so the app listens
// there while the page is open in the person's browser. The answer goes back through the window to that
// computer, which alone holds what makes it usable. Never log an address: it holds the code.
// The window asks through signInIpc.ts. Its side is web's patchy/signIn.ts.
// oxlint-disable effecttsgo/node-builtin-import -- a listener for one answer, closed with its AbortSignal
import * as NodeHttp from "node:http";

import { signInRedirect } from "@patchy-desktop/client-runtime/patchy/signInRedirect";
import type { DesktopSignInAnswer, DesktopSignInRequest } from "@patchy-desktop/contracts/patchy";
import { oauthCallbackUrl } from "@patchy-desktop/shared/oauthCallback";

/** How long a gateway keeps an attempt (`PENDING_TTL_MS` in the server's McpClientOAuth.ts). */
const ATTEMPT_MS = 10 * 60_000;

const DONE_PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Patchy</title><style>body{font-family:system-ui;display:grid;place-items:center;min-height:90vh;margin:0}</style></head><body><h1>Return to Patchy</h1></body></html>';

/** Whether it now listens there. False once anything else on this computer does. */
const listen = (server: NodeHttp.Server, port: number, host: string) =>
  new Promise<boolean>((resolve) => {
    server.once("error", (error: NodeJS.ErrnoException) =>
      // A computer without IPv6 has no `::1` for anything to hold.
      resolve(error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT"),
    );
    server.listen(port, host, () => resolve(true));
  });

/** Listens at the page's address, opens the page, and waits for the one answer that is its own. */
export async function catchAnswer(
  page: string,
  open: (page: string) => Promise<unknown>,
  signal: AbortSignal,
): Promise<DesktopSignInAnswer> {
  const redirect = signInRedirect(page);
  if (redirect === null) throw new Error("This page doesn't answer on this computer.");
  const { redirectUri, state } = redirect;
  const address = new URL(redirectUri);
  const answer = Promise.withResolvers<DesktopSignInAnswer>();
  const receive: NodeHttp.RequestListener = (request, response) => {
    response.setHeader("cache-control", "no-store");
    response.setHeader("connection", "close");
    response.setHeader("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'");
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("x-content-type-options", "nosniff");
    try {
      if (request.method !== "GET" || request.headers.host !== address.host) throw new Error();
      const asked = new URL(request.url ?? "/", redirectUri).toString();
      const callbackUrl = oauthCallbackUrl(asked, redirectUri, state).toString();
      // Once the page has its reply, or has gone without it.
      response.once("close", () => answer.resolve({ kind: "answered", callbackUrl }));
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(DONE_PAGE);
    } catch {
      response.writeHead(400).end();
    }
  };
  // A browser may take `localhost` to either, and an agent here may hold only one of them.
  const hosts = address.hostname === "localhost" ? ["127.0.0.1", "::1"] : ["127.0.0.1"];
  const servers = hosts.map(() => NodeHttp.createServer(receive));
  const stop = AbortSignal.any([signal, AbortSignal.timeout(ATTEMPT_MS)]);
  stop.addEventListener("abort", () => answer.resolve({ kind: "ended" }), { once: true });
  try {
    const listening = await Promise.all(
      servers.map((server, index) => listen(server, Number(address.port), hosts[index]!)),
    );
    if (stop.aborted) return { kind: "ended" };
    if (listening.includes(false)) return { kind: "taken" };
    // If it can't open one, the person still has Open again and Copy link.
    void open(page).catch(() => undefined);
    return await answer.promise;
  } finally {
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
  }
}

type Renderer = Pick<Electron.WebContents, "id" | "isDestroyed" | "on" | "removeListener">;

const attempts = new Map<string, AbortController>();
const keyOf = (sender: { readonly id: number }, attempt: string) => `${sender.id}:${attempt}`;

/** One attempt of a window's, ended with the page that asked: nobody is left to take its answer. */
export async function attemptFor(
  renderer: Renderer,
  { attempt, authorizationUrl }: DesktopSignInRequest,
  open: (page: string) => Promise<unknown>,
): Promise<DesktopSignInAnswer> {
  const key = keyOf(renderer, attempt);
  if (renderer.isDestroyed() || attempts.has(key)) return { kind: "ended" };
  const controller = new AbortController();
  const end = () => controller.abort();
  attempts.set(key, controller);
  renderer.on("did-navigate", end);
  renderer.on("render-process-gone", end);
  renderer.on("destroyed", end);
  try {
    return await catchAnswer(authorizationUrl, open, controller.signal);
  } finally {
    attempts.delete(key);
    renderer.removeListener("did-navigate", end);
    renderer.removeListener("render-process-gone", end);
    renderer.removeListener("destroyed", end);
  }
}

export const cancelAttempt = (sender: { readonly id: number }, attempt: string) =>
  attempts.get(keyOf(sender, attempt))?.abort();
