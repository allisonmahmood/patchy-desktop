// New patch: names it, makes its folder on the computer (the base's projects.createNew, which Patchy
// points at the patches' folder) and opens a conversation in it. Until that computer can build, which
// is asked as this opens, it says so instead. Setting it up is done on the computer.
import { useAtomValue } from "@effect/atom-react";
import {
  type NewPatchCheck,
  newPatchView,
  patchNameIsUsable,
} from "@patchy-desktop/client-runtime/patchy/newPatch";
import {
  runAtomCommand,
  squashAtomCommandFailure,
} from "@patchy-desktop/client-runtime/state/runtime";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { type ReactNode, useEffect, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { openNewChatWithDraft } from "../navigation/rootNavigation.ts";
import { projectEnvironment, waitForProject } from "../state/projects.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { ScrollPage } from "../ui/ScrollPage.tsx";
import { useTheme } from "../ui/theme.ts";
import { dismissKeyboard } from "../ui/uikit.ts";
import { newPatchOpenAtom } from "./navigation.ts";
import { beginPatchChat } from "./newChat.ts";
import { BodyText, Pill, reportFailure } from "./parts.tsx";
import { buildingAtom, patchyHostAtom, recheckBuilding, useReadable } from "./state.ts";

const close = () => appAtomRegistry.set(newPatchOpenAtom, false);

/** Asks Patchy whether the computer can still build, with the state it had pushed by then. */
async function askPatchy(environmentId: EnvironmentId): Promise<NewPatchCheck> {
  const result = await runAtomCommand(
    appAtomRegistry,
    recheckBuilding,
    { environmentId, input: {} },
    { reportFailure: false },
  );
  return {
    building: result._tag === "Success" ? result.value : null,
    beside: appAtomRegistry.get(buildingAtom(environmentId))?.state,
  };
}

export function PatchyNewPatch() {
  const m = useMessages();
  const theme = useTheme();
  // The computer it opened on: a reconnect mustn't move a patch to another one.
  const host = useAtomValue(patchyHostAtom);
  const [environmentId] = useState(host?.environmentId ?? null);
  return (
    <ScrollPage
      lazy
      background={theme.screen}
      gap={16}
      paddingTop={32}
      paddingBottom={32}
      paddingHorizontal={28}
    >
      <Text key="title" fontSize={26} fontWeight="bold" color={theme.foreground}>
        {m(msg("New patch"))}
      </Text>
      <View key="body" layout={{ gap: 16 }}>
        {environmentId === null ? (
          <NotYet text={m(msg("Your computer is offline."))} />
        ) : (
          <OnComputer environmentId={environmentId} />
        )}
      </View>
    </ScrollPage>
  );
}

function OnComputer(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const { environmentId } = props;
  const readable = useReadable(environmentId);
  const building = useAtomValue(buildingAtom(environmentId));
  const [check, setCheck] = useState<NewPatchCheck | undefined>(undefined);
  useEffect(() => {
    void askPatchy(environmentId).then(setCheck);
  }, [environmentId]);
  if (!readable) return <NotYet text={m(msg("Your computer is offline."))} />;
  const view = newPatchView(check, building);
  if (view === "form") return <NewPatchForm environmentId={environmentId} />;
  if (view === "checking") return <NotYet text={m(msg("Checking your computer can build…"))} />;
  if (view === "failed") {
    return (
      <NotYet text={m(msg("Couldn’t check your computer can build."))}>
        <Pill
          wide
          label={m(msg("Try again"))}
          onPress={() => {
            setCheck(undefined);
            void askPatchy(environmentId).then(setCheck);
          }}
        />
      </NotYet>
    );
  }
  return (
    <NotYet
      text={
        view.state === "settingUp"
          ? m(msg("Your computer is still setting up building."))
          : view.state === "offline"
            ? m(msg("Your computer can’t reach Patchy right now."))
            : m(msg("Set up building in Patchy on your computer first."))
      }
    />
  );
}

function NotYet(props: { readonly text: string; readonly children?: ReactNode }) {
  const m = useMessages();
  return (
    <>
      <BodyText muted>{props.text}</BodyText>
      {props.children}
      <Pill wide label={m(msg("Close"))} onPress={close} />
    </>
  );
}

function NewPatchForm(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId } = props;
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const create = async () => {
    if (creating || !patchNameIsUsable(name)) return;
    dismissKeyboard();
    setCreating(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.createNew,
      { environmentId, input: { name: name.trim() } },
      { reportFailure: false },
    );
    // A conversation needs its project, which reaches this device just after.
    const project =
      result._tag === "Success"
        ? await waitForProject({ environmentId, projectId: result.value.projectId })
        : null;
    setCreating(false);
    if (project === null) {
      reportFailure(
        m(msg("Couldn’t make the patch.")),
        result._tag === "Failure" ? squashAtomCommandFailure(result) : undefined,
      );
      return;
    }
    close();
    beginPatchChat(project);
    openNewChatWithDraft();
  };
  return (
    <>
      <TextInput
        placeholder={m(msg("Name"))}
        onBeforeTextChange={(edit) => (creating ? edit.text : edit.proposedText)}
        onTextChanged={(change) => setName(change.text)}
        layout={{ height: 52, paddingLeft: 16, paddingRight: 16, borderWidth: 1 }}
        style={{
          background: theme.inputBackground,
          cornerRadius: 14,
          borderColor: theme.inputBorder,
        }}
      />
      <View layout={{ gap: 12 }}>
        <Pill
          wide
          tone="primary"
          label={creating ? m(msg("Creating…")) : m(msg({ context: "verb, button" })`Create`)}
          disabled={creating || !patchNameIsUsable(name)}
          onPress={() => void create()}
        />
        <Pill wide label={m(msg("Cancel"))} disabled={creating} onPress={close} />
      </View>
    </>
  );
}
