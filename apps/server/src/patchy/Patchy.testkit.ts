// Patchy prototype: fixtures the Patchy tests share.
import type { PatchyConnection } from "./PatchyConnection.ts";

export const testConnection: PatchyConnection = {
  instanceUrl: "http://brightline.localhost:4100",
  homeUrl: "http://brightline.localhost:4100/",
  person: { email: "jordan@brightline.test", name: "Jordan Lee", company: "Brightline" },
  mcp: { url: "http://brightline.localhost:4100/mcp", token: "test-token" },
  cli: { binDir: "/opt/patchy/bin", stateDir: "/tmp/patchy-state" },
};
