// Patchy prototype: outside developer mode, an assistant's conversation is headed by the assistant:
// its sticker and name, which open its profile, the base's guest sharing indicator with its Stop
// sharing while a share is on, and a menu with Start fresh (PatchyFreshStart.tsx). Rendered by
// ChatHeader.tsx in place of its breadcrumb row.
import { useGT } from "gt-react";
import { scopeThreadRef } from "@patchy-desktop/client-runtime/environment";
import type { Assistant } from "@patchy-desktop/contracts";

import { GuestShareIndicator } from "~/components/chat/GuestShareControls";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { usePrimaryEnvironmentId } from "~/state/environments";

import { useOpenProfile } from "./openAssistant";
import { AssistantConversationMenu } from "./PatchyFreshStart";
import { useConversationAssistant } from "./patchyAssistants";
import { AssistantMark } from "./PatchyMark";

export { useConversationAssistant };

export function PatchyAssistantHeader(props: {
  readonly assistant: Assistant;
  readonly rightPanelOpen: boolean;
}) {
  const gt = useGT();
  const openProfile = useOpenProfile();
  // An assistant's conversation is always on this app's own server.
  const environmentId = usePrimaryEnvironmentId();
  const { threadId } = props.assistant;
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
        label={gt`Profile`}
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
      <span className="flex-1" />
      {environmentId !== null && threadId !== null ? (
        <GuestShareIndicator threadRef={scopeThreadRef(environmentId, threadId)} />
      ) : null}
      <AssistantConversationMenu assistant={props.assistant} />
    </div>
  );
}
