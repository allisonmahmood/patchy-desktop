// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Exercises the real loopback listener.
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import { describe, expect, it, vi } from "vite-plus/test";

import { attemptFor, cancelAttempt, catchAnswer } from "./signInCallback.ts";

const hold = (port: number, host: string) =>
  new Promise<NodeHttp.Server>((resolve, reject) => {
    const server = NodeHttp.createServer((_request, response) => response.end("agent"));
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
const release = (server: NodeHttp.Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
async function freePort() {
  const server = await hold(0, "127.0.0.1");
  const address = server.address();
  await release(server);
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}
/** Resolves only if nothing listens there any more. */
const isFree = async (port: number) => release(await hold(port, "127.0.0.1"));

const signIn = (port: number, host = "127.0.0.1") => {
  const redirect = `http://${host}:${port}/callback`;
  const page = new URL("https://linear.example/authorize?response_type=code&state=s1");
  page.searchParams.set("redirect_uri", redirect);
  return { page: page.toString(), answer: `${redirect}?code=c1&state=s1`, redirect };
};
const never = new AbortController().signal;

const makeRenderer = (id: number) =>
  Object.assign(new NodeEvents.EventEmitter(), {
    id,
    isDestroyed: () => false,
  }) as never as Parameters<typeof attemptFor>[0] & NodeEvents.EventEmitter;

describe("catching a connection's sign-in", () => {
  it("listens before the page opens, ignores what isn't its answer, and takes the one that is", async () => {
    const port = await freePort();
    const { page, answer, redirect } = signIn(port);
    const seen: Array<number> = [];
    const browse = async (opened: string) => {
      expect(opened).toBe(page);
      for (const other of [
        `${redirect}?code=c1&state=other`,
        `${redirect}?code=c1&state=s1&state=s1`,
        `http://127.0.0.1:${port}/favicon.ico`,
        `http://localhost:${port}/callback?code=c1&state=s1`,
      ]) {
        seen.push((await fetch(other)).status);
      }
      seen.push((await fetch(answer, { method: "POST" })).status);
      const response = await fetch(answer);
      seen.push(response.status);
      expect(await response.text()).not.toContain("c1");
    };
    let browsed: Promise<void> | undefined;
    const caught = await catchAnswer(page, (opened) => (browsed = browse(opened)), never);
    await browsed;
    expect(caught).toEqual({ kind: "answered", callbackUrl: answer });
    expect(seen).toEqual([400, 400, 400, 400, 400, 200]);
    await isFree(port);
  });

  it("opens nothing when an agent here holds either of localhost's addresses", async () => {
    for (const host of ["127.0.0.1", "::1"]) {
      const port = await freePort();
      const agent = await hold(port, host);
      const open = vi.fn(async () => true);
      expect(await catchAnswer(signIn(port, "localhost").page, open, never)).toEqual({
        kind: "taken",
      });
      expect(open).not.toHaveBeenCalled();
      await release(agent);
      await isFree(port);
    }
  });

  it("ends with its own cancel or the page that asked, never another attempt's", async () => {
    for (const how of ["cancel", "did-navigate", "destroyed"] as const) {
      const port = await freePort();
      const renderer = makeRenderer(7);
      const { page } = signIn(port);
      const opened = Promise.withResolvers<void>();
      const result = attemptFor(renderer, { attempt: "a", authorizationUrl: page }, async () =>
        opened.resolve(),
      );
      await opened.promise;
      cancelAttempt({ id: 7 }, "b");
      cancelAttempt({ id: 8 }, "a");
      await expect(isFree(port)).rejects.toThrow("EADDRINUSE");
      if (how === "cancel") cancelAttempt({ id: 7 }, "a");
      else renderer.emit(how);
      expect(await result).toEqual({ kind: "ended" });
      expect(renderer.eventNames()).toEqual([]);
      await isFree(port);
    }
  });

  it("refuses a page that answers anywhere but here", async () => {
    const page =
      "https://linear.example/authorize?state=s1&redirect_uri=https%3A%2F%2Fa.example%2Fcb";
    await expect(catchAnswer(page, async () => true, never)).rejects.toThrow();
  });
});
