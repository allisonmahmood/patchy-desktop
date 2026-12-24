// An assistant's profile: what it does, what it remembers, when it runs, its recent runs and what
// it can reach. Its instructions and memory are plain files on its computer, edited here in place.
import { useAtomValue } from "@effect/atom-react";
import {
  conflictReady,
  FILE_VIEW,
  type FileEditor,
  fileEditor,
  type FileEditorEvent,
  runResult,
  scheduleWhen,
  withRemembered,
} from "@patchy-desktop/client-runtime/patchy/profile";
import {
  runAtomCommand,
  squashAtomCommandFailure,
} from "@patchy-desktop/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@patchy-desktop/contracts/auth";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type {
  Assistant,
  AssistantFileName,
  AssistantReachLevel,
  AssistantSchedule,
} from "@patchy-desktop/contracts/patchy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { useEnvironmentScope } from "../state/server.ts";
import { NavigationBar } from "../ui/NavigationBar.tsx";
import { ScrollPage } from "../ui/ScrollPage.tsx";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { useTheme } from "../ui/theme.ts";
import { dismissKeyboard } from "../ui/uikit.ts";
import { scheduleTitle, ScheduleZone } from "./cards.tsx";
import { AssistantMark } from "./marks.tsx";
import { type PatchyRoutes, usePatchyNavigation } from "./navigation.ts";
import { BodyText, Pill, PillRow, reportFailure, SectionTitle } from "./parts.tsx";
import {
  assistantFileQuery,
  assistantReachQuery,
  assistantRunsAtom,
  assistantsAtom,
  CLOCK,
  type Hosted,
  pauseSchedule,
  resumeSchedule,
  runScheduleNow,
  schedulesAtom,
  schedulesQuery,
  setAssistantReach,
  useReadable,
  useScheduleClock,
  writeAssistantFile,
} from "./state.ts";

export function PatchyAssistantScreen() {
  const m = useMessages();
  const theme = useTheme();
  const params = useRoute().params as PatchyRoutes["PatchyAssistant"];
  const assistant = useAtomValue(
    assistantsAtom,
    (assistants) =>
      assistants.find(
        (entry) => entry.environmentId === params.environmentId && entry.id === params.assistantId,
      ) ?? null,
  );
  const { openConversation } = usePatchyNavigation();
  if (assistant === null) {
    return (
      <ScrollPage gap={16} paddingTop={24} paddingHorizontal={24} background={theme.screen}>
        <BodyText muted>{m(msg("This assistant is no longer available."))}</BodyText>
      </ScrollPage>
    );
  }
  const { environmentId, threadId, name } = assistant;
  return (
    <>
      <NavigationBar title={{ text: "" }} />
      <ScrollPage
        lazy
        gap={34}
        paddingTop={16}
        paddingBottom={48}
        paddingHorizontal={24}
        background={theme.screen}
      >
        <View key="head" layout={{ flexDirection: "row", alignItems: "center", gap: 18 }}>
          <AssistantMark assistant={assistant} size={72} />
          <View layout={{ flex: 1, gap: 8 }}>
            <Text fontSize={28} fontWeight="bold" color={theme.foreground} numberOfLines={2}>
              {name}
            </Text>
            {threadId === null ? null : (
              <Pill
                label={m(msg`Talk to ${{ name }}`)}
                tone="primary"
                onPress={() => openConversation(environmentId, threadId, name)}
              />
            )}
          </View>
        </View>
        <Section key="does" title={m(msg("What it does"))}>
          <AssistantFile assistant={assistant} file="IDENTITY.md" />
        </Section>
        <Section key="remembers" title={m(msg("What it remembers"))}>
          <AssistantFile assistant={assistant} file="MEMORY.md" remember />
        </Section>
        <Section key="reaches" title={m(msg("What it can reach"))}>
          <Reach assistant={assistant} />
        </Section>
        <Section key="runs" title={m(msg("When it runs"))}>
          <Schedules assistant={assistant} />
        </Section>
        <RecentRuns key="recent" assistant={assistant} />
      </ScrollPage>
    </>
  );
}

function Section(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <View layout={{ gap: 12, maxWidth: 760 }}>
      <SectionTitle>{props.title}</SectionTitle>
      {props.children}
    </View>
  );
}

function useCanOperate(environmentId: EnvironmentId) {
  return useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
}

const isStale = (failure: unknown) =>
  typeof failure === "object" &&
  failure !== null &&
  "reason" in failure &&
  failure.reason === "stale_file";

/**
 * Each file's editor and the line typed to add to it, kept outside the page: a save's answer that
 * comes back after the person left still lands, and coming back shows the draft.
 */
const fileEditorAtom = Atom.family((_key: string) =>
  Atom.make<{ readonly editor: FileEditor; readonly line: string }>({
    editor: FILE_VIEW,
    line: "",
  }).pipe(Atom.keepAlive),
);

/** Its instructions or memory, shown and edited whole, as `fileEditor` rules. */
function AssistantFile(props: {
  readonly assistant: Hosted<Assistant>;
  readonly file: AssistantFileName;
  /** Offers a field that adds one line. */
  readonly remember?: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { file } = props;
  const { environmentId, id } = props.assistant;
  const canOperate = useCanOperate(environmentId);
  const query = assistantFileQuery({ environmentId, input: { id, file } });
  const result = useAtomValue(query);
  const loaded = AsyncResult.isSuccess(result) ? result : null;
  const state = fileEditorAtom(`${environmentId}:${id}:${file}`);
  const { editor, line } = useAtomValue(state);
  const [field, setField] = useState(0);
  const dispatch = (event: FileEditorEvent) =>
    appAtomRegistry.update(state, (entry) => ({
      ...entry,
      editor: fileEditor(entry.editor, event),
    }));
  const setLine = (next: string) =>
    appAtomRegistry.update(state, (entry) => ({ ...entry, line: next }));
  const instructions = file === "IDENTITY.md";

  /** Sends `content` over the text with `expectedHash`, and hands the answer to `attempt` alone. */
  const send = async (attempt: number, content: string, expectedHash: string) => {
    dismissKeyboard();
    const written = await runAtomCommand(
      appAtomRegistry,
      writeAssistantFile,
      { environmentId, input: { id, file, content, expectedHash } },
      { reportFailure: false },
    );
    appAtomRegistry.refresh(query);
    if (written._tag === "Success") {
      dispatch({ type: "saved", attempt });
      return "saved";
    }
    const failure = squashAtomCommandFailure(written);
    if (isStale(failure)) {
      dispatch({ type: "refused", attempt, at: Date.now() });
      return "stale";
    }
    // The draft stays open, so nothing the person typed is lost.
    dispatch({ type: "failed", attempt });
    reportFailure(
      instructions ? m(msg("Its instructions weren’t saved.")) : m(msg("Its memory wasn’t saved.")),
      failure,
    );
    return "failed";
  };
  const changed = instructions
    ? m(msg("Its instructions changed while you were editing."))
    : m(msg("Its memory changed while you were editing."));

  if (editor.mode === "edit" || editor.mode === "saving" || editor.mode === "conflict") {
    const saving = editor.mode === "saving";
    // The choice waits for the newer text, so neither side is picked unseen.
    const theirs =
      loaded !== null && conflictReady(editor, loaded.timestamp) && !loaded.waiting
        ? loaded.value
        : null;
    return (
      <View layout={{ gap: 10 }}>
        {editor.mode === "conflict" ? (
          <>
            <BodyText bold>{changed}</BodyText>
            {theirs === null ? null : <BodyText>{theirs.content.trim()}</BodyText>}
          </>
        ) : null}
        <TextInput
          multiline
          defaultValue={editor.draft}
          onBeforeTextChange={(edit) => (saving ? edit.text : edit.proposedText)}
          onTextChanged={(change) => dispatch({ type: "type", draft: change.text })}
          layout={{ minHeight: 220, padding: 16, borderWidth: 1 }}
          style={{
            background: theme.inputBackground,
            cornerRadius: 16,
            borderColor: theme.inputBorder,
            opacity: saving ? 0.6 : 1,
          }}
        />
        {editor.mode === "conflict" ? (
          <PillRow>
            {theirs === null ? (
              <>
                <Pill
                  label={m(msg("Try again"))}
                  disabled={result.waiting}
                  onPress={() => appAtomRegistry.refresh(query)}
                />
                <Pill
                  label={m(msg("Back to draft"))}
                  tone="quiet"
                  disabled={result.waiting}
                  onPress={() => dispatch({ type: "backToDraft" })}
                />
              </>
            ) : (
              <>
                <Pill
                  label={m(msg("Keep mine"))}
                  tone="primary"
                  onPress={() => {
                    dispatch({ type: "keepMine", theirHash: theirs.hash });
                    void send(editor.attempt + 1, editor.draft, theirs.hash);
                  }}
                />
                <Pill
                  label={m(msg("Use the new version"))}
                  onPress={() => dispatch({ type: "takeTheirs" })}
                />
              </>
            )}
          </PillRow>
        ) : (
          <PillRow>
            <Pill
              label={m(msg("Save"))}
              tone="primary"
              disabled={saving}
              onPress={() => {
                if (editor.mode !== "edit") return;
                dispatch({ type: "save" });
                void send(editor.attempt + 1, editor.draft, editor.baseHash);
              }}
            />
            <Pill
              label={m(msg("Cancel"))}
              tone="quiet"
              disabled={saving}
              onPress={() => dispatch({ type: "cancel" })}
            />
          </PillRow>
        )}
      </View>
    );
  }
  if (loaded === null) {
    return AsyncResult.isFailure(result) && !result.waiting ? (
      <Pill label={m(msg("Try again"))} onPress={() => appAtomRegistry.refresh(query)} />
    ) : null;
  }
  const { content, hash } = loaded.value;
  const text = content.trim();
  const adding = editor.mode === "adding";
  const add = async () => {
    if (line.trim() === "" || editor.mode !== "view") return;
    // Added to the text shown, against its hash: a file that moved on refuses it.
    dispatch({ type: "add", hash });
    const outcome = await send(editor.attempt + 1, withRemembered(content, line), hash);
    if (outcome === "saved") {
      setLine("");
      setField((key) => key + 1);
    } else if (outcome === "stale") {
      reportFailure(changed);
    }
  };
  return (
    <View layout={{ gap: 12 }}>
      <BodyText muted={text === ""}>{text === "" ? m(msg("Nothing yet.")) : text}</BodyText>
      {canOperate ? (
        <Pill
          label={m(msg({ context: "verb, button" })`Edit`)}
          disabled={adding}
          onPress={() => dispatch({ type: "open", content, hash })}
        />
      ) : null}
      {canOperate && props.remember === true ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <TextInput
            key={field}
            defaultValue={line}
            onBeforeTextChange={(edit) => (adding ? edit.text : edit.proposedText)}
            placeholder={m(msg("Add something to remember"))}
            onTextChanged={(change) => setLine(change.text)}
            layout={{ flex: 1, height: 48, paddingLeft: 16, paddingRight: 16, borderWidth: 1 }}
            style={{
              background: theme.inputBackground,
              cornerRadius: 14,
              borderColor: theme.inputBorder,
            }}
          />
          <Pill
            label={m(msg({ context: "verb, button" })`Add`)}
            disabled={adding || line.trim() === ""}
            onPress={() => void add()}
          />
        </View>
      ) : null}
    </View>
  );
}

const LEVELS: ReadonlyArray<AssistantReachLevel> = ["off", "read", "all"];

function Reach(props: { readonly assistant: Hosted<Assistant> }) {
  const m = useMessages();
  const { environmentId, id, name } = props.assistant;
  const query = assistantReachQuery({ environmentId, input: { id } });
  const reach = AsyncResult.getOrElse(useAtomValue(query), () => null);
  const canOperate = useCanOperate(environmentId);
  if (reach === null) return null;
  if (reach.mcpServers.length === 0) {
    return <BodyText muted>{m(msg("No connections."))}</BodyText>;
  }
  const labels = [
    m(msg({ context: "an assistant's access to a connection" })`Off`),
    m(msg("Read only")),
    m(msg({ context: "an assistant's access to a connection" })`Everything`),
  ];
  const set = async (server: string, level: AssistantReachLevel, plain: boolean) => {
    const result = await runAtomCommand(appAtomRegistry, setAssistantReach, {
      environmentId,
      input: plain
        ? { id, mcpServers: { [server]: level !== "off" } }
        : { id, connections: { [server]: level } },
    });
    appAtomRegistry.refresh(query);
    if (result._tag === "Failure") {
      reportFailure(m(msg("Couldn’t change what it can reach.")), squashAtomCommandFailure(result));
    }
  };
  return (
    <View layout={{ gap: 16 }}>
      {reach.mcpServers.map((server) => {
        // A plain server is only on or off; Patchy also has a read-only level.
        const plain = server.level === undefined;
        const choices = plain ? LEVELS.filter((level) => level !== "read") : LEVELS;
        const level = server.level ?? (server.enabled ? "all" : "off");
        return (
          <View key={server.name} layout={{ gap: 8 }}>
            <BodyText bold>{server.name === "patchy" ? "Patchy" : server.name}</BodyText>
            {canOperate ? (
              <SegmentedControl
                options={choices.map((value) => ({ value, label: labels[LEVELS.indexOf(value)]! }))}
                selected={level}
                onSelect={(value) => void set(server.name, value, plain)}
              />
            ) : (
              <BodyText muted>{labels[LEVELS.indexOf(level)]!}</BodyText>
            )}
          </View>
        );
      })}
      {reach.applied ? null : (
        <BodyText muted small>
          {m(msg("Applies to the next message."))}
        </BodyText>
      )}
      {reach.readOnlyCovers === "patchy-tools" &&
      reach.mcpServers.some(
        (server) => server.name === "patchy" && (server.level ?? "all") !== "all",
      ) ? (
        <BodyText muted small>
          {m(msg`${{ name }} can still change company data using commands on your computer.`)}
        </BodyText>
      ) : null}
    </View>
  );
}

function Schedules(props: { readonly assistant: Hosted<Assistant> }) {
  const m = useMessages();
  const { environmentId, id } = props.assistant;
  const schedules = useAtomValue(schedulesAtom).filter(
    (schedule) => schedule.environmentId === environmentId && schedule.assistantId === id,
  );
  const readable = useReadable(environmentId);
  if (schedules.length === 0) {
    if (!readable) return <BodyText muted>{m(msg("Your computer is offline."))}</BodyText>;
    return <BodyText muted>{m(msg("No schedule. It works when you ask."))}</BodyText>;
  }
  return (
    <View layout={{ gap: 20 }}>
      {schedules.map((schedule) => (
        <Schedule key={schedule.id} schedule={schedule} />
      ))}
      <ScheduleZone environmentId={environmentId} />
    </View>
  );
}

function Schedule(props: { readonly schedule: Hosted<AssistantSchedule> }) {
  const m = useMessages();
  const { schedule } = props;
  const { environmentId, id } = schedule;
  const canOperate = useCanOperate(environmentId);
  const clock = useScheduleClock(environmentId);
  const [busy, setBusy] = useState(false);
  const run = async (
    command: typeof pauseSchedule | typeof resumeSchedule | typeof runScheduleNow,
    failed: string,
  ) => {
    setBusy(true);
    const result = await runAtomCommand(appAtomRegistry, command, { environmentId, input: { id } });
    appAtomRegistry.refresh(schedulesQuery({ environmentId, input: {} }));
    setBusy(false);
    if (result._tag === "Failure") reportFailure(failed, squashAtomCommandFailure(result));
  };
  const paused = schedule.state === "paused";
  const done = schedule.state === "done";
  return (
    <View layout={{ gap: 4 }}>
      <BodyText bold>{scheduleTitle(schedule.title)}</BodyText>
      <BodyText muted>
        {done
          ? m(msg({ context: "a schedule that has finished" })`Done`)
          : paused
            ? `${m(msg({ context: "a schedule" })`Paused`)} · ${scheduleWhen(schedule.when, clock)}`
            : scheduleWhen(schedule.when, clock)}
      </BodyText>
      {canOperate && !done ? (
        <PillRow>
          <Pill
            label={m(msg("Run now"))}
            disabled={busy || (paused && schedule.check !== undefined)}
            onPress={() => void run(runScheduleNow, m(msg("Couldn’t run it now.")))}
          />
          <Pill
            label={
              paused
                ? m(msg({ context: "verb, turns a schedule back on" })`Turn on`)
                : m(msg({ context: "verb, pauses a schedule" })`Pause`)
            }
            tone="quiet"
            disabled={busy}
            onPress={() =>
              void (paused
                ? run(resumeSchedule, m(msg("Couldn’t turn it back on.")))
                : run(pauseSchedule, m(msg("Couldn’t pause it."))))
            }
          />
        </PillRow>
      ) : null}
    </View>
  );
}

const RECENT_RUNS = 8;

function RecentRuns(props: { readonly assistant: Hosted<Assistant> }) {
  const m = useMessages();
  const { assistant } = props;
  const data = AsyncResult.getOrElse(
    useAtomValue(assistantRunsAtom(assistant.environmentId, assistant.id)),
    () => null,
  );
  const { openConversation } = usePatchyNavigation();
  const runs = data?.runs.slice(0, RECENT_RUNS) ?? [];
  if (runs.length === 0) return null;
  return (
    <Section title={m(msg("Recent runs"))}>
      {runs.map((run) => (
        <View key={run.id} layout={{ gap: 2 }}>
          <Pill
            label={scheduleTitle(run.scheduleTitle)}
            detail={runResult(run, CLOCK)}
            onPress={() =>
              openConversation(
                assistant.environmentId,
                run.runThreadId,
                scheduleTitle(run.scheduleTitle),
              )
            }
          />
        </View>
      ))}
    </Section>
  );
}
