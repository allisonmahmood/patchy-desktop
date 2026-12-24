// Today: what waits on the person, what ran this morning, and the tools. It fills the detail column
// on an iPad until something opens. On a phone or a narrow window it is the app's home, so it
// leads with the assistants (PatchyHome.tsx).
import { useAtomValue } from "@effect/atom-react";
import {
  morningRuns,
  nextMidnight,
  startOfDay,
  timeOfDay,
} from "@patchy-desktop/client-runtime/patchy/today";
import { workspaceConnectionStatusPresentation } from "@patchy-desktop/client-runtime/state/workspace";
import { msg, part, plural } from "gt-i18n";
import { type ReactNode, useEffect, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useScreenSize } from "../features/thread/embedWidth.ts";
import { useFormattingLocale, useMessages } from "../i18n/messages.ts";
import { onAppStateChange } from "../platform/deviceSignals.ts";
import { workspaceStateAtom } from "../state/threadList.ts";
import { Icon } from "../ui/Icon.tsx";
import { Pressable } from "../ui/Pressable.tsx";
import { useSafeArea } from "../ui/safeArea.ts";
import { useTheme } from "../ui/theme.ts";
import {
  FailedRunCard,
  MissedRunCard,
  ProposalCard,
  ReportCard,
  scheduleTitle,
  WaitingCard,
} from "./cards.tsx";
import { AssistantMark, PatchMark } from "./marks.tsx";
import { openNewPatch, usePatchyNavigation } from "./navigation.ts";
import { BodyText, Card, SectionTitle } from "./parts.tsx";
import {
  assistantKey,
  CLOCK,
  failedSchedulesAtom,
  liveAssistantsAtom,
  patchyHostAtom,
  readableComputers,
  runsSinceAtom,
  schedulesAtom,
  threadOwnerAtom,
  toolPatchesAtom,
  useDefaultAssistant,
  waitingProposalsAtom,
  waitingThreadsAtom,
} from "./state.ts";
import type { Hosted } from "./state.ts";
import type { AssistantRun } from "@patchy-desktop/contracts/patchy";

/** The day Today shows, read again at midnight and when the app comes back to the front. */
function useToday(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const read = () =>
      setNow((shown) => {
        const fresh = new Date();
        return startOfDay(fresh).getTime() === startOfDay(shown).getTime() ? shown : fresh;
      });
    const timer = setTimeout(read, nextMidnight(now).getTime() - Date.now() + 1_000);
    const stop = onAppStateChange((state) => {
      if (state === "active") read();
    });
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [now]);
  return now;
}

/**
 * Today's blocks, for a page that stacks them. `compact` shortens the date and leads with the
 * assistants, which an iPad's sidebar already lists.
 */
export function TodayContent(props: { readonly compact: boolean }) {
  const theme = useTheme();
  const locale = useFormattingLocale();
  const now = useToday();
  const heading = now.toLocaleDateString(
    locale,
    props.compact
      ? { weekday: "short", month: "short", day: "numeric" }
      : { weekday: "long", month: "long", day: "numeric" },
  );
  return (
    <View layout={{ gap: 30 }}>
      <Text fontSize={props.compact ? 30 : 34} fontWeight="bold" color={theme.foreground}>
        {heading}
      </Text>
      {props.compact ? <AssistantRow /> : <TalkToDefault />}
      <NeedsYou compact={props.compact} />
      <ThisMorning since={startOfDay(now)} />
      {props.compact ? <ToolGrid /> : null}
    </View>
  );
}

/** What to say about the computers while one can't be reached, else null. */
export function useConnectionStatus() {
  const m = useMessages();
  return workspaceConnectionStatusPresentation(useAtomValue(workspaceStateAtom), m);
}

function AssistantRow() {
  const m = useMessages();
  const theme = useTheme();
  const assistants = useAtomValue(liveAssistantsAtom);
  const { openAssistant } = usePatchyNavigation();
  if (assistants.length === 0) return null;
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 18 }}>
      {assistants.map((assistant) => (
        <Pressable
          key={assistantKey(assistant)}
          accessibilityTitle={m(msg`Talk to ${{ name: assistant.name }}`)}
          onPress={() => {
            openAssistant(assistant);
          }}
          layout={{ width: 72, alignItems: "center", gap: 8 }}
        >
          <AssistantMark assistant={assistant} size={60} />
          <Text
            fontSize={14}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="core-text"
          >
            {assistant.name}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

function NeedsYou(props: { readonly compact: boolean }) {
  const m = useMessages();
  const threads = useAtomValue(waitingThreadsAtom);
  const failed = useAtomValue(failedSchedulesAtom);
  const proposals = useAtomValue(waitingProposalsAtom);
  // An empty list means nothing while no computer answers, so the page says that instead. A phone's
  // home already does, on top.
  const answered = useAtomValue(readableComputers).length > 0;
  const { openConversation } = usePatchyNavigation();
  const quiet = threads.length + failed.length + proposals.length === 0;
  const { width } = useScreenSize();
  // The sidebar lies over the page, as an inset.
  const sides = useSafeArea("left", "right");
  const status = useConnectionStatus();
  if (quiet && !answered) {
    return props.compact || status === null ? null : <BodyText muted>{status.label}</BodyText>;
  }
  const cards = [
    ...threads.map((entry) => (
      <WaitingCard
        key={`${entry.shell.environmentId}:${entry.shell.id}:${entry.key}`}
        entry={entry}
        onOpen={(title) => openConversation(entry.shell.environmentId, entry.shell.id, title)}
      />
    )),
    ...failed.map((schedule) => (
      <FailedRunCard
        key={`${schedule.environmentId}:${schedule.lastRun.id}`}
        schedule={schedule}
        run={schedule.lastRun}
        onOpen={(threadId, title) => openConversation(schedule.environmentId, threadId, title)}
      />
    )),
  ];
  return (
    <View layout={{ gap: 14 }}>
      <SectionTitle>{m(msg("Needs you"))}</SectionTitle>
      {quiet ? <BodyText muted>{m(msg("Nothing waits on you."))}</BodyText> : null}
      {proposals.map((proposal) => (
        <ProposalCard
          key={`${proposal.environmentId}:${proposal.id}`}
          proposal={proposal}
          onOpen={() => openConversation(proposal.environmentId, proposal.threadId, "")}
        />
      ))}
      <Columns count={!props.compact && width - sides.left - sides.right >= TWO_COLUMNS ? 2 : 1}>
        {cards}
      </Columns>
    </View>
  );
}

/** On a narrower page a card in half of it has no room for what it asks. */
const TWO_COLUMNS = 760;

/** Cards side by side, each column as tall as its own cards. */
function Columns(props: { readonly count: number; readonly children: ReadonlyArray<ReactNode> }) {
  if (props.children.length === 0) return null;
  if (props.count === 1 || props.children.length === 1) {
    return <View layout={{ gap: 14 }}>{props.children}</View>;
  }
  const columns = Array.from({ length: props.count }, (_, column) =>
    props.children.filter((_card, index) => index % props.count === column),
  );
  return (
    <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 14 }}>
      {columns.map((cards, index) => (
        // The columns are fixed places; their cards carry their own keys.
        // oxlint-disable-next-line react/no-array-index-key -- a column is its position
        <View key={index} layout={{ flex: 1, gap: 14 }}>
          {cards}
        </View>
      ))}
    </View>
  );
}

/** The way into the first conversation, for someone who has never been in one. */
function TalkToDefault() {
  const m = useMessages();
  const theme = useTheme();
  const assistant = useDefaultAssistant();
  const { openConversation } = usePatchyNavigation();
  if (assistant === null || assistant.threadId === null) return null;
  const { environmentId, threadId, name } = assistant;
  return (
    <Card onPress={() => openConversation(environmentId, threadId, name)}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
        <AssistantMark assistant={assistant} size={48} />
        <Text fontSize={20} fontWeight="semibold" color={theme.foreground} layout={{ flex: 1 }}>
          {m(msg`Talk to ${{ name }}`)}
        </Text>
        <Icon name="arrow.right" size={18} color={theme.iconMuted} />
      </View>
    </Card>
  );
}

function ThisMorning(props: { readonly since: Date }) {
  const m = useMessages();
  const runs = useAtomValue(runsSinceAtom(props.since.toISOString()));
  const schedules = useAtomValue(schedulesAtom);
  const assistants = useAtomValue(liveAssistantsAtom);
  const { openConversation, openPage } = usePatchyNavigation();
  const { reports, quiet } = morningRuns(runs, props.since);
  // An archived assistant's schedules are paused and can't run, so their misses aren't offered.
  const live = new Set(assistants.map(assistantKey));
  const missed = schedules.flatMap((schedule) =>
    schedule.missed !== null && live.has(`${schedule.environmentId}:${schedule.assistantId}`)
      ? [{ schedule, missed: schedule.missed }]
      : [],
  );
  if (reports.length === 0 && quiet.length === 0 && missed.length === 0) return null;
  return (
    <View layout={{ gap: 14 }}>
      <SectionTitle>{m(msg("This morning"))}</SectionTitle>
      {reports.map((run) => (
        <ReportCard
          key={`${run.environmentId}:${run.id}`}
          run={run}
          onOpen={(title) => openConversation(run.environmentId, run.runThreadId, title)}
          onOpenTool={openPage}
        />
      ))}
      {missed.map((entry) => (
        <MissedRunCard
          key={`${entry.schedule.environmentId}:${entry.schedule.id}:${entry.missed.runId}`}
          {...entry}
        />
      ))}
      {quiet.length === 0 ? null : <QuietRuns runs={quiet} />}
    </View>
  );
}

function QuietRuns(props: { readonly runs: ReadonlyArray<Hosted<AssistantRun>> }) {
  const m = useMessages();
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const count = props.runs.length;
  return (
    <Card>
      <Pressable
        onPress={() => setOpen((shown) => !shown)}
        layout={{ minHeight: 28, flexDirection: "row", alignItems: "center", gap: 10 }}
      >
        <Icon name={open ? "chevron.down" : "chevron.right"} size={14} color={theme.iconMuted} />
        <BodyText muted>
          {m(
            msg`${plural({ count }, { one: part`${{ count }} run had nothing to say`, other: part`${{ count }} runs had nothing to say` })}`,
          )}
        </BodyText>
      </Pressable>
      {open ? props.runs.map((run) => <QuietRun key={run.id} run={run} />) : null}
    </Card>
  );
}

function QuietRun(props: { readonly run: Hosted<AssistantRun> }) {
  const { run } = props;
  const owner = useAtomValue(threadOwnerAtom(`${run.environmentId}:${run.runThreadId}`));
  return (
    <BodyText muted small>
      {[
        owner?.name,
        scheduleTitle(run.scheduleTitle),
        timeOfDay(run.finishedAt ?? run.startedAt, CLOCK),
      ]
        .filter(Boolean)
        .join(" · ")}
    </BodyText>
  );
}

function ToolGrid() {
  const m = useMessages();
  const tools = useAtomValue(toolPatchesAtom);
  const host = useAtomValue(patchyHostAtom);
  const { openPage } = usePatchyNavigation();
  if (host === null) return null;
  const { homeUrl } = host;
  return (
    <View layout={{ gap: 14 }}>
      <SectionTitle>{m(msg({ context: "company tools, a list heading" })`Tools`)}</SectionTitle>
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 18 }}>
        {tools.map((patch) => (
          <ToolTile
            key={patch.id}
            title={patch.title}
            mark={<PatchMark patch={patch} size={60} />}
            onPress={() => openPage(patch.address, patch.title)}
          />
        ))}
        {homeUrl === null ? null : (
          <ToolTile
            title={m(msg("All patches"))}
            mark={<TileSymbol name="square.grid.2x2" />}
            onPress={() => openPage(homeUrl, m(msg("All patches")))}
          />
        )}
        <ToolTile
          title={m(msg("New patch"))}
          mark={<TileSymbol name="plus" />}
          onPress={openNewPatch}
        />
      </View>
    </View>
  );
}

function TileSymbol(props: { readonly name: string }) {
  const theme = useTheme();
  return (
    <View
      layout={{
        width: 60,
        height: 60,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
      }}
      style={{ background: theme.card, cornerRadius: 14, borderColor: theme.border }}
    >
      <Icon name={props.name} size={24} color={theme.iconMuted} />
    </View>
  );
}

function ToolTile(props: {
  readonly title: string;
  readonly mark: ReactNode;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable onPress={props.onPress} layout={{ width: 84, alignItems: "center", gap: 8 }}>
      {props.mark}
      <Text
        fontSize={14}
        fontWeight="medium"
        color={theme.foreground}
        textAlign="center"
        numberOfLines={2}
      >
        {props.title}
      </Text>
    </Pressable>
  );
}
