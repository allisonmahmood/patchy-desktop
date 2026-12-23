import { settlePromise } from "@patchy-desktop/client-runtime/state/runtime";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type { PatchyPatch } from "@patchy-desktop/contracts/patchy";
import { useGT } from "gt-react";
import { ImageIcon } from "lucide-react";
import type { MouseEvent } from "react";

import { Button } from "~/components/ui/button";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { isElectron } from "~/env";
import { readLocalApi } from "~/localApi";

import { iconEditorUrl } from "./patchyIconEditor";
import { openInSystemBrowser } from "./patchySignIn";
import { readPatchyStatus, usePatchyStatus } from "./patchyState";

/** Cloud owns the picker and authorizes edits in the signed-in browser. */
export function usePatchIconAction(host: EnvironmentId | null, openPage: (url: string) => void) {
  const gt = useGT();
  const status = usePatchyStatus(host);
  return (
    patch: PatchyPatch,
    placement: "sidebar" | "today",
    pin?: { pinned: boolean; toggle: () => void },
  ) => {
    const url = iconEditorUrl(patch, status?.instanceUrl ?? null);
    if (!status || (!url && !pin)) return null;

    const stillConnected = () => {
      // The person can sign out while the native menu is open.
      const current = readPatchyStatus(host);
      return (
        current?.connected &&
        current.generation === status.generation &&
        current.instanceUrl === status.instanceUrl
      );
    };
    const changeIcon = () => {
      if (!url || !stillConnected()) return;
      if (isElectron) openPage(url);
      else openInSystemBrowser(url);
    };
    const onContextMenu = async (event: MouseEvent) => {
      const api = readLocalApi();
      if (!api) return;
      event.preventDefault();
      const result = await settlePromise(() =>
        api.contextMenu.show(
          [
            ...(pin ? [{ id: "pin", label: pin.pinned ? gt`Unpin` : gt`Pin` }] : []),
            ...(url ? [{ id: "icon", label: gt`Change icon…` }] : []),
          ],
          { x: event.clientX, y: event.clientY },
          contextMenuSourceOf(event),
        ),
      );
      if (result._tag !== "Success") return;
      if (result.value === "icon") changeIcon();
      if (result.value === "pin" && stillConnected()) pin?.toggle();
    };
    const label = gt`Change icon for ${{ title: patch.title }}`;
    const edit =
      url && !pin?.pinned ? (
        <Button
          className={placement === "sidebar" ? "pointer-coarse:after:min-w-0" : undefined}
          variant="ghost-muted"
          size="icon-xs"
          aria-label={label}
          title={label}
          onClick={changeIcon}
        >
          <ImageIcon />
        </Button>
      ) : null;
    return {
      onContextMenu,
      button:
        placement === "today" ? (
          <span className="absolute end-2 top-2 inline-flex opacity-0 group-hover/patch:opacity-100 group-focus-within/patch:opacity-100 pointer-coarse:opacity-100">
            {edit}
          </span>
        ) : (
          edit
        ),
    };
  };
}
