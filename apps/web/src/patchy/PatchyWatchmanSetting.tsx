import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type { ServerProvider } from "@patchy-desktop/contracts/server";
import { useGT } from "gt-react";

import { SettingsRow, SettingResetButton } from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { useScopedModelDisabledReason } from "~/components/settings/useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "~/components/settings/useScopedSettings";
import { ScheduleModelPicker, useWatchmanTargets } from "./PatchyScheduleModels";

export function WatchmanSetting(props: {
  readonly environmentId: EnvironmentId | null;
  readonly providers: readonly ServerProvider[];
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const update = useUpdateScopedSettings();
  const selection = settings.watchmanModelSelection;
  const mixed = useScopedSettingsMixed(["watchmanModelSelection"]);
  const targets = useWatchmanTargets(props.environmentId, settings, props.providers, selection);
  const reason = useScopedModelDisabledReason(settings, targets.entries, true);
  return (
    <SettingsRow
      serverScoped
      settingKeys={["watchmanModelSelection"]}
      {...setting("watchman-model")}
      description={gt`For new schedules that ask a question before running. Approved checks keep their model.`}
      resetAction={
        selection || mixed ? (
          <SettingResetButton
            ariaLabel={gt`Clear Watchman model`}
            onClick={() => update({ watchmanModelSelection: null })}
          />
        ) : null
      }
      control={
        <ScheduleModelPicker
          watchman
          environmentId={props.environmentId}
          settings={settings}
          label={gt`Watchman model`}
          selection={selection}
          mixed={mixed}
          targets={targets}
          disabledReason={reason}
          onChange={(value) => update({ watchmanModelSelection: value })}
        />
      }
    />
  );
}
