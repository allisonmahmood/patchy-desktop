import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@patchy-desktop/client-runtime/environment";
import { squashAtomCommandFailure } from "@patchy-desktop/client-runtime/state/runtime";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type { ModelSelection } from "@patchy-desktop/contracts/modelSelection";
import type { Assistant, UpdateAssistantInput } from "@patchy-desktop/contracts/patchy";
import type { ProviderInstanceId } from "@patchy-desktop/contracts/providerInstance";
import type { ServerProvider } from "@patchy-desktop/contracts/server";
import type { UnifiedSettings } from "@patchy-desktop/contracts/settings";
import { createModelSelection, pickModelSelection } from "@patchy-desktop/shared/model";
import { useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

import { getComposerProviderState } from "~/components/chat/composerProviderState";
import { ProviderModelPicker } from "~/components/chat/ProviderModelPicker";
import {
  resolveCompatibleRuntimeMode,
  resolveRuntimeModeOptions,
} from "~/components/chat/runtimeModeConfig";
import { TraitsPicker } from "~/components/chat/TraitsPicker";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
} from "~/components/settings/settingsLayout";
import { toastManager } from "~/components/ui/toast";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
} from "~/modelSelection";
import {
  NO_PROVIDER_MODEL_SELECTION,
  providerInstanceEntriesFor,
  resolveSelectableProviderInstanceEntry,
  type ProviderInstanceEntry,
} from "~/providerInstances";
import { useThreadShell } from "~/state/entities";
import { useManagedPolicy } from "~/state/managedPolicy";
import { runtimeModeLimitsTarget, useProviderRuntimeModeLimits } from "~/state/runtimeModeLimits";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useTextGenerationTargets } from "~/textGenerators";

import { BackgroundPermissions } from "./BackgroundPermissions";
import { updateAssistant } from "./patchyAssistants";

// Only these two agent integrations implement the isolated, tool-free decision operation.
// Explicitly configured text generators are included by the same hook as the title picker.
export function useWatchmanTargets(
  environmentId: EnvironmentId | null,
  settings: UnifiedSettings,
  providers: readonly ServerProvider[],
  selection: ModelSelection | null,
) {
  return useTextGenerationTargets({
    environmentId,
    settings,
    projectId: null,
    providers: providers.filter(
      (p) =>
        p.supportsTextGeneration !== false && (p.driver === "codex" || p.driver === "claudeAgent"),
    ),
    selections: [selection],
  });
}

export function ScheduleModelPicker(props: {
  readonly environmentId: EnvironmentId | null;
  readonly settings: UnifiedSettings;
  readonly label: string;
  readonly watchman: boolean;
  readonly selection: ModelSelection | null;
  readonly targets: {
    readonly providers: readonly ServerProvider[];
    readonly entries: readonly ProviderInstanceEntry[];
  };
  readonly disabled?: boolean;
  readonly mixed?: boolean;
  readonly children?: ReactNode;
  readonly disabledReason?: (id: ProviderInstanceId, model: string) => string | null;
  readonly onChange: (selection: ModelSelection) => void;
}) {
  const gt = useGT();
  const { selection, targets, settings, disabled = false } = props;
  const { instanceId, model, options } = selection ?? NO_PROVIDER_MODEL_SELECTION;
  const entry = targets.entries.find((e) => e.instanceId === instanceId);
  const modelOptions = props.watchman
    ? getTextGenerationModelOptionsByInstance
    : getCustomModelOptionsByInstance;
  const choose = (next: ModelSelection) => {
    const picked = targets.entries.find((e) => e.instanceId === next.instanceId);
    if (!picked || props.disabledReason?.(next.instanceId, next.model)) return;
    const { modelOptionsForDispatch } = getComposerProviderState({
      provider: picked.driverKind,
      model: next.model,
      models: picked.models,
      modelOptions: next.options,
      includePlanAgent: false,
    });
    props.onChange(createModelSelection(next.instanceId, next.model, modelOptionsForDispatch));
  };
  const triggerLabel = props.mixed
    ? gt`Mixed`
    : !selection
      ? gt`Choose model`
      : !entry?.enabled || !entry.isAvailable || entry.status === "error"
        ? gt`${{ model }} (unavailable)`
        : undefined;
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
      <ProviderModelPicker
        environmentId={props.environmentId}
        activeInstanceId={
          selection?.instanceId ??
          resolveSelectableProviderInstanceEntry(targets.entries, undefined)?.instanceId ??
          instanceId
        }
        model={model}
        lockedProvider={null}
        disabled={disabled}
        instanceEntries={targets.entries}
        modelOptionsByInstance={modelOptions(settings, targets.providers, instanceId, model)}
        triggerAriaLabel={props.label}
        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
        {...(triggerLabel ? { triggerLabel } : {})}
        {...(props.disabledReason ? { getModelDisabledReason: props.disabledReason } : {})}
        onInstanceModelChange={(id, slug) => choose(pickModelSelection(selection, id, slug))}
      />
      {entry?.enabled && entry.isAvailable && !props.mixed ? (
        <TraitsPicker
          instanceId={instanceId}
          provider={entry.driverKind}
          models={entry.models}
          model={model}
          modelOptions={options}
          disabled={disabled}
          allowPromptInjectedEffort={false}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          onModelOptionsChange={(next) => choose(createModelSelection(instanceId, model, next))}
        />
      ) : null}
      {props.children}
    </div>
  );
}

export function ScheduleModels(props: {
  readonly environmentId: EnvironmentId;
  readonly assistant: Assistant;
  readonly onChange: () => void;
}) {
  const gt = useGT();
  const { assistant, environmentId } = props;
  const shell = useThreadShell(
    assistant.threadId === null ? null : scopeThreadRef(environmentId, assistant.threadId),
  );
  const settings = useEnvironmentSettings(environmentId);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const background = assistant.backgroundModelSelection ?? shell?.modelSelection ?? null;
  const chatProvider = providers.find(
    (provider) => provider.instanceId === shell?.modelSelection.instanceId,
  );
  const jobProvider = providers.find((provider) => provider.instanceId === background?.instanceId);
  const chat = resolveCompatibleRuntimeMode(
    shell?.runtimeMode ?? "approval-required",
    chatProvider?.supportedRuntimeModes,
  );
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const scope = permissionsOpen ? "picker" : undefined;
  const chatLimits = useProviderRuntimeModeLimits(
    runtimeModeLimitsTarget(environmentId, chatProvider?.instanceId, assistant.folder),
    scope,
  );
  const { modes } = resolveCompatibleRuntimeMode(chat.mode, jobProvider?.supportedRuntimeModes);
  const options = resolveRuntimeModeOptions(
    modes,
    useManagedPolicy(environmentId),
    useMessages(),
    useProviderRuntimeModeLimits(
      runtimeModeLimitsTarget(environmentId, jobProvider?.instanceId, assistant.folder),
      scope,
    ),
  );
  const watchman = assistant.watchmanModelSelection ?? settings.watchmanModelSelection;
  const checks = useWatchmanTargets(environmentId, settings, providers, watchman);
  const jobs = {
    providers,
    entries: providerInstanceEntriesFor(providers, settings, shell?.projectId ?? null),
  };
  const update = useAtomCommand(updateAssistant, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  const save = async (change: Omit<UpdateAssistantInput, "id">) => {
    setSaving(true);
    const result = await update({ environmentId, input: { id: assistant.id, ...change } });
    setSaving(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title:
          change.backgroundRuntimeMode === undefined
            ? gt`Couldn't save the model`
            : gt`Couldn't save background permissions`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
    props.onChange();
  };
  // An older host doesn't persist either picker.
  if (assistant.archivedAt !== null || assistant.backgroundModelSelection === undefined)
    return null;
  return (
    <div className="divide-y divide-border rounded-lg border border-border">
      {(
        [
          {
            key: "backgroundModelSelection",
            label: gt`Background`,
            selection: background,
            targets: jobs,
            reset: gt`Follow chat`,
            follows: gt`Follows chat`,
          },
          {
            key: "watchmanModelSelection",
            label: gt`Watchman`,
            selection: watchman,
            targets: checks,
            reset: gt`Use default Watchman`,
            follows: gt`Default for new checks`,
          },
        ] as const
      ).map(({ key, label, selection, targets, reset, follows }) => (
        <div
          key={key}
          className="flex min-h-11 flex-wrap items-center justify-between gap-1 px-3 py-1.5"
        >
          <div className="flex items-center gap-1.5 text-sm">
            {label}
            {assistant[key] ? (
              <SettingResetButton
                ariaLabel={reset}
                onClick={() => {
                  if (!saving) void save({ [key]: null });
                }}
              />
            ) : null}
            {key === "watchmanModelSelection" || (!assistant[key] && selection) ? (
              <span className="text-xs text-muted-foreground">
                {key === "watchmanModelSelection" && (assistant[key] || !selection)
                  ? gt`New checks`
                  : follows}
              </span>
            ) : null}
          </div>
          <ScheduleModelPicker
            environmentId={environmentId}
            settings={settings}
            label={label}
            watchman={key === "watchmanModelSelection"}
            selection={selection}
            targets={targets}
            disabled={saving}
            onChange={(value) => void save({ [key]: value })}
          >
            {key === "backgroundModelSelection" &&
            assistant.backgroundRuntimeMode !== undefined &&
            shell ? (
              <BackgroundPermissions
                choice={assistant.backgroundRuntimeMode}
                chat={
                  chatLimits.some((limit) => limit.mode === chat.mode)
                    ? "approval-required"
                    : chat.mode
                }
                differentProvider={shell.modelSelection.instanceId !== background?.instanceId}
                plan={shell.interactionMode === "plan"}
                options={jobProvider && chatProvider ? options : []}
                onOpenChange={setPermissionsOpen}
                disabled={saving || !jobProvider || !chatProvider}
                onChange={(backgroundRuntimeMode) => void save({ backgroundRuntimeMode })}
              />
            ) : null}
          </ScheduleModelPicker>
        </div>
      ))}
    </div>
  );
}
