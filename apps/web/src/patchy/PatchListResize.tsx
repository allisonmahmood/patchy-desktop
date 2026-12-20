import { useGT } from "gt-react";
import { ChevronUpIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { useViewportSize } from "~/hooks/useViewportSize";
import { cn } from "~/lib/utils";

const ROW = 40;

/** Resize the list below the pins. Wrapping another row of pins never hides the list or footer. */
export function PatchListResize(props: {
  readonly pins: ReactNode;
  readonly children: ReactNode;
  readonly footer: ReactNode;
  readonly rows: number;
  readonly height: number;
  readonly collapsed: boolean;
  readonly onResize: (height: number) => void;
}) {
  const gt = useGT();
  const { height: windowHeight } = useViewportSize();
  // SidebarMenu has a 4px gap between its 36px rows. A short list should follow the pointer immediately.
  const max = Math.min(
    Math.max(ROW, Math.floor(windowHeight * 0.4)),
    Math.max(1, props.rows) * ROW - 4,
  );
  const clamp = (value: number) =>
    value < ROW / 2 ? 0 : Math.min(max, Math.max(ROW, Math.round(value)));
  const drag = useRef<{ pointer: number; start: number; height: number } | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const height = preview ?? (props.collapsed ? 0 : clamp(props.height));
  const toggle = () => props.onResize(height ? 0 : props.height);
  const label = height ? gt`Collapse patch list` : gt`Expand patch list`;
  return (
    <>
      {props.children && (
        <div
          role="separator"
          aria-label={gt`Resize patch list`}
          aria-orientation="horizontal"
          aria-valuenow={height}
          aria-valuemin={0}
          aria-valuemax={max}
          tabIndex={0}
          className="relative flex h-3.5 shrink-0 cursor-row-resize touch-none select-none items-center justify-center outline-none before:absolute before:h-px before:w-full before:bg-sidebar-border after:z-1 after:h-[3px] after:w-8 after:rounded-full after:bg-sidebar-muted-foreground/60 hover:after:bg-sidebar-foreground focus-visible:after:bg-ring pointer-coarse:h-5"
          onDoubleClick={toggle}
          onPointerDown={(event) => {
            if (event.button !== 0 || drag.current) return;
            drag.current = { pointer: event.pointerId, start: event.clientY, height };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            const d = drag.current;
            if (d?.pointer === event.pointerId)
              setPreview(clamp(d.height + d.start - event.clientY));
          }}
          onPointerUp={(event) => {
            const d = drag.current;
            if (d?.pointer === event.pointerId && d.start !== event.clientY)
              props.onResize(clamp(d.height + d.start - event.clientY));
          }}
          onLostPointerCapture={() => {
            drag.current = null;
            setPreview(null);
          }}
          onKeyDown={(event) => {
            switch (event.key) {
              case "ArrowUp":
                props.onResize(clamp(height + ROW));
                break;
              case "ArrowDown":
                props.onResize(clamp(height - ROW));
                break;
              case "Home":
                props.onResize(0);
                break;
              case "End":
                props.onResize(max);
                break;
              case "Enter":
                toggle();
                break;
              default:
                return;
            }
            event.preventDefault();
          }}
        />
      )}
      {props.pins}
      {height > 0 && props.children && (
        <div className={cn("mb-1", props.pins && "mt-1 border-t border-sidebar-border pt-1")}>
          <div
            className="overflow-x-hidden overflow-y-auto px-(--sidebar-content-inset)"
            style={{ maxHeight: height }}
          >
            {props.children}
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-0.5 px-1.5 py-0.5 text-sidebar-muted-foreground">
        {props.footer}
        {props.children && (
          <Button
            variant="ghost-muted"
            size="icon-xs"
            title={label}
            aria-label={label}
            aria-expanded={height > 0}
            onClick={toggle}
          >
            <ChevronUpIcon className={cn(height > 0 && "rotate-180")} />
          </Button>
        )}
      </div>
    </>
  );
}
