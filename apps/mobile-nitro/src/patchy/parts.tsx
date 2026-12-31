// The pieces Patchy's cards are made of, sized for fingers.
import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow } from "../i18n/messages.ts";
import { showAlert } from "../ui/uikit.ts";
import { Icon } from "../ui/Icon.tsx";
import { Pressable } from "../ui/Pressable.tsx";
import { useTheme } from "../ui/theme.ts";
import { ATTENTION, MARK_INK } from "./paper.ts";

/**
 * A card. `waiting` is a proposal that waits for a decision, the one card that casts Patchy's ink
 * shadow; `report` carries the amber edge.
 */
export function Card(props: {
  readonly children: ReactNode;
  readonly tone?: "plain" | "waiting" | "report";
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const waiting = props.tone === "waiting";
  const card = (
    <View
      layout={{
        gap: 10,
        paddingTop: 16,
        paddingBottom: 16,
        paddingLeft: 18,
        paddingRight: 18,
        borderWidth: waiting ? 1.5 : 1,
      }}
      style={{
        background: theme.card,
        cornerRadius: 18,
        borderColor: waiting ? theme.foreground : theme.border,
      }}
    >
      {props.children}
    </View>
  );
  if (waiting) {
    return (
      <View
        style={{ background: theme.appearance === "dark" ? "#3a3a3a" : MARK_INK, cornerRadius: 19 }}
      >
        <View layout={{ marginRight: 3, marginBottom: 3 }}>{card}</View>
      </View>
    );
  }
  const body =
    props.tone === "report" ? (
      <View style={{ background: ATTENTION, cornerRadius: 18 }}>
        <View layout={{ marginLeft: 4 }}>{card}</View>
      </View>
    ) : (
      card
    );
  return props.onPress === undefined ? body : <Pressable onPress={props.onPress}>{body}</Pressable>;
}

type PillTone = "primary" | "outline" | "quiet";

/** A 44 pt button that wraps with its neighbors. */
export function Pill(props: {
  readonly label: string;
  readonly detail?: string | null;
  readonly onPress: () => void;
  readonly tone?: PillTone;
  readonly icon?: string;
  readonly disabled?: boolean;
  /** Fills its column, for a page's one main action. */
  readonly wide?: boolean;
  readonly accessibilityTitle?: string;
}) {
  const theme = useTheme();
  const tone = props.tone ?? "outline";
  const color = tone === "primary" ? theme.primaryForeground : theme.foreground;
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled === true}
      {...(props.accessibilityTitle === undefined
        ? {}
        : { accessibilityTitle: props.accessibilityTitle })}
      layout={{
        minHeight: props.wide === true ? 52 : 44,
        flexShrink: 1,
        alignSelf: props.wide === true ? "stretch" : "flex-start",
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        paddingLeft: tone === "quiet" ? 12 : 18,
        paddingRight: tone === "quiet" ? 12 : 18,
        paddingTop: 8,
        paddingBottom: 8,
        borderWidth: tone === "outline" ? 1 : 0,
      }}
      style={{
        cornerRadius: 14,
        ...(tone === "primary" ? { background: theme.primary } : {}),
        ...(tone === "outline" ? { background: theme.card, borderColor: theme.border } : {}),
        opacity: props.disabled === true ? 0.45 : 1,
      }}
    >
      {props.icon === undefined ? null : <Icon name={props.icon} size={15} color={color} />}
      <View layout={{ flexShrink: 1 }}>
        <Text fontSize={16} fontWeight="semibold" color={color} numberOfLines={0}>
          {props.label}
        </Text>
        {props.detail ? (
          <Text fontSize={14} color={theme.muted} numberOfLines={0}>
            {props.detail}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

export function PillRow(props: { readonly children: ReactNode }) {
  return (
    <View
      layout={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 10,
        marginTop: 4,
      }}
    >
      {props.children}
    </View>
  );
}

/** A 44 pt target that shows only an icon. */
export function IconButton(props: {
  readonly icon: string;
  readonly label: string;
  readonly onPress: () => void;
  readonly size?: number;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityTitle={props.label}
      layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
    >
      <Icon name={props.icon} size={props.size ?? 19} color={theme.icon} />
    </Pressable>
  );
}

export function BodyText(props: {
  readonly children: string;
  readonly muted?: boolean;
  readonly small?: boolean;
  readonly bold?: boolean;
}) {
  const theme = useTheme();
  return (
    <Text
      fontSize={props.small === true ? 15 : 17}
      lineHeight={props.small === true ? 21 : 24}
      fontWeight={props.bold === true ? "semibold" : "regular"}
      color={props.muted === true ? theme.muted : theme.foreground}
      numberOfLines={0}
    >
      {props.children}
    </Text>
  );
}

export function SectionTitle(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={21} fontWeight="bold" color={theme.foreground}>
      {props.children}
    </Text>
  );
}

export function SidebarNote(props: { readonly children: string }) {
  return (
    <View layout={{ paddingLeft: 12, paddingRight: 12, paddingBottom: 6 }}>
      <BodyText muted small>
        {props.children}
      </BodyText>
    </View>
  );
}

export const SIDEBAR_ROW = 50;

export function SidebarRow(props: {
  readonly title: string;
  readonly icon?: ReactNode;
  readonly accessory?: ReactNode;
  readonly selected?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const selected = props.selected === true;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        minHeight: SIDEBAR_ROW,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingLeft: 12,
        paddingRight: 12,
      }}
      style={selected ? { background: theme.threadSelected, cornerRadius: 14 } : undefined}
    >
      {props.icon === undefined ? null : (
        <View layout={{ width: 32, alignItems: "center" }}>{props.icon}</View>
      )}
      <Text
        fontSize={17}
        fontWeight={selected ? "semibold" : "regular"}
        color={selected ? theme.threadSelectedForeground : theme.drawerForeground}
        numberOfLines={1}
        iosRenderer="core-text"
        layout={{ flex: 1 }}
      >
        {props.title}
      </Text>
      {props.accessory}
    </Pressable>
  );
}

/** Says what went wrong with something the person just pressed. */
export function reportFailure(title: string, error?: unknown): void {
  void showAlert(title, error instanceof Error ? error.message : "", [{ title: mNow("OK") }]);
}
