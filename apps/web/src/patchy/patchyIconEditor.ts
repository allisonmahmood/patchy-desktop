import { isPatchyAddress, type PatchyPatch } from "@patchy-desktop/contracts/patchy";

/** Build the editor link on the configured instance, never from a supplied URL. */
export function iconEditorUrl(
  patch: Pick<PatchyPatch, "name" | "address" | "canEditIcon">,
  instanceUrl: string | null,
): string | null {
  if (
    !patch.canEditIcon ||
    !instanceUrl ||
    !isPatchyAddress(patch.address, instanceUrl) ||
    !/^[a-z0-9][a-z0-9-]*$/.test(patch.name)
  )
    return null;
  return new URL(`/patches/${encodeURIComponent(patch.name)}/icon`, instanceUrl).href;
}

export function patchSettings(path: string) {
  const match = path.match(/^\/patches\/([a-z0-9-]+)\/(icon|settings)\/?$/);
  return match ? { name: match[1]!, editingIcon: match[2] === "icon" } : null;
}

/** Only a picker opened directly by Desktop should return to the previous screen. */
export function finishedIconEdit(opened: string, destination: URL): boolean {
  const settings = patchSettings(destination.pathname);
  return (
    settings !== null &&
    !settings.editingIcon &&
    `${destination.origin}/patches/${settings.name}/icon` === opened
  );
}
