import type { PatchyStatus } from "@patchy-desktop/contracts/patchy";
import { describe, expect, it } from "vite-plus/test";

import { newPatchView } from "./newPatch.ts";

describe("New patch, checking building as it opens", () => {
  const of = (state: PatchyStatus["building"]["state"]): PatchyStatus["building"] => ({
    state,
    approval: null,
    account: null,
    stopped: null,
  });

  it("says it is checking until Patchy answers, then lets a newer push replace the answer", () => {
    expect(newPatchView(undefined, of("ready"))).toBe("checking");
    // Asked while the CLI was installing; the push that it's ready came after.
    const installing = { building: of("settingUp"), beside: "settingUp" } as const;
    expect(newPatchView(installing, of("settingUp"))).toEqual(of("settingUp"));
    expect(newPatchView(installing, of("ready"))).toBe("form");
    // Patchy refused the login before its push arrived: Reconnect, never the form.
    expect(newPatchView({ building: of("expired"), beside: "ready" }, of("ready"))).toEqual(
      of("expired"),
    );
  });

  it("never opens the form when the check itself failed", () => {
    expect(newPatchView({ building: null, beside: "ready" }, of("ready"))).toBe("failed");
  });
});
