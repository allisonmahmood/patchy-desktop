// The first screen on a new device: connect it to Patchy on a computer, by the QR code or link its
// Sharing & access page makes. Hooks: features/connection/WelcomeCoordinator.tsx shows it in place
// of the base's welcome; navigation/rootNavigation.ts hands it a pairing link that opened the app.
import { useAtomValue } from "@effect/atom-react";
import {
  runAtomCommand,
  squashAtomCommandFailure,
} from "@patchy-desktop/client-runtime/state/runtime";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Platform } from "nitro-ui-core";
import { Text, TextInput, View } from "nitro-ui-renderer";

import {
  buildPairingUrl,
  extractPairingUrlFromQrPayload,
  parsePairingUrl,
} from "../features/settings/pairing.ts";
import { useMessages } from "../i18n/messages.ts";
import { patchyDesktopPlatform } from "../platform/native.ts";
import { connectPairingUrl } from "../state/environments.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { useIOSChromePosture } from "../ui/chromePosture.ts";
import { cameraPermission, QrScanner, requestCameraPermission } from "../ui/QrScanner.tsx";
import { ScrollPage } from "../ui/ScrollPage.tsx";
import { useTheme } from "../ui/theme.ts";
import { dismissKeyboard, showAlert } from "../ui/uikit.ts";
import { useBottomInset } from "../ui/bottomInsets.ts";
import { useSafeArea } from "../ui/safeArea.ts";
import { PatchyGlyph } from "./marks.tsx";
import { connectOpenAtom, pairingLinkAtom } from "./pairingLink.ts";
import { BodyText, Pill } from "./parts.tsx";

type Problem = "notALink" | "notACode" | "expired" | "unreachable";

interface Pairing {
  readonly link: string;
  /** The computer as the person can check it: its host, and its port unless it is the usual one. */
  readonly computer: string;
}

/** What a pairing link or a code's text would connect to, or null when it isn't one. */
function readPairing(text: string): Pairing | null {
  if (text.trim() === "") return null;
  const { host, code } = parsePairingUrl(extractPairingUrlFromQrPayload(text));
  if (code === "") return null;
  try {
    const url = new URL(host);
    return /^https?:$/.test(url.protocol) && url.host !== ""
      ? { link: buildPairingUrl(host, code), computer: url.host }
      : null;
  } catch {
    return null;
  }
}

/** What a failed pairing means for the person: a used-up link, or a computer out of reach. */
function pairingProblem(error: unknown): Problem {
  const reason =
    typeof error === "object" && error !== null && "reason" in error ? error.reason : undefined;
  return reason === "authentication" || reason === "permission" ? "expired" : "unreachable";
}

export function PatchyConnect() {
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("top");
  const bottom = useBottomInset();
  const pad = useIOSChromePosture() === "pad";
  // A link that opened the app, or a scanned code, asks first: neither showed where it leads. The
  // page asks it, not an alert, which a link that starts the app would come too early for.
  const linked = useAtomValue(pairingLinkAtom);
  const asking = linked === null ? null : readPairing(linked);
  const setLinked = (text: string | null) => appAtomRegistry.set(pairingLinkAtom, text);
  const [scanning, setScanning] = useState(false);
  const [link, setLink] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [failed, setProblem] = useState<Problem | null>(null);
  const problem = linked !== null && asking === null ? "notALink" : failed;

  const connect = async (pairing: Pairing | null) => {
    if (pairing === null) {
      setProblem("notALink");
      return;
    }
    dismissKeyboard();
    setProblem(null);
    setConnecting(true);
    const result = await runAtomCommand(appAtomRegistry, connectPairingUrl, pairing.link, {
      reportFailure: false,
    });
    setConnecting(false);
    if (result._tag === "Success") {
      setLinked(null);
      appAtomRegistry.set(connectOpenAtom, false);
      return;
    }
    const why = pairingProblem(squashAtomCommandFailure(result));
    setProblem(why);
    // A computer out of reach may answer the same link next time; a used-up link never will.
    if (why === "expired") setLinked(null);
  };

  const scan = async () => {
    setLinked(null);
    if (await requestCameraPermission()) {
      setProblem(null);
      setScanning(true);
      return;
    }
    if (cameraPermission() === "undetermined") return;
    const choice = await showAlert(
      m(msg("Camera access needed")),
      m(msg("Allow camera access in Settings or paste the pairing link.")),
      [{ title: m(msg("Cancel")), style: "cancel" }, { title: m(msg("Open Settings")) }],
    );
    if (choice === 1) patchyDesktopPlatform().openAppSettings();
  };

  return (
    <ScrollPage
      lazy
      background={theme.screen}
      paddingTop={insets.top + 40}
      paddingBottom={bottom + 40}
    >
      <View key="connect" layout={{ alignItems: "center", paddingLeft: 24, paddingRight: 24 }}>
        <View layout={{ width: "100%", maxWidth: 520, gap: 20 }}>
          <PatchyGlyph size={72} />
          {asking === null ? (
            <>
              <Text fontSize={34} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
                {m(msg("Connect your computer"))}
              </Text>
              <BodyText>
                {Platform.OS === "android"
                  ? m(msg("Connect your computer and this device to Tailscale."))
                  : pad
                    ? m(msg("Connect your computer and this iPad to Tailscale."))
                    : m(msg("Connect your computer and this iPhone to Tailscale."))}
              </BodyText>
              <BodyText>
                {m(
                  msg(
                    "On your computer, open Patchy and go to Settings › Sharing & access. Under Authorized clients, choose Create link, then Share.",
                  ),
                )}
              </BodyText>
              {scanning ? (
                <View
                  layout={{ height: 320, overflow: "hidden" }}
                  style={{ cornerRadius: 20, background: "#000000" }}
                >
                  <QrScanner
                    active={!connecting}
                    layout={{ flex: 1 }}
                    onScan={(data) => {
                      setScanning(false);
                      if (readPairing(data) === null) setProblem("notACode");
                      else setLinked(data);
                    }}
                  />
                </View>
              ) : (
                <Pill
                  label={problem === "notACode" ? m(msg("Scan again")) : m(msg("Scan QR code"))}
                  icon="qrcode.viewfinder"
                  tone="primary"
                  wide
                  disabled={connecting}
                  onPress={() => void scan()}
                />
              )}
              <TextInput
                placeholder={m(msg("Paste pairing link"))}
                onTextChanged={(change) => setLink(change.text)}
                layout={{ height: 52, paddingLeft: 16, paddingRight: 16, borderWidth: 1 }}
                style={{
                  background: theme.inputBackground,
                  cornerRadius: 14,
                  borderColor: theme.inputBorder,
                }}
              />
              <Pill
                label={
                  connecting ? m(msg("Connecting…")) : m(msg({ context: "verb, button" })`Connect`)
                }
                wide
                disabled={connecting || link.trim() === ""}
                onPress={() => {
                  setLinked(null);
                  void connect(readPairing(link));
                }}
              />
            </>
          ) : (
            <>
              <Text fontSize={22} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
                {m(msg`Connect to ${{ computer: asking.computer }}?`)}
              </Text>
              <Pill
                label={
                  connecting ? m(msg("Connecting…")) : m(msg({ context: "verb, button" })`Connect`)
                }
                tone="primary"
                wide
                disabled={connecting}
                onPress={() => void connect(asking)}
              />
              <Pill
                label={m(msg("Cancel"))}
                wide
                disabled={connecting}
                onPress={() => {
                  setProblem(null);
                  setLinked(null);
                  appAtomRegistry.set(connectOpenAtom, false);
                }}
              />
            </>
          )}
          {problem === null ? null : <ProblemNote problem={problem} />}
        </View>
      </View>
    </ScrollPage>
  );
}

function ProblemNote(props: { readonly problem: Problem }) {
  const m = useMessages();
  switch (props.problem) {
    case "notALink":
      return <BodyText>{m(msg("This isn’t a Patchy pairing link."))}</BodyText>;
    case "notACode":
      return <BodyText>{m(msg("This isn’t a Patchy QR code."))}</BodyText>;
    case "expired":
      return (
        <BodyText>
          {m(msg("This link no longer works. Create a new one on your computer."))}
        </BodyText>
      );
    case "unreachable":
      return (
        <View layout={{ gap: 4 }}>
          <BodyText bold>{m(msg("Can’t reach your computer"))}</BodyText>
          <BodyText>
            {m(
              msg(
                "Make sure Patchy is open on your computer and both devices are connected to Tailscale.",
              ),
            )}
          </BodyText>
        </View>
      );
  }
}
