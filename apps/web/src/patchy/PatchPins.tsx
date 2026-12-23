import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor } from "@dnd-kit/modifiers";
import { SortableContext, sortableKeyboardCoordinates, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { PatchyPatch } from "@patchy-desktop/contracts/patchy";
import { useGT } from "gt-react";
import { PinOffIcon } from "lucide-react";

import { SidebarMenuButton } from "~/components/ui/sidebar";
import { Button } from "~/components/ui/button";
import { openContextMenuFromKeyboard } from "~/contextMenuSource";
import { cn } from "~/lib/utils";

import { PatchMark } from "./PatchyMark";
import type { PatchPanelProps } from "./PatchyPatchPanel";

interface PinProps extends Pick<PatchPanelProps, "unopened" | "openUrl" | "onOpen" | "iconAction"> {
  readonly onUnpin: (patch: PatchyPatch) => void;
}
export function PatchPins({
  patches,
  onMove,
  ...props
}: PinProps & {
  readonly patches: readonly PatchyPatch[];
  readonly onMove: (from: string, to: string) => void;
}) {
  const gt = useGT();
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 5 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space", "Enter", "Tab"] },
    }),
  );
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToFirstScrollableAncestor]}
      onDragEnd={({ active, over }) => {
        if (over && active.id !== over.id) onMove(String(active.id), String(over.id));
      }}
    >
      <SortableContext items={patches.map((patch) => patch.id)}>
        <ol
          aria-label={gt`Pinned patches`}
          className="grid max-h-[20dvh] grid-cols-[repeat(auto-fill,minmax(34px,1fr))] gap-1 overflow-x-hidden overflow-y-auto px-2.5 pt-1.5 pb-1 [scrollbar-width:none]"
        >
          {patches.map((patch) => (
            <Tile key={patch.id} patch={patch} {...props} />
          ))}
        </ol>
      </SortableContext>
    </DndContext>
  );
}

function Tile({
  patch,
  openUrl,
  unopened,
  onOpen,
  onUnpin,
  iconAction,
}: PinProps & { readonly patch: PatchyPatch }) {
  const gt = useGT();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: patch.id });
  const unpin = () => onUnpin(patch);
  const label = gt`Unpin ${{ title: patch.title }}`;
  const menu = iconAction(patch, "sidebar", { pinned: true, toggle: unpin });
  return (
    <li
      ref={setNodeRef}
      className={cn(
        "group/pin relative rounded-lg bg-sidebar-foreground/5 ring-1 ring-inset ring-sidebar-foreground/5",
        openUrl === patch.address && "bg-sidebar-row-selected ring-ring",
        isDragging && "z-10 bg-sidebar-control-surface shadow-md",
      )}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      onKeyDown={openContextMenuFromKeyboard}
      onContextMenu={menu?.onContextMenu}
    >
      <SidebarMenuButton
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        isActive={openUrl === patch.address}
        size="icon"
        className="relative h-[34px] w-full cursor-grab active:cursor-grabbing"
        title={patch.title}
        aria-label={patch.title}
        aria-description={unopened.has(patch.id) ? gt`New` : undefined}
        aria-current={openUrl === patch.address ? "page" : undefined}
        onClick={() => onOpen(patch.address)}
      >
        <PatchMark patch={patch} size={20} />
        {unopened.has(patch.id) && (
          <span aria-hidden className="absolute end-1 bottom-1 size-1.5 rounded-full bg-primary" />
        )}
      </SidebarMenuButton>
      <span className="pointer-events-none absolute -end-1 -top-1 inline-flex rounded-full bg-sidebar-control-surface opacity-0 shadow-sm ring-1 ring-sidebar-foreground/30 group-hover/pin:pointer-events-auto group-hover/pin:opacity-100 group-focus-within/pin:pointer-events-auto group-focus-within/pin:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100">
        <Button
          size="icon-tiny"
          variant="ghost"
          aria-label={label}
          title={label}
          onClick={unpin}
          className="after:absolute after:-inset-0.5 pointer-coarse:after:min-h-5 pointer-coarse:after:min-w-5"
        >
          <PinOffIcon className="size-3 text-foreground" />
        </Button>
      </span>
    </li>
  );
}
