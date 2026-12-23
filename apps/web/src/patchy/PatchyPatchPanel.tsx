import type { PatchyPatch } from "@patchy-desktop/contracts/patchy";
import { arrayMove } from "@dnd-kit/sortable";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { ChevronRightIcon, LayoutGridIcon, PinIcon, RotateCwIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { openContextMenuFromKeyboard } from "~/contextMenuSource";
import { readLocalStorageValue, useLocalStorage } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";

import type { usePatchIconAction } from "./PatchIconAction";
import { PatchMark } from "./PatchyMark";
import { PatchPins } from "./PatchPins";
import { PatchListResize } from "./PatchListResize";

const Preferences = Schema.Struct({
  pins: Schema.Array(Schema.String),
  height: Schema.Int.check(Schema.isGreaterThan(0)),
  collapsed: Schema.Boolean,
});
const defaults: typeof Preferences.Type = { pins: [], height: 156, collapsed: false };

export interface PatchPanelProps {
  readonly account: string;
  readonly patches: readonly PatchyPatch[];
  readonly unopened: ReadonlySet<string>;
  readonly homeUrl: string | null;
  readonly openUrl: string | undefined;
  readonly onOpen: (url: string) => void;
  readonly onRefresh: () => void;
  readonly iconAction: ReturnType<typeof usePatchIconAction>;
  readonly children?: ReactNode;
}

export function PatchyPatchPanel(props: PatchPanelProps) {
  const gt = useGT();
  const { patches, unopened, homeUrl, openUrl, onOpen, iconAction } = props;
  const storageKey = "patchy:sidebar:" + props.account;
  const [settings, save] = useLocalStorage(storageKey, defaults, Preferences);
  const [pagesOpen, setPagesOpen] = useState(false);
  // Only render current grants. Keep the saved order through partial lists and reconnects.
  const available = new Map(patches.map((patch) => [patch.id, patch]));
  const pins: PatchyPatch[] = [];
  for (const id of settings.pins) {
    const patch = available.get(id);
    if (patch) {
      pins.push(patch);
      available.delete(id);
    }
  }
  const remaining = [...available.values()];
  const pages = remaining.filter((patch) => patch.tier < 2);
  const tools = remaining.filter((patch) => patch.tier >= 2);
  const showPages = pages.length > 0 && (pagesOpen || !tools.length);
  const rows = showPages ? pages : tools;
  const canSwitch = pages.length > 0 && tools.length > 0;

  function pin(id: string, index?: number) {
    if (pages.length === 1 && pages[0]?.id === id) setPagesOpen(false);
    save((current) => {
      if (current.pins.includes(id)) return current;
      return { ...current, pins: current.pins.toSpliced(index ?? current.pins.length, 0, id) };
    });
  }
  function unpin(patch: PatchyPatch) {
    // A native menu can outlive a change from another window.
    const index = readLocalStorageValue(storageKey, defaults, Preferences).pins.indexOf(patch.id);
    if (index < 0) return;
    save((current) => ({ ...current, pins: current.pins.filter((id) => id !== patch.id) }));
    const toast = toastManager.add({
      title: gt`Unpinned ${{ title: patch.title }}`,
      data: { hideCopyButton: true },
      actionProps: {
        children: gt`Undo`,
        onClick: () => {
          toastManager.close(toast);
          pin(patch.id, index);
        },
      },
    });
  }
  function move(from: string, to: string) {
    save((current) => {
      const start = current.pins.indexOf(from);
      const end = current.pins.indexOf(to);
      return start < 0 || end < 0
        ? current
        : { ...current, pins: arrayMove([...current.pins], start, end) };
    });
  }

  return (
    <div className="shrink-0" data-patchy-tools="">
      <PatchListResize
        collapsed={settings.collapsed}
        rows={rows.length}
        height={settings.height}
        onResize={(height) =>
          save((current) => ({
            ...current,
            collapsed: height === 0,
            height: height || current.height,
          }))
        }
        pins={
          pins.length ? (
            <PatchPins
              patches={pins}
              unopened={unopened}
              openUrl={openUrl}
              onOpen={onOpen}
              iconAction={iconAction}
              onMove={move}
              onUnpin={unpin}
            />
          ) : null
        }
        footer={
          <>
            {homeUrl && (
              <Button
                size="compact"
                variant={openUrl === homeUrl ? "secondary" : "ghost-muted"}
                aria-current={openUrl === homeUrl ? "page" : undefined}
                onClick={() => onOpen(homeUrl)}
              >
                <LayoutGridIcon />
                <span>
                  <T>All patches</T>
                </span>
              </Button>
            )}
            {canSwitch && (
              <Button
                size="compact"
                variant="ghost-muted"
                aria-expanded={showPages && !settings.collapsed}
                onClick={() => {
                  setPagesOpen(!showPages || settings.collapsed);
                  if (settings.collapsed) save((current) => ({ ...current, collapsed: false }));
                }}
              >
                <ChevronRightIcon className={cn(showPages && !settings.collapsed && "rotate-90")} />
                <span>
                  <T>Pages</T>
                </span>
                {pages.some((patch) => unopened.has(patch.id)) &&
                  (!showPages || settings.collapsed) && <NewDot />}
              </Button>
            )}
            <Button
              size="icon-micro"
              variant="ghost-muted"
              title={gt`Refresh tools`}
              aria-label={gt`Refresh tools`}
              onClick={props.onRefresh}
            >
              <RotateCwIcon />
            </Button>
          </>
        }
      >
        {rows.length > 0 ? (
          <SidebarMenu
            key={showPages ? "pages" : "tools"}
            aria-label={showPages ? gt`Pages` : gt`Tools`}
          >
            {rows.map((patch) => {
              const toggle = () => pin(patch.id);
              const edit = iconAction(patch, "sidebar", { pinned: false, toggle });
              const label = gt`Pin ${{ title: patch.title }}`;
              return (
                <SidebarMenuItem
                  key={patch.id}
                  className="group/patch"
                  onKeyDown={openContextMenuFromKeyboard}
                  onContextMenu={edit?.onContextMenu}
                >
                  <SidebarMenuButton
                    className="h-9"
                    isActive={openUrl === patch.address}
                    title={patch.description || patch.title}
                    onClick={() => onOpen(patch.address)}
                  >
                    <PatchMark patch={patch} size={20} />
                    <span
                      className={cn(
                        "flex min-w-0 flex-1 items-center gap-2",
                        edit?.button ? "me-14 sm:me-12" : "me-7 sm:me-6",
                      )}
                    >
                      <span className="min-w-0 flex-1 truncate text-sidebar-foreground">
                        {patch.title}
                      </span>
                      {unopened.has(patch.id) && <NewDot />}
                    </span>
                  </SidebarMenuButton>
                  <span className="absolute end-1 top-1/2 inline-flex -translate-y-1/2 opacity-0 group-hover/patch:opacity-100 group-focus-within/patch:opacity-100 pointer-coarse:opacity-100">
                    {edit?.button}
                    <Button
                      className="pointer-coarse:after:min-w-0"
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={label}
                      title={label}
                      onClick={toggle}
                    >
                      <PinIcon className="rotate-45" />
                    </Button>
                  </span>
                </SidebarMenuItem>
              );
            })}
          </SidebarMenu>
        ) : null}
      </PatchListResize>
      {props.children}
    </div>
  );
}

function NewDot() {
  const gt = useGT();
  return <span aria-label={gt`New`} className="size-1.5 shrink-0 rounded-full bg-primary" />;
}
