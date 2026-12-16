// Create the first assistant on a chosen computer. Its host default is independent of
// the account's main assistant, which requires an explicit choice to share.
import { T, useGT } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { resolveProviderInstanceDisplayName } from "@patchy-desktop/client-runtime/state/provider-instance-display";
import { squashAtomCommandFailure } from "@patchy-desktop/client-runtime/state/runtime";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  isManagedDriverAllowed,
  type ModelSelection,
  type ServerProvider,
} from "@patchy-desktop/contracts";
import { useNavigate } from "@tanstack/react-router";
import { CheckIcon } from "lucide-react";
import { useState } from "react";

import { Checkbox } from "~/components/ui/checkbox";
import { Button } from "~/components/ui/button";
import { SidebarInset } from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { mergeEnvironmentSettings, useClientSettings } from "~/hooks/useSettings";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { cn } from "~/lib/utils";
import {
  resolveAppModelSelectionForInstance,
  resolveEffectiveDefaultModelSelection,
} from "~/modelSelection";
import { welcomeAgentState } from "~/onboarding/welcomePage.logic";
import { useComputerChoices } from "./PatchyComputer";
import { usePatchyDirectory } from "./patchyDirectory";
import { PatchyRemoteAccount } from "./PatchyRemoteAccount";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

import { createAssistant, useAssistants } from "./patchyAssistants";
import { PatchyGlyph } from "./PatchyMark";
import { readPatchyStatus, usePatchySession, usePatchyStatus } from "./patchyState";
import { usePatchySignInView } from "./patchySignIn";
import { PatchyWelcomeSection } from "./PatchyWelcomeSection";

declare module "@tanstack/react-router" {
  interface HistoryState {
    newAssistantOn?: EnvironmentId;
  }
}

const SUGGESTIONS = ["Juno", "Max", "Ada", "Pip"] as const;

type Settings = Parameters<typeof resolveEffectiveDefaultModelSelection>[0];

/** The model to start on: the person's default when its agent is ready, else a ready agent's own. */
function readyAgentSelection(
  ready: ReadonlyArray<ServerProvider>,
  providers: ReadonlyArray<ServerProvider>,
  settings: Settings,
): ModelSelection | null {
  const stored = settings.defaultModelSelection;
  if (stored && ready.some((provider) => provider.instanceId === stored.instanceId)) {
    return resolveEffectiveDefaultModelSelection(settings, providers, stored);
  }
  for (const provider of ready) {
    const model = resolveAppModelSelectionForInstance(
      provider.instanceId,
      settings,
      providers,
      null,
    );
    if (model !== null) return { instanceId: provider.instanceId, model };
  }
  return null;
}

/** `onDone` finishes setup; it says whether it did, so a failed finish can be tried again. */
export function PatchyFirstOpen(props: {
  readonly host?: EnvironmentId;
  readonly onBack?: () => void;
  readonly onDone: () => Promise<boolean>;
}) {
  const primary = usePrimaryEnvironmentId();
  const environmentId = props.host ?? primary;
  return environmentId === null ? null : (
    <Steps
      key={environmentId}
      environmentId={environmentId}
      remote={environmentId !== primary}
      {...props}
    />
  );
}

function Steps(props: {
  readonly environmentId: EnvironmentId;
  readonly remote: boolean;
  readonly onBack?: () => void;
  readonly onDone: () => Promise<boolean>;
}) {
  const gt = useGT();
  const { environmentId } = props;
  const navigate = useNavigate();
  const computer = useComputerChoices().find((c) => c.environmentId === environmentId);
  const { directory, state, local, publish, setPrimary } = usePatchyDirectory();

  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const status = usePatchyStatus(environmentId);
  const canClaim =
    status?.connected &&
    state === "ready" &&
    directory?.primary === null &&
    local?.environmentId === environmentId;
  const [shareGeneration, setShareGeneration] = useState<number | null>(null);
  const signedIn = usePatchySession((session) => session.state === "signedIn");
  const viewOpen = usePatchySignInView((state) => state.view !== null);
  const patchyDone = status?.connected === true && (props.remote || (signedIn && !viewOpen));
  const clientSettings = useClientSettings((current) => current);
  const settings = mergeEnvironmentSettings(
    serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
    clientSettings,
  );
  const { assistants, refresh } = useAssistants(environmentId);
  const create = useAtomCommand(createAssistant, { reportFailure: false });
  const [name, setName] = useState("");
  const [starting, setStarting] = useState(false);

  const ready = (providers ?? []).filter(
    (provider) =>
      isManagedDriverAllowed(serverConfig?.managedPolicy, provider.driver) &&
      welcomeAgentState(provider, serverConfig?.settings) === "ready",
  );
  const named = assistants?.find((assistant) => assistant.isDefault) ?? null;
  const selection = readyAgentSelection(ready, providers ?? [], settings);
  const trimmed = name.trim();
  const canStart =
    assistants !== null && (named !== null || (trimmed !== "" && selection !== null)) && !starting;

  const start = async () => {
    if (!canStart) return;
    setStarting(true);
    let assistant = named;
    if (named === null && selection !== null) {
      const result = await create({
        environmentId,
        input: { name: trimmed, asDefault: true, modelSelection: selection },
      });
      refresh();
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Couldn't make your assistant`,
          ...(failure instanceof Error ? { description: failure.message } : {}),
        });
        setStarting(false);
        return;
      }
      assistant = result.value;
    }
    if (assistant && canClaim && shareGeneration === status.generation) {
      try {
        if (shareGeneration !== readPatchyStatus(environmentId)?.generation) {
          throw new Error(gt`The account changed. Check your sign-in and try again.`);
        }
        await publish(true);
        // Only claim an empty slot. Another computer may have picked a main while we published.
        await setPrimary({ environmentId, assistantId: assistant.id }, null);
      } catch (error) {
        toastManager.add({
          type: "error",
          title: gt`Couldn't set your main assistant`,
          description: error instanceof Error ? error.message : String(error),
        });
        setStarting(false);
        return;
      }
    }
    if (!(await props.onDone())) setStarting(false);
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, "Welcome")}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <div className="scrollbar-gutter-both grid min-h-0 flex-1 place-items-center overflow-y-auto p-6">
          <div className="flex w-full max-w-[520px] flex-col gap-5.5 rounded-2xl border border-border bg-card p-7.5 shadow-sm">
            <div className="flex items-center gap-2 text-lg">
              <PatchyGlyph className="size-[22px]" />
              <b className="truncate font-extrabold tracking-tight">
                {gt`New assistant on ${{ computer: computer?.label ?? gt`this computer` }}`}
              </b>
            </div>
            <ol className="flex flex-col">
              <Step n={1} state={ready.length > 0 ? "done" : "now"}>
                {ready.length > 0 ? (
                  <>
                    <b className="font-semibold">
                      {ready.map(resolveProviderInstanceDisplayName).join(", ")}
                    </b>
                    <span className="text-sm text-muted-foreground">
                      <T>Signed in</T>
                    </span>
                  </>
                ) : (
                  <div className="flex items-center gap-3">
                    <b className="flex-1 font-semibold">
                      <T>Your assistant needs an agent</T>
                    </b>
                    <Button
                      size="sm"
                      onClick={() =>
                        void navigate({
                          to: "/welcome",
                          hash: `agents:${environmentId}`,
                          state: { newAssistantOn: environmentId },
                        })
                      }
                    >
                      <T>Set up an agent</T>
                    </Button>
                  </div>
                )}
              </Step>
              {props.onBack ? null : (
                <Step n={2} state={patchyDone ? "done" : "now"}>
                  {props.remote ? (
                    <PatchyRemoteAccount environmentId={environmentId} />
                  ) : patchyDone && status !== null ? (
                    <>
                      <b className="font-semibold">
                        {status.person ?? gt`You`} at {status.company ?? gt`your company`}
                      </b>
                      <span className="text-sm text-muted-foreground">
                        <T>Signed in to Patchy</T>
                      </span>
                    </>
                  ) : (
                    <div className="min-w-0 [&_section]:border-b-0 [&_section]:py-0">
                      <PatchyWelcomeSection signInOnly />
                    </div>
                  )}
                </Step>
              )}
              <Step
                n={props.onBack ? 2 : 3}
                state={named === null ? (selection === null ? "later" : "now") : "done"}
              >
                {named !== null ? (
                  <b className="font-semibold">{named.name}</b>
                ) : selection === null ? (
                  <b className="font-semibold text-muted-foreground">
                    <T>Name your assistant</T>
                  </b>
                ) : (
                  <div className="flex flex-1 flex-col gap-2.5">
                    <b className="font-semibold">
                      <T>Name your assistant</T>
                    </b>
                    <div className="flex items-center gap-2.5">
                      <span
                        aria-hidden="true"
                        className={cn(
                          "grid size-11 shrink-0 place-items-center rounded-full text-xl font-extrabold",
                          trimmed
                            ? "border-(length:--patchy-stroke) border-foreground bg-(--patchy-yellow) text-foreground"
                            : "border-(length:--patchy-stroke) border-dashed border-border text-muted-foreground",
                        )}
                      >
                        {trimmed.charAt(0).toUpperCase() || "?"}
                      </span>
                      <input
                        value={name}
                        maxLength={60}
                        placeholder={gt`Juno, Max, anything`}
                        aria-label={gt`Name your assistant`}
                        onChange={(event) => setName(event.currentTarget.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") void start();
                        }}
                        className="h-11 min-w-0 flex-1 rounded-lg border border-border bg-card px-3.5 text-base outline-none focus:border-foreground"
                      />
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {SUGGESTIONS.map((suggestion) => (
                        <button
                          key={suggestion}
                          type="button"
                          onClick={() => setName(suggestion)}
                          className="h-7 rounded-full border border-border bg-card px-3 text-xs hover:border-foreground"
                        >
                          {suggestion}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </Step>
            </ol>
            {canClaim && (named || selection) ? (
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={shareGeneration === status.generation}
                  disabled={starting}
                  onCheckedChange={(checked) =>
                    setShareGeneration(checked ? status.generation : null)
                  }
                />
                <T>Share this computer and make this my main assistant</T>
              </label>
            ) : null}
            <div className="flex items-center justify-between gap-2">
              {props.onBack ? (
                <Button variant="ghost" disabled={starting} onClick={props.onBack}>
                  <T>Back</T>
                </Button>
              ) : (
                <Button variant="ghost" disabled={starting} onClick={() => void props.onDone()}>
                  <T>Cancel</T>
                </Button>
              )}
              {named !== null || selection !== null ? (
                <Button className="self-end" disabled={!canStart} onClick={() => void start()}>
                  {starting ? gt`Opening…` : gt`Open Today`}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}

function Step(props: {
  readonly n: number;
  readonly state: "done" | "now" | "later";
  readonly children: React.ReactNode;
}) {
  return (
    <li className="flex gap-3.5 border-t border-border py-3.5">
      <span
        className={cn(
          "grid size-6.5 shrink-0 place-items-center rounded-full border text-xs font-extrabold",
          props.state === "done"
            ? "border-(--patchy-success) bg-(--patchy-success-muted) text-(--patchy-success)"
            : props.state === "now"
              ? "border-foreground bg-(--patchy-attention) text-foreground"
              : "border-border text-muted-foreground",
        )}
      >
        {props.state === "done" ? <CheckIcon className="size-3.5" /> : props.n}
      </span>
      <div className="flex min-w-0 flex-1 flex-col">{props.children}</div>
    </li>
  );
}
