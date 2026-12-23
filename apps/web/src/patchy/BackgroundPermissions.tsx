import { assistantBackgroundMode } from "@patchy-desktop/contracts/patchy";
import type { RuntimeMode } from "@patchy-desktop/contracts/providerPolicy";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";

import { ComposerControl, ComposerControlIcon } from "~/components/chat/ComposerControl";
import type { RuntimeModeOption } from "~/components/chat/ComposerFooterControls";
import { resolveRuntimeModeOption, runtimeModeConfig } from "~/components/chat/runtimeModeConfig";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "~/components/settings/settingsLayout";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "~/components/ui/menu";

export function BackgroundPermissions(props: {
  readonly choice: RuntimeMode | null;
  readonly chat: RuntimeMode;
  readonly differentProvider: boolean;
  readonly plan: boolean;
  readonly options: readonly RuntimeModeOption[];
  readonly disabled: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly onChange: (choice: RuntimeMode | null) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const effective = (choice: RuntimeMode | null) => {
    const mode = assistantBackgroundMode({ ...props, choice });
    return props.options.some((option) => option.mode === mode && !option.disabledReason)
      ? mode
      : "approval-required";
  };
  // Keep the saved choice visible when the new provider doesn't offer it.
  const options =
    props.choice && !props.options.some((option) => option.mode === props.choice)
      ? [
          ...props.options,
          {
            ...resolveRuntimeModeOption(props.choice, messages),
            disabledReason: gt`Unavailable on this provider`,
          },
        ]
      : props.options;
  const mode = effective(props.choice);
  const current = runtimeModeConfig[mode];
  const label =
    props.choice === null && mode === props.chat ? gt`Follow chat` : messages(current.label);
  return (
    <Menu onOpenChange={props.onOpenChange}>
      <MenuTrigger
        disabled={props.disabled}
        aria-label={gt`Background permissions: ${{ label }}`}
        render={<ComposerControl className={SETTINGS_PICKER_TRIGGER_CLASSNAME} />}
      >
        <ComposerControlIcon icon={current.icon} />
        <span data-composer-control-label>{label}</span>
        <ChevronDownIcon aria-hidden="true" data-composer-control-chevron className="size-3" />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuRadioGroup
          aria-label={gt`Background permissions`}
          value={props.choice ?? "follow"}
          onValueChange={(value: RuntimeMode | "follow") =>
            props.onChange(value === "follow" ? null : value)
          }
        >
          <MenuRadioItem value="follow" closeOnClick>
            <span className="flex items-center gap-3">
              {gt`Follow chat`}
              <span className="ms-auto text-xs text-muted-foreground">
                {messages(runtimeModeConfig[effective(null)].label)}
              </span>
              <MenuRadioItemIndicator />
            </span>
          </MenuRadioItem>
          {options.map(({ mode, label, icon: Icon, disabledReason }) => {
            const reason =
              disabledReason ?? (effective(mode) !== mode ? gt`Limited by chat` : undefined);
            return (
              <MenuRadioItem key={mode} value={mode} disabled={!!reason} closeOnClick>
                <span className="flex items-center gap-2">
                  <Icon aria-hidden="true" />
                  <span className="flex-1">{label}</span>
                  {reason ? (
                    <span className="max-w-48 text-muted-foreground text-xs">{reason}</span>
                  ) : null}
                  <MenuRadioItemIndicator />
                </span>
              </MenuRadioItem>
            );
          })}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}
