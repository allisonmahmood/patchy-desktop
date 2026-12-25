import { describe, expect, it } from "vite-plus/test";

import { signInRedirect } from "./signInRedirect.ts";

const page = (redirect: string | null, state: string | null = "s1") => {
  const url = new URL("https://linear.example/authorize?response_type=code");
  if (redirect !== null) url.searchParams.set("redirect_uri", redirect);
  if (state !== null) url.searchParams.set("state", state);
  return url.toString();
};

describe("signInRedirect", () => {
  it("catches the gateway's, Claude's and Codex's loopback addresses", () => {
    for (const redirectUri of [
      "http://127.0.0.1:43117/callback",
      "http://localhost:51000/callback",
      "http://127.0.0.1:1455/callback/abc",
    ]) {
      expect(signInRedirect(page(redirectUri))).toEqual({ redirectUri, state: "s1" });
    }
  });

  it("names the path a browser asks for when the page names none", () => {
    const redirectUri = "http://127.0.0.1:43117/";
    expect(signInRedirect(page("http://127.0.0.1:43117"))).toEqual({ redirectUri, state: "s1" });
  });

  it("leaves every other page to the person", () => {
    for (const other of [
      page("https://example.com/callback"),
      page("http://192.168.1.4:43117/callback"),
      page("http://127.0.0.1/callback"),
      page("http://127.0.0.1:43117/callback", null),
      page("http://127.0.0.1:0/callback"),
      page("http://user:secret@127.0.0.1:43117/callback"),
      page("http://127.0.0.1:43117/callback#part"),
      `${page("http://127.0.0.1:43117/callback")}&state=s2`,
      page(null),
      "not an address",
    ]) {
      expect(signInRedirect(other)).toBeNull();
    }
  });
});
