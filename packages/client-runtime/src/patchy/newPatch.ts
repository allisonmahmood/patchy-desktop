// New patch, as plain functions: whether the computer can build now, what a patch may be called, and
// which project is a patch's.
import type { PatchyBuilding } from "@patchy-desktop/contracts/patchy";

/** Patchy's answer to New patch's check (null when the check itself failed), and the pushed state then. */
export interface NewPatchCheck {
  readonly building: PatchyBuilding | null;
  readonly beside: PatchyBuilding["state"] | undefined;
}

/**
 * What New patch shows: `checking` until Patchy answers, the form only once building is ready, and
 * building's own line otherwise (`failed` when the check couldn't be made). A pushed state that
 * differs from the one beside the answer is newer, and replaces it.
 */
export function newPatchView(
  check: NewPatchCheck | undefined,
  pushed: PatchyBuilding | null,
): "checking" | "failed" | "form" | PatchyBuilding {
  if (check === undefined) return "checking";
  const building = pushed !== null && pushed.state !== check.beside ? pushed : check.building;
  if (building === null) return "failed";
  return building.state === "ready" ? "form" : building;
}

/** Patch names need three letters or digits; init falls back to "my-patch" otherwise. */
export const patchNameIsUsable = (name: string) => name.replace(/[^a-z0-9]/gi, "").length >= 3;

/** A patch's project: its folder sits directly in the projects folder. Its name is the patch's. */
export function isPatchProjectRoot(workspaceRoot: string, projectsFolder: string | null): boolean {
  if (projectsFolder === null) return false;
  const parent = workspaceRoot.replace(/[/\\]+$/, "").replace(/[/\\][^/\\]*$/, "");
  return parent === projectsFolder.replace(/[/\\]+$/, "");
}
