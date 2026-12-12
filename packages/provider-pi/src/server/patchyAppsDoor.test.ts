// Patchy prototype: Pi defers optional tools behind its own search, and it gets no standing
// instructions about Patchy, so the apps door's tools must be among the ones it lists directly.
import { PATCHY_APPS_TOOLS } from "@patchy-desktop/contracts";
import { expect, it } from "vite-plus/test";

import { PI_PATCHY_DESKTOP_MCP_EXTENSION_SOURCE } from "./mcpExtensionSource.ts";

it("lists the apps door's tools directly", () => {
  const direct = PI_PATCHY_DESKTOP_MCP_EXTENSION_SOURCE.split("\n").find((line) =>
    line.includes("const directTools = new Set("),
  );
  for (const name of Object.values(PATCHY_APPS_TOOLS)) expect(direct).toContain(`"${name}"`);
});
