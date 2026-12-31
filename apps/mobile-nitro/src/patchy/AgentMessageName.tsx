// Who sent a message another conversation's agent wrote, above it. Without this it looks like the
// person's own. Hook: features/thread/Timeline.tsx.
import { useAtomValue } from "@effect/atom-react";
import {
  messageSenderReference,
  threadReferenceRef,
} from "@patchy-desktop/client-runtime/thread-origin";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import { msg } from "gt-i18n";
import * as Atom from "effect/reactivity/Atom";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { environmentThreadShells } from "../state/threads.ts";
import { useTheme } from "../ui/theme.ts";

const NO_SHELL = Atom.make(null);

export function AgentMessageName(props: {
  readonly environmentId: EnvironmentId;
  readonly message: Parameters<typeof messageSenderReference>[0];
}) {
  const m = useMessages();
  const theme = useTheme();
  const sender = messageSenderReference(props.message);
  const shell = useAtomValue(
    sender === null
      ? NO_SHELL
      : environmentThreadShells.threadShellAtom(threadReferenceRef(sender, props.environmentId)),
  );
  const name = shell?.title ?? sender?.title;
  return (
    <Text
      fontSize={11}
      fontWeight="medium"
      color={theme.muted}
      numberOfLines={1}
      iosRenderer="label"
      layout={{ marginRight: 4 }}
    >
      {name ? m(msg`Sent by ${{ name }}`) : m(msg("Sent by another agent"))}
    </Text>
  );
}
