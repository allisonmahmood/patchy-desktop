// The company's patches at the foot of the sidebar, as plain functions: which are pinned, in what
// order, and what is left to list.
import type { PatchyPatch } from "@patchy-desktop/contracts/patchy";

/**
 * The pinned patches in the person's own order, then the rest: tools for agents, and pages. Only
 * patches they have now show. A saved pin that is missing keeps its place for when it is back.
 */
export function arrangePatches(
  patches: ReadonlyArray<PatchyPatch>,
  pinnedIds: ReadonlyArray<string>,
) {
  const available = new Map(patches.map((patch) => [patch.id, patch]));
  const pins: PatchyPatch[] = [];
  for (const id of pinnedIds) {
    const patch = available.get(id);
    if (patch === undefined) continue;
    pins.push(patch);
    available.delete(id);
  }
  const remaining = [...available.values()];
  return {
    pins,
    tools: remaining.filter((patch) => patch.tier >= 2),
    pages: remaining.filter((patch) => patch.tier < 2),
  };
}

/** The saved pins with `from` moved to where `to` is. */
export function movePin(
  pinnedIds: ReadonlyArray<string>,
  from: string,
  to: string,
): ReadonlyArray<string> {
  const start = pinnedIds.indexOf(from);
  const end = pinnedIds.indexOf(to);
  if (start < 0 || end < 0) return pinnedIds;
  const others = pinnedIds.filter((id) => id !== from);
  return [...others.slice(0, end), from, ...others.slice(end)];
}
