// Links that open the app, where Patchy's own screens take them. Hook: navigation/rootNavigation.ts.
import type { AppLink } from "../navigation/appLinks.ts";
import { environmentCatalog } from "../state/environments.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { isDeveloperMode } from "./developerMode.ts";
import { openSettings } from "./navigation.ts";
import { connectOpenAtom, pairingLinkAtom } from "./pairingLink.ts";

/** Whether Patchy opened the link. In Developer mode every link is the base's. */
export function openPatchyLink(link: AppLink): boolean {
  if (isDeveloperMode() || link.kind !== "settings") return false;
  if (link.screen.name === "AddEnvironment") {
    appAtomRegistry.set(pairingLinkAtom, link.screen.pairingUrl ?? null);
    // With no computer yet the connect screen already shows, and takes the link itself.
    const connected = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.size > 0;
    appAtomRegistry.set(connectOpenAtom, connected);
  } else {
    openSettings();
  }
  return true;
}
