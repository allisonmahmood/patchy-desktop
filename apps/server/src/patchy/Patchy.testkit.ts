// Patchy prototype: fixtures the Patchy tests share.
import type { PatchyConnection } from "./PatchyConnection.ts";

export const testConnection: PatchyConnection = {
  source: "file",
  instanceUrl: "http://brightline.localhost:4100",
  homeUrl: "http://brightline.localhost:4100/",
  person: { email: "jordan@brightline.test", name: "Jordan Lee", company: "Brightline" },
  mcp: { url: "http://brightline.localhost:4100/mcp" },
  cli: { binDir: "/opt/patchy/bin", stateDir: "/tmp/patchy-state" },
};

/** The same connection as a sign-in makes it: no `patchy` command from the app. */
export const signedInConnection: PatchyConnection = {
  source: "signIn",
  instanceUrl: testConnection.instanceUrl,
  homeUrl: testConnection.homeUrl,
  person: { email: null, name: "Jordan Lee", company: "Brightline" },
  mcp: testConnection.mcp,
};
