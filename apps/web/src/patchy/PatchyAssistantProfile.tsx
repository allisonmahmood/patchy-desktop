// Patchy prototype: an assistant's profile, a page of its own (`/patchy?assistant=<id>`) with an
// index: its files (IDENTITY.md, MEMORY.md, editable) and skills, its reach and the base's own
// permissions picker for its conversation, its schedules and last runs (read only), and archive,
// restore and delete for any assistant but the default one.
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@patchy-desktop/client-runtime/environment";
import { isThreadWorking } from "@patchy-desktop/client-runtime/state/thread-inbox";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@patchy-desktop/client-runtime/state/runtime";
import {
  type Assistant,
  type AssistantFileName,
  type AssistantReachLevel,
  type EnvironmentId,
  type PatchyAssistantError,
  type RuntimeMode,
} from "@patchy-desktop/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ArrowLeftIcon, ClockIcon, PencilIcon } from "lucide-react";
import { useRef, useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { ComposerContextPermissions } from "~/components/ComposerContextPermissions";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { SidebarInset } from "~/components/ui/sidebar";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useThreadShell } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

import { useOpenOwnThread } from "./openAssistant";
import {
  archiveAssistant,
  assistantFileQuery,
  assistantReachQuery,
  assistantRunsQuery,
  assistantSchedulesQuery,
  assistantSkillsQuery,
  deleteAssistant,
  restoreAssistant,
  setAssistantReach,
  updateAssistant,
  useAssistants,
  writeAssistantFile,
} from "./patchyAssistants";
import { AssistantMark, PatchyGlyph } from "./PatchyMark";
import {
  conflictReady,
  type FileEditorEvent,
  runResult,
  scheduleWhen,
  withRemembered,
} from "./patchyProfile.logic";
import {
  fileEditorKey,
  forgetFileEditors,
  sendFileEditor,
  setFileEditorLine,
  useFileEditor,
} from "./patchyFileEditors";
import { usePatchyStatus } from "./patchyState";

const SECTIONS = [
  ["does", "What it does"],
  ["remembers", "What it remembers"],
  ["reaches", "What it can reach"],
  ["runs", "When it runs"],
] as const;

export function PatchyAssistantProfile(props: { readonly assistantId: string }) {
  const { assistants, refresh } = useAssistants();
  const environmentId = usePrimaryEnvironmentId();
  const assistant = assistants?.find((entry) => entry.id === props.assistantId) ?? null;
  return (
    <SidebarInset role="main" className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {assistant !== null && environmentId !== null ? (
          <Profile assistant={assistant} environmentId={environmentId} onChange={refresh} />
        ) : (
          <>
            {isElectron ? <WorkspacePageHeader electron /> : null}
            {assistants !== null ? <Gone /> : null}
          </>
        )}
      </div>
    </SidebarInset>
  );
}

/** The server refused a save because the file changed since it was read. */
const isStale = (failure: unknown) =>
  typeof failure === "object" &&
  failure !== null &&
  (failure as Partial<PatchyAssistantError>)._tag === "PatchyAssistantError" &&
  (failure as PatchyAssistantError).reason === "stale_file";

/** A profile link to an assistant that was deleted, or never existed here. */
function Gone() {
  const navigate = useNavigate();
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
      <p className="text-sm text-muted-foreground">This assistant is gone.</p>
      <Button size="sm" variant="outline" onClick={() => void navigate({ to: "/" })}>
        Back to Today
      </Button>
    </div>
  );
}

function Profile(props: {
  readonly assistant: Assistant;
  readonly environmentId: EnvironmentId;
  readonly onChange: () => void;
}) {
  const { assistant } = props;
  const openThread = useOpenOwnThread();
  const navigate = useNavigate();
  const body = useRef<HTMLDivElement>(null);
  const archived = assistant.archivedAt !== null;
  const conversation = archived ? null : assistant.threadId;
  const back = () =>
    conversation !== null ? openThread(conversation) : void navigate({ to: "/" });
  return (
    <>
      <WorkspacePageHeader electron={isElectron} className="gap-2 border-b border-border">
        <Button size="icon-xs" variant="ghost" aria-label="Back" onClick={back}>
          <ArrowLeftIcon />
        </Button>
        <b className="min-w-0 flex-1 truncate text-base font-semibold">{assistant.name}</b>
        {conversation !== null ? (
          <Button size="sm" variant="outline" onClick={() => openThread(conversation)}>
            Talk to {assistant.name}
          </Button>
        ) : null}
      </WorkspacePageHeader>
      <div ref={body} className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid max-w-[860px] grid-cols-1 gap-10 px-4 pb-10 sm:px-8 lg:grid-cols-[180px_minmax(0,640px)]">
          <nav
            aria-label="On this page"
            className="sticky top-0 hidden self-start pt-7 lg:flex lg:flex-col lg:gap-0.5"
          >
            {SECTIONS.map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() =>
                  body.current
                    ?.querySelector(`#profile-${id}`)
                    ?.scrollIntoView({ block: "start", behavior: "smooth" })
                }
                className="h-7.5 rounded-md px-2.5 text-start text-sm text-secondary-foreground hover:bg-accent"
              >
                {label}
              </button>
            ))}
          </nav>
          <div className="flex min-w-0 flex-col">
            <Head {...props} />
            <ProfileSection id="does" title="What it does">
              <AssistantFile {...props} file="IDENTITY.md" label="What it does" />
              <Skills {...props} />
            </ProfileSection>
            <ProfileSection id="remembers" title="What it remembers">
              <AssistantFile {...props} file="MEMORY.md" label="What it remembers" remember />
            </ProfileSection>
            <ProfileSection id="reaches" title="What it can reach">
              <Reach {...props} />
            </ProfileSection>
            <ProfileSection id="runs" title="When it runs">
              <WhenItRuns {...props} />
            </ProfileSection>
            {assistant.isDefault ? null : <Lifecycle {...props} />}
          </div>
        </div>
      </div>
    </>
  );
}

function ProfileSection(props: {
  readonly id: string;
  readonly title: string;
  readonly children: React.ReactNode;
}) {
  return (
    <section
      id={`profile-${props.id}`}
      className="flex scroll-mt-3 flex-col gap-2.5 border-b border-border py-5 last:border-b-0"
    >
      <h3 className="text-base font-bold text-foreground">{props.title}</h3>
      {props.children}
    </section>
  );
}

const failureMessage = (result: Parameters<typeof squashAtomCommandFailure>[0]) => {
  const failure = squashAtomCommandFailure(result);
  return failure instanceof Error ? failure.message : undefined;
};

function Head(props: {
  readonly assistant: Assistant;
  readonly environmentId: EnvironmentId;
  readonly onChange: () => void;
}) {
  const { assistant, environmentId } = props;
  const rename = useAtomCommand(updateAssistant, { reportFailure: false });
  const [draft, setDraft] = useState<string | null>(null);
  // Escape restores the name: the blur that follows must not save what was typed.
  const restoring = useRef(false);
  const shell = useThreadShell(
    assistant.threadId === null ? null : scopeThreadRef(environmentId, assistant.threadId),
  );
  const status =
    assistant.archivedAt !== null
      ? "Archived"
      : shell?.hasPendingApprovals
        ? "Waiting for your approval"
        : shell?.hasPendingUserInput
          ? "Has a question for you"
          : shell && isThreadWorking(shell)
            ? "Working"
            : null;
  const commit = async () => {
    const name = draft?.trim();
    setDraft(null);
    if (!name || name === assistant.name) return;
    const result = await rename({ environmentId, input: { id: assistant.id, name } });
    if (result._tag === "Failure") {
      const description = failureMessage(result);
      toastManager.add({
        type: "error",
        title: "Couldn't rename it",
        ...(description ? { description } : {}),
      });
    }
    props.onChange();
  };
  return (
    <header className="flex items-center gap-3 pt-5 pb-1.5">
      <AssistantMark
        name={draft ?? assistant.name}
        id={assistant.id}
        isDefault={assistant.isDefault}
        size={44}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <input
          aria-label="Name"
          value={draft ?? assistant.name}
          maxLength={60}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={() => {
            if (restoring.current) {
              restoring.current = false;
              setDraft(null);
              return;
            }
            void commit();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
            if (event.key === "Escape") {
              restoring.current = true;
              setDraft(null);
              event.currentTarget.blur();
            }
          }}
          className="-ms-1.5 w-full rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-2xl font-bold tracking-tight text-foreground outline-none hover:border-border focus:border-foreground focus:bg-card"
        />
        {status ? <span className="text-xs text-muted-foreground">{status}</span> : null}
      </div>
    </header>
  );
}

/** How the page names each file to the person, who needn't know its name. */
const FILE_WORDS: Record<
  AssistantFileName,
  { readonly noun: string; readonly nowSays: string; readonly notSaved: string }
> = {
  "IDENTITY.md": {
    noun: "Its instructions",
    nowSays: "They now say:",
    notSaved: "Its instructions weren't saved",
  },
  "MEMORY.md": { noun: "Its memory", nowSays: "It now says:", notSaved: "Its memory wasn't saved" },
};

/**
 * Its instructions (IDENTITY.md) or memory (MEMORY.md), shown and edited whole, as `fileEditor`
 * rules: a save or an add in flight keeps its field read-only, and only its own answer lands. The
 * editor lives outside the page (`patchyFileEditors`), so leaving mid-save keeps the draft.
 */
function AssistantFile(props: {
  readonly assistant: Assistant;
  readonly environmentId: EnvironmentId;
  readonly file: AssistantFileName;
  readonly label: string;
  readonly remember?: boolean;
}) {
  const { assistant, environmentId, file } = props;
  const words = FILE_WORDS[file];
  const query = useEnvironmentQuery(
    assistantFileQuery({ environmentId, input: { id: assistant.id, file } }),
  );
  const write = useAtomCommand(writeAssistantFile, { reportFailure: false });
  const key = fileEditorKey(environmentId, assistant.id, file);
  const { editor, line } = useFileEditor(key);
  const dispatch = (event: FileEditorEvent) => sendFileEditor(key, event);
  const setLine = (next: string) => setFileEditorLine(key, next);
  // A read that failed shows its error, never an older copy of the file.
  const loaded = query.error === null ? query.data : null;
  /**
   * Sends `content` against `expectedHash` as attempt `attempt`, and hands its answer to that attempt
   * only, even once the page is gone; the file is read again either way.
   */
  const send = async (attempt: number, content: string, expectedHash: string) => {
    const result = await write({
      environmentId,
      input: { id: assistant.id, file, content, expectedHash },
    });
    query.refresh();
    if (result._tag === "Success") {
      dispatch({ type: "saved", attempt });
      return "saved" as const;
    }
    const failure = squashAtomCommandFailure(result);
    if (isStale(failure)) {
      dispatch({ type: "refused", attempt, at: Date.now() });
      return "stale" as const;
    }
    dispatch({ type: "failed", attempt });
    toastManager.add({
      type: "error",
      title: words.notSaved,
      ...(failure instanceof Error ? { description: failure.message } : {}),
    });
    return "failed" as const;
  };

  if (editor.mode === "edit" || editor.mode === "saving" || editor.mode === "conflict") {
    const conflict = editor.mode === "conflict";
    const ready = conflictReady(editor, query.dataUpdatedAt) && loaded !== null;
    // The newer text didn't come: offered again, or back to the draft, never dropped.
    const stuck = conflict && !ready && !query.isPending;
    return (
      <div className="flex flex-col gap-2">
        {conflict ? (
          <>
            <p className="text-sm text-foreground">
              {words.noun} changed while you were editing.
              {ready ? ` ${words.nowSays}` : stuck ? " The newer version couldn't be read." : ""}
            </p>
            {ready ? (
              <FileView
                content={loaded.content}
                assistant={assistant}
                environmentId={environmentId}
              />
            ) : null}
            <p className="text-sm text-foreground">Your version:</p>
          </>
        ) : null}
        <Textarea
          aria-label={props.label}
          value={editor.draft}
          rows={8}
          readOnly={editor.mode === "saving"}
          onChange={(event) => dispatch({ type: "type", draft: event.currentTarget.value })}
        />
        <div className="flex gap-2">
          {stuck ? (
            <>
              <Button size="sm" onClick={() => query.refresh()}>
                Try again
              </Button>
              <Button size="sm" variant="outline" onClick={() => dispatch({ type: "backToDraft" })}>
                Cancel
              </Button>
            </>
          ) : conflict ? (
            <>
              <Button
                size="sm"
                disabled={!ready}
                onClick={() => {
                  if (!ready) return;
                  // Kept over the newer text just shown: saved against that text's hash.
                  dispatch({ type: "keepMine", theirHash: loaded.hash });
                  void send(editor.attempt + 1, editor.draft, loaded.hash);
                }}
              >
                Keep mine
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!ready}
                onClick={() => dispatch({ type: "takeTheirs" })}
              >
                Take the new one
              </Button>
            </>
          ) : (
            <>
              <Button
                size="sm"
                disabled={editor.mode === "saving"}
                onClick={() => {
                  if (editor.mode !== "edit") return;
                  dispatch({ type: "save" });
                  void send(editor.attempt + 1, editor.draft, editor.baseHash);
                }}
              >
                Save
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={editor.mode === "saving"}
                onClick={() => dispatch({ type: "cancel" })}
              >
                Cancel
              </Button>
            </>
          )}
        </div>
      </div>
    );
  }
  const content = loaded?.content ?? "";
  const adding = editor.mode === "adding";
  return (
    <>
      {loaded === null ? (
        query.error === null || query.isPending ? null : (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm text-muted-foreground">{query.error}</p>
            <Button size="xs" variant="outline" onClick={() => query.refresh()}>
              Try again
            </Button>
          </div>
        )
      ) : content.trim() === "" ? (
        <p className="text-sm text-muted-foreground">Nothing yet.</p>
      ) : (
        <FileView content={content} assistant={assistant} environmentId={environmentId} />
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="ghost"
          className="-ms-2"
          disabled={loaded === null || editor.mode !== "view"}
          onClick={() => {
            if (loaded !== null)
              dispatch({ type: "open", content: loaded.content, hash: loaded.hash });
          }}
        >
          <PencilIcon className="size-3" />
          Edit
        </Button>
      </div>
      {props.remember ? (
        <form
          className="flex gap-2"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!line.trim() || loaded === null || editor.mode !== "view") return;
            // Added to the text shown, against its hash: a file that moved on refuses it.
            dispatch({ type: "add", hash: loaded.hash });
            const outcome = await send(
              editor.attempt + 1,
              withRemembered(content, line),
              loaded.hash,
            );
            if (outcome === "saved") setLine("");
            if (outcome === "stale") {
              toastManager.add({
                type: "warning",
                title: `${words.noun} changed, so the line wasn't added`,
                description: "It shows the newer version now. Add it again if it still belongs.",
              });
            }
          }}
        >
          <Input
            value={line}
            readOnly={adding}
            placeholder="Add something to remember"
            aria-label="Add something to remember"
            onChange={(event) => setLine(event.currentTarget.value)}
          />
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={!line.trim() || editor.mode !== "view"}
          >
            Add
          </Button>
        </form>
      ) : null}
    </>
  );
}

function FileView(props: {
  readonly content: string;
  readonly assistant: Assistant;
  readonly environmentId: EnvironmentId;
}) {
  return (
    <div className="min-w-0 rounded-lg border border-border bg-card px-3.5 py-3 text-sm text-secondary-foreground">
      <ChatMarkdown
        text={props.content}
        cwd={props.assistant.folder}
        environmentId={props.environmentId}
      />
    </div>
  );
}

function Skills(props: { readonly assistant: Assistant; readonly environmentId: EnvironmentId }) {
  const skills =
    useEnvironmentQuery(
      assistantSkillsQuery({
        environmentId: props.environmentId,
        input: { id: props.assistant.id },
      }),
    ).data?.skills ?? [];
  if (skills.length === 0) return null;
  return (
    <>
      <h4 className="mt-1.5 text-xs font-semibold text-muted-foreground">Knows how to</h4>
      <ul className="flex flex-col rounded-lg border border-border bg-card">
        {skills.map((skill) => (
          <li
            key={skill.slug}
            className="flex min-h-11 items-center border-t border-border px-3 py-1.5 text-sm first:border-t-0"
          >
            {skill.name}
          </li>
        ))}
      </ul>
    </>
  );
}

const LEVELS: ReadonlyArray<readonly [AssistantReachLevel, string]> = [
  ["off", "Off"],
  ["read", "Read only"],
  ["all", "Everything"],
];

function Reach(props: { readonly assistant: Assistant; readonly environmentId: EnvironmentId }) {
  const { assistant, environmentId } = props;
  const query = useEnvironmentQuery(
    assistantReachQuery({ environmentId, input: { id: assistant.id } }),
  );
  const set = useAtomCommand(setAssistantReach, { reportFailure: false });
  const company = usePatchyStatus()?.company ?? null;
  // Every run in progress (the server lists them all): a change may not reach one until it ends.
  const going =
    useEnvironmentQuery(
      assistantRunsQuery({ environmentId, input: { assistantId: assistant.id, active: true } }),
    ).data?.runs ?? [];
  const reach = query.data;
  const patchy = reach?.mcpServers.find((server) => server.definedBy === "builtin");
  const servers = reach?.mcpServers.filter((server) => server.definedBy !== "builtin") ?? [];
  const apply = async (input: {
    readonly mcpServers?: Record<string, boolean>;
    readonly connections?: Record<string, AssistantReachLevel>;
  }) => {
    const result = await set({ environmentId, input: { id: assistant.id, ...input } });
    query.refresh();
    if (result._tag === "Failure") {
      const description = failureMessage(result);
      toastManager.add({
        type: "error",
        title: "Couldn't change what it can reach",
        ...(description ? { description } : {}),
      });
    }
  };
  const row =
    "flex min-h-11 items-center gap-2.5 border-t border-border px-3 py-1.5 first:border-t-0";
  return (
    <>
      <ul className="flex flex-col rounded-lg border border-border bg-card text-sm">
        {patchy ? (
          <li className={row}>
            <PatchyGlyph className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate">
              <b className="font-semibold">Patchy</b>
              {company ? <span className="text-muted-foreground"> · {company}</span> : null}
            </span>
            <ToggleGroup
              aria-label="Patchy"
              value={[patchy.level ?? (patchy.enabled ? "all" : "off")]}
              onValueChange={(value) => {
                const level = LEVELS.find(([entry]) => entry === value[0])?.[0];
                if (level !== undefined) void apply({ connections: { [patchy.name]: level } });
              }}
            >
              {LEVELS.map(([level, label]) => (
                <Toggle key={level} value={level}>
                  {label}
                </Toggle>
              ))}
            </ToggleGroup>
          </li>
        ) : null}
        {servers.map((server) => (
          <li key={server.name} className={row}>
            <span className="min-w-0 flex-1 truncate">{server.name}</span>
            <Switch
              aria-label={server.name}
              checked={server.enabled}
              onCheckedChange={(checked) => void apply({ mcpServers: { [server.name]: checked } })}
            />
          </li>
        ))}
        {assistant.archivedAt === null && assistant.threadId !== null ? (
          <Permissions {...props} threadId={assistant.threadId} rowClassName={row} />
        ) : null}
      </ul>
      {reach && !reach.applied ? (
        <p className="text-xs text-muted-foreground">Applies on next turn.</p>
      ) : null}
      {going.map((run) => (
        <p key={run.id} className="text-xs text-muted-foreground">
          {run.scheduleTitle} is running and may keep its current access until it ends.
        </p>
      ))}
      {reach?.readOnlyCovers === "patchy-tools" && patchy && patchy.level !== "all" ? (
        <p className="text-xs text-muted-foreground">
          Its agent keeps the patchy command, so shell commands can still change company data.
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        Your own agent settings and connections still apply.
      </p>
    </>
  );
}

/** The base's own permissions picker, for the assistant's conversation. */
function Permissions(props: {
  readonly assistant: Assistant;
  readonly environmentId: EnvironmentId;
  readonly threadId: NonNullable<Assistant["threadId"]>;
  readonly rowClassName: string;
}) {
  const shell = useThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const setRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  if (shell === null) return null;
  const provider = providers?.find((entry) => entry.instanceId === shell.providerInstanceId);
  return (
    <li className={props.rowClassName}>
      <span className="min-w-0 flex-1 truncate">Permissions</span>
      <ComposerContextPermissions
        environmentId={props.environmentId}
        runtimeMode={shell.runtimeMode}
        supportedRuntimeModes={provider?.supportedRuntimeModes}
        instanceId={shell.providerInstanceId}
        cwd={props.assistant.folder}
        onRuntimeModeChange={(runtimeMode: RuntimeMode) =>
          void setRuntimeMode({
            environmentId: props.environmentId,
            input: { threadId: props.threadId, runtimeMode },
          })
        }
      />
    </li>
  );
}

function WhenItRuns(props: {
  readonly assistant: Assistant;
  readonly environmentId: EnvironmentId;
}) {
  const { assistant, environmentId } = props;
  const schedules =
    useEnvironmentQuery(
      assistantSchedulesQuery({ environmentId, input: { assistantId: assistant.id } }),
    ).data?.schedules ?? null;
  const runs =
    useEnvironmentQuery(
      assistantRunsQuery({ environmentId, input: { assistantId: assistant.id, limit: 10 } }),
    ).data?.runs ?? [];
  if (schedules === null) return null;
  if (schedules.length === 0) {
    return <p className="text-sm text-muted-foreground">No schedule. It works when you ask.</p>;
  }
  return (
    <>
      <ul className="flex flex-col rounded-lg border border-border bg-card text-sm">
        {schedules.map((schedule) => (
          <li
            key={schedule.id}
            className="flex min-h-11 items-center gap-2.5 border-t border-border px-3 py-1.5 first:border-t-0"
          >
            <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block truncate">
                <b className="font-semibold">{schedule.title}</b>
                <span className="text-muted-foreground"> · {scheduleWhen(schedule.when)}</span>
              </span>
              {schedule.problem === null ? null : (
                <span className="block text-xs text-warning">{schedule.problem}</span>
              )}
            </span>
            {schedule.state === "scheduled" ? null : (
              <span className="text-xs text-muted-foreground">
                {schedule.state === "paused" ? "Paused" : "Done"}
              </span>
            )}
          </li>
        ))}
      </ul>
      {runs.length > 0 ? (
        <ol className="flex flex-col text-sm">
          {runs.map((run) => (
            <li
              key={run.id}
              className="flex gap-3 border-t border-border px-0.5 py-1.5 text-muted-foreground first:border-t-0"
            >
              <span className="w-28 shrink-0 text-secondary-foreground tabular-nums">
                {new Date(run.startedAt).toLocaleString(undefined, {
                  weekday: "short",
                  hour: "numeric",
                  minute: "2-digit",
                })}
              </span>
              <span className="min-w-0 flex-1 truncate">
                {run.scheduleTitle}: {runResult(run)}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
    </>
  );
}

function Lifecycle(props: {
  readonly assistant: Assistant;
  readonly environmentId: EnvironmentId;
  readonly onChange: () => void;
}) {
  const { assistant, environmentId } = props;
  const navigate = useNavigate();
  const archive = useAtomCommand(archiveAssistant, { reportFailure: false });
  const restore = useAtomCommand(restoreAssistant, { reportFailure: false });
  const remove = useAtomCommand(deleteAssistant, { reportFailure: false });
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const archived = assistant.archivedAt !== null;
  const act = async <A, E>(
    run: (value: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly id: string };
    }) => Promise<AtomCommandResult<A, E>>,
    title: string,
    after?: () => void,
  ) => {
    setBusy(true);
    const result = await run({ environmentId, input: { id: assistant.id } });
    setBusy(false);
    props.onChange();
    if (result._tag === "Success") return after?.();
    const description = failureMessage(result);
    toastManager.add({ type: "error", title, ...(description ? { description } : {}) });
  };
  return (
    <section className="flex flex-wrap items-center gap-2 py-5">
      {confirming ? (
        <>
          <span className="min-w-0 flex-1 text-sm">
            Delete {assistant.name}, its schedules and everything it remembers?
          </span>
          <Button
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() =>
              void act(remove, `Couldn't delete ${assistant.name}`, () => {
                // Its drafts go with it.
                forgetFileEditors(environmentId, assistant.id);
                void navigate({ to: "/" });
              })
            }
          >
            Delete
          </Button>
          <Button size="sm" variant="outline" onClick={() => setConfirming(false)}>
            Keep
          </Button>
        </>
      ) : (
        <>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void (archived
                ? act(restore, `Couldn't restore ${assistant.name}`)
                : act(archive, `Couldn't archive ${assistant.name}`))
            }
          >
            {archived ? "Restore" : "Archive"}
          </Button>
          <Button size="sm" variant="ghost-destructive" onClick={() => setConfirming(true)}>
            Delete
          </Button>
        </>
      )}
    </section>
  );
}
