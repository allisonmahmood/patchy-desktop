// Patchy prototype: the reduced header a Patchy page gets instead of the browser toolbar, beside a
// chat and full-window: the tool's name, reload, the switch to the other of those two views, open
// in the system browser, close, and Publish while the page is a local dev preview being built.
import { T, useGT } from "gt-react";
import type { PatchyPatch } from "@patchy-desktop/contracts/patchy";
import { ExternalLinkIcon, Maximize2Icon, PanelRightIcon, RotateCwIcon, XIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

import { PatchMark, PatchyGlyph } from "./PatchyMark";

export function PatchyPageHeader(props: {
  readonly title: string;
  readonly patch?: PatchyPatch | undefined;
  readonly onReload: () => void;
  readonly onFullView?: (() => void) | undefined;
  readonly onBesideChat?: (() => void) | undefined;
  readonly onOpenInBrowser?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
  readonly onPublish?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border px-2">
      {props.patch ? (
        <PatchMark patch={props.patch} size={20} />
      ) : (
        <PatchyGlyph className="ml-1 size-4 shrink-0" />
      )}
      <span className="ml-1.5 min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
        {props.title}
      </span>
      {props.onPublish ? (
        <Button size="xs" onClick={props.onPublish}>
          <T>Publish</T>
        </Button>
      ) : null}
      <HeaderIconButton label={gt`Reload`} onClick={props.onReload}>
        <RotateCwIcon />
      </HeaderIconButton>
      {props.onFullView ? (
        <HeaderIconButton label={gt`Full view`} onClick={props.onFullView}>
          <Maximize2Icon />
        </HeaderIconButton>
      ) : null}
      {props.onBesideChat ? (
        <HeaderIconButton label={gt`Beside the chat`} onClick={props.onBesideChat}>
          <PanelRightIcon />
        </HeaderIconButton>
      ) : null}
      {props.onOpenInBrowser ? (
        <HeaderIconButton label={gt`Open in your browser`} onClick={props.onOpenInBrowser}>
          <ExternalLinkIcon />
        </HeaderIconButton>
      ) : null}
      {props.onClose ? (
        <HeaderIconButton label={gt`Close`} onClick={props.onClose}>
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
