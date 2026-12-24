// Patchy's marks: the app's glyph, round assistant pictures, square patch icons and the count of
// what waits. Shapes and tints match the web client's PatchyMark.tsx.
import { useAtomValue } from "@effect/atom-react";
import type { Assistant, PatchyPatch } from "@patchy-desktop/contracts/patchy";
import { memo } from "react";
import { Image, Text, View } from "nitro-ui-renderer";

import { RemoteImage } from "../ui/RemoteImage.tsx";
import { useTheme } from "../ui/theme.ts";
import { svgImageLoader } from "./svgImage.ts";
import { MARK_INK, MARK_TINTS } from "./paper.ts";
import { assistantKey, assistantPictureAtom, type Hosted } from "./state.ts";

function pickForName<T>(name: string, values: ReadonlyArray<T>): T {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return values[hash % values.length]!;
}

const GLYPH = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="90 86 340 340"><rect x="114" y="110" width="286" height="286" rx="82" fill="#15130F" transform="rotate(-6 257 253) translate(22 22)"/><rect x="114" y="110" width="286" height="286" rx="82" fill="#91DD5A" stroke="#15130F" stroke-width="30" transform="rotate(-6 257 253)"/><path d="M256 180H326V250" fill="none" stroke="#15130F" stroke-width="30" stroke-linecap="round" stroke-linejoin="round" transform="rotate(-6 291 215)"/></svg>`;

export function PatchyGlyph(props: { readonly size: number }) {
  return (
    <Image
      image={svgImageLoader(GLYPH, props.size)}
      layout={{ width: props.size, height: props.size }}
    />
  );
}

// Distinctive shapes for older instances that don't offer icons.
const SHAPES = [
  "M12 0 24 12 12 24 0 12Z M12 7 7 12 12 17 17 12Z",
  "M8 1H16V8H23V16H16V23H8V16H1V8H8Z",
  "M12 1A11 11 0 1 1 12 23A11 11 0 1 1 12 1 M12 8A4 4 0 1 0 12 16A4 4 0 1 0 12 8",
  "M12 0Q14 10 24 12Q14 14 12 24Q10 14 0 12Q10 10 12 0Z",
  "M1 1H10V10H1Z M14 1H23V10H14Z M1 14H10V23H1Z M14 14H23V23H14Z",
] as const;

function patchSvg(patch: Pick<PatchyPatch, "name" | "icon">): string {
  const background = patch.icon?.background ?? pickForName(patch.name, MARK_TINTS);
  const path = patch.icon?.path ?? pickForName(patch.name, SHAPES);
  const cutout = patch.icon?.cutout
    ? `<path d="${patch.icon.cutout}" fill="none" stroke="${background}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>`
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 32 32"><rect x="-4" y="-4" width="32" height="32" fill="${background}"/><path d="${path}" fill="${MARK_INK}" fill-rule="evenodd"/>${cutout}</svg>`;
}

export const PatchMark = memo(function PatchMark(props: {
  readonly patch: Pick<PatchyPatch, "name" | "icon">;
  readonly size: number;
}) {
  const { size } = props;
  return (
    <Image
      image={svgImageLoader(patchSvg(props.patch), size)}
      layout={{ width: size, height: size, overflow: "hidden" }}
      style={{ cornerRadius: size * 0.23 }}
    />
  );
});

/** An assistant's picture, or its initial until the picture is here. */
export const AssistantMark = memo(function AssistantMark(props: {
  readonly assistant: Pick<Hosted<Assistant>, "environmentId" | "id" | "name" | "isDefault">;
  readonly size: number;
}) {
  const { assistant, size } = props;
  const picture = useAtomValue(assistantPictureAtom(assistantKey(assistant)));
  const tint = assistant.isDefault ? MARK_TINTS[0] : pickForName(assistant.id, MARK_TINTS.slice(1));
  return (
    <View
      layout={{
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1.5,
        overflow: "hidden",
      }}
      style={{ background: tint, cornerRadius: size / 2, borderColor: MARK_INK }}
    >
      {picture === null ? (
        <Text fontSize={Math.round(size * 0.44)} fontWeight="bold" color={MARK_INK}>
          {assistant.name.trim().charAt(0).toUpperCase() || "?"}
        </Text>
      ) : (
        <RemoteImage url={picture} size={size} />
      )}
    </View>
  );
});

/** A count of what waits, on the Today row. */
export function Count(props: { readonly value: number }) {
  const theme = useTheme();
  if (props.value === 0) return null;
  return (
    <View
      layout={{
        height: 24,
        minWidth: 24,
        paddingLeft: 7,
        paddingRight: 7,
        alignItems: "center",
        justifyContent: "center",
      }}
      style={{ background: theme.foreground, cornerRadius: 12 }}
    >
      <Text fontSize={13} fontWeight="bold" color={theme.screen}>
        {String(props.value)}
      </Text>
    </View>
  );
}
