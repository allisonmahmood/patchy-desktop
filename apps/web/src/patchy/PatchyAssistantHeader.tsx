// Patchy prototype: outside developer mode, an assistant's conversation is headed by the assistant:
// its sticker and name, which open its profile. Rendered by ChatHeader.tsx in place of the base's
// breadcrumb, with the same room kept on the right for the panel controls.
import type { Assistant } from "@patchy-desktop/contracts";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";

import { useOpenProfile } from "./openAssistant";
import { useConversationAssistant } from "./patchyAssistants";
import { AssistantMark } from "./PatchyMark";

export { useConversationAssistant };

export function PatchyAssistantHeader(props: {
  readonly assistant: Assistant;
  readonly rightPanelOpen: boolean;
}) {
  const openProfile = useOpenProfile();
  return (
    <div
      className={cn(
        "flex min-w-0 flex-1 items-center gap-2",
        props.rightPanelOpen ? "pr-10" : "pr-24",
      )}
    >
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            onClick={() => openProfile(props.assistant.id)}
            className="inline-flex h-8 min-w-0 cursor-pointer items-center gap-2 rounded-lg ps-1 pe-2.5 hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
        label="Profile"
      >
        <AssistantMark
          name={props.assistant.name}
          id={props.assistant.id}
          isDefault={props.assistant.isDefault}
          size={22}
        />
        <span className="truncate text-base font-semibold text-foreground">
          {props.assistant.name}
        </span>
      </SharedTooltipTrigger>
    </div>
  );
}
