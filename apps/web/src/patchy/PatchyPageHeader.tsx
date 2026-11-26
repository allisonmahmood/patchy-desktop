// Patchy prototype: the reduced header a Patchy page gets instead of the browser toolbar, beside a
// chat and full-window: the tool's name, reload, open in the system browser, close, and Publish
// while the page is a local dev preview of a patch being built.
import { ExternalLinkIcon, RotateCwIcon, XIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

import { PatchyGlyph } from "./PatchyMark";

export function PatchyPageHeader(props: {
  readonly title: string;
  readonly onReload: () => void;
  readonly onOpenInBrowser?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
  readonly onPublish?: (() => void) | undefined;
}) {
  return (
    <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border px-2">
      <PatchyGlyph className="ml-1 size-4 shrink-0" />
      <span className="ml-1.5 min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
        {props.title}
      </span>
      {props.onPublish ? (
        <Button size="xs" onClick={props.onPublish}>
          Publish
        </Button>
      ) : null}
      <HeaderIconButton label="Reload" onClick={props.onReload}>
        <RotateCwIcon />
      </HeaderIconButton>
      {props.onOpenInBrowser ? (
        <HeaderIconButton label="Open in your browser" onClick={props.onOpenInBrowser}>
          <ExternalLinkIcon />
        </HeaderIconButton>
      ) : null}
      {props.onClose ? (
        <HeaderIconButton label="Close" onClick={props.onClose}>
          <XIcon />
        </HeaderIconButton>
      ) : null}
    </div>
  );
}

function HeaderIconButton(props: {
  readonly label: string;
  readonly onClick: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button size="icon-xs" variant="ghost" aria-label={props.label} onClick={props.onClick} />
      }
      label={props.label}
    >
      {props.children}
    </SharedTooltipTrigger>
  );
}
