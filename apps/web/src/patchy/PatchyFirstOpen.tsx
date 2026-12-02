// Patchy prototype: first open outside developer mode, once an agent is ready (WelcomePage.tsx; the
// base page sets one up before that), and Today for a home with no assistant yet. Three steps on one
// card: the agent, Patchy, then naming the assistant, which `createAssistant` makes the default one.
import { useAtomValue } from "@effect/atom-react";
import { resolveProviderInstanceDisplayName } from "@patchy-desktop/client-runtime/state/provider-instance-display";
import { squashAtomCommandFailure } from "@patchy-desktop/client-runtime/state/runtime";
import { type EnvironmentId, isManagedDriverAllowed } from "@patchy-desktop/contracts";
import { useNavigate } from "@tanstack/react-router";
import { CheckIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { SidebarInset } from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { cn } from "~/lib/utils";
import { welcomeAgentState } from "~/onboarding/welcomePage.logic";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

import { createAssistant, useAssistants } from "./patchyAssistants";
import { PatchyGlyph } from "./PatchyMark";
import { usePatchySession, usePatchyStatus } from "./patchyState";
import { PatchyWelcomeSection } from "./PatchyWelcomeSection";

const SUGGESTIONS = ["Juno", "Max", "Ada", "Pip"] as const;

/** `onDone` finishes setup; it says whether it did, so a failed finish can be tried again. */
export function PatchyFirstOpen(props: { readonly onDone: () => Promise<boolean> }) {
  const environmentId = usePrimaryEnvironmentId();
  return environmentId === null ? null : <Steps environmentId={environmentId} {...props} />;
}

function Steps(props: {
  readonly environmentId: EnvironmentId;
  readonly onDone: () => Promise<boolean>;
}) {
  const { environmentId } = props;
  const navigate = useNavigate();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const status = usePatchyStatus();
  const signedIn = usePatchySession((session) => session.state === "signedIn");
  const { assistants, refresh } = useAssistants();
  const create = useAtomCommand(createAssistant, { reportFailure: false });
  const [name, setName] = useState("");
  const [starting, setStarting] = useState(false);

  const ready = (providers ?? []).filter(
    (provider) =>
      isManagedDriverAllowed(serverConfig?.managedPolicy, provider.driver) &&
      welcomeAgentState(provider, serverConfig?.settings) === "ready",
  );
  const named = assistants?.find((assistant) => assistant.isDefault) ?? null;
  const trimmed = name.trim();
  const canStart = assistants !== null && (named !== null || trimmed !== "") && !starting;

  const start = async () => {
    if (!canStart) return;
    setStarting(true);
    if (named === null) {
      const result = await create({ environmentId, input: { name: trimmed } });
      refresh();
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Couldn't make your assistant",
          ...(failure instanceof Error ? { description: failure.message } : {}),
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
              <b className="font-extrabold tracking-tight">Patchy</b>
            </div>
            <ol className="flex flex-col">
              <Step n={1} state={ready.length > 0 ? "done" : "now"}>
                {ready.length > 0 ? (
                  <>
                    <b className="font-semibold">
                      {ready.map(resolveProviderInstanceDisplayName).join(", ")}
                    </b>
                    <span className="text-sm text-muted-foreground">Signed in</span>
                  </>
                ) : (
                  <div className="flex items-center gap-3">
                    <b className="flex-1 font-semibold">Set up an agent</b>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void navigate({ to: "/settings/providers" })}
                    >
                      Open Settings
                    </Button>
                  </div>
                )}
              </Step>
              <Step n={2} state={status?.connected && signedIn ? "done" : "now"}>
                {status?.connected && signedIn ? (
                  <>
                    <b className="font-semibold">
                      {status.person ?? "You"} at {status.company ?? "your company"}
                    </b>
                    <span className="text-sm text-muted-foreground">Signed in to Patchy</span>
                  </>
                ) : (
                  <div className="min-w-0 [&_section]:border-b-0 [&_section]:py-0">
                    <PatchyWelcomeSection />
                  </div>
                )}
              </Step>
              <Step n={3} state={named === null ? "now" : "done"}>
                {named !== null ? (
                  <b className="font-semibold">{named.name}</b>
                ) : (
                  <div className="flex flex-1 flex-col gap-2.5">
                    <b className="font-semibold">Name your assistant</b>
                    <div className="flex items-center gap-2.5">
                      <span
                        aria-hidden="true"
                        className={cn(
                          "grid size-11 shrink-0 place-items-center rounded-full text-xl font-extrabold",
                          trimmed
                            ? "border-[1.5px] border-foreground bg-[#ffd76e] text-foreground"
                            : "border-[1.5px] border-dashed border-border text-muted-foreground",
                        )}
                      >
                        {trimmed.charAt(0).toUpperCase() || "?"}
                      </span>
                      <input
                        value={name}
                        maxLength={60}
                        placeholder="Juno, Max, anything"
                        aria-label="Name your assistant"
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
            <Button className="self-end" disabled={!canStart} onClick={() => void start()}>
              {starting ? "Opening…" : "Open Today"}
            </Button>
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}

function Step(props: {
  readonly n: number;
  readonly state: "done" | "now";
  readonly children: React.ReactNode;
}) {
  return (
    <li className="flex gap-3.5 border-t border-border py-3.5">
      <span
        className={cn(
          "grid size-6.5 shrink-0 place-items-center rounded-full border text-xs font-extrabold",
          props.state === "done"
            ? "border-[#2f6a17] bg-[#eff9e8] text-[#2f6a17]"
            : "border-foreground bg-[#ffbf35] text-foreground",
        )}
      >
        {props.state === "done" ? <CheckIcon className="size-3.5" /> : props.n}
      </span>
      <div className="flex min-w-0 flex-1 flex-col">{props.children}</div>
    </li>
  );
}
