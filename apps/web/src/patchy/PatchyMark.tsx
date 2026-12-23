// Patchy's glyph and wordmark, square patch icons and round assistant pictures.
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type { PatchyPatch } from "@patchy-desktop/contracts/patchy";
import { PatchyDesktopWordmark } from "~/components/PatchyDesktopWordmark";
import { cn } from "~/lib/utils";

import { useAssistantPicture } from "./patchyAssistants";

export function PatchyGlyph(props: { readonly className?: string | undefined }) {
  return <PatchyDesktopWordmark aria-hidden="true" className={props.className} />;
}

export function PatchyWordmark(props: { readonly className?: string | undefined }) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5", props.className)}>
      <PatchyGlyph className="size-[18px] shrink-0" />
      <span className="truncate text-(length:--patchy-wordmark) font-extrabold tracking-tight text-foreground">
        Patchy
      </span>
    </span>
  );
}

const MARK_TINTS = ["var(--patchy-yellow)", "#cdeebb", "#cfe4ff", "#f6d3e4"] as const;

function pickForName(name: string, values: ReadonlyArray<string>): string {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return values[hash % values.length]!;
}

// A small set of distinctive shapes for older instances that don't offer icons.
const SHAPES = [
  "M12 0 24 12 12 24 0 12Z M12 7 7 12 12 17 17 12Z",
  "M8 1H16V8H23V16H16V23H8V16H1V8H8Z",
  "M12 1A11 11 0 1 1 12 23A11 11 0 1 1 12 1 M12 8A4 4 0 1 0 12 16A4 4 0 1 0 12 8",
  "M12 0Q14 10 24 12Q14 14 12 24Q10 14 0 12Q10 10 12 0Z",
  "M1 1H10V10H1Z M14 1H23V10H14Z M1 14H10V23H1Z M14 14H23V23H14Z",
] as const;

export function PatchMark(props: {
  readonly patch: Pick<PatchyPatch, "name" | "icon">;
  readonly size?: number;
}) {
  const { name, icon } = props.patch;
  const size = props.size ?? 16;
  const background = icon?.background ?? pickForName(name, MARK_TINTS);
  return (
    <span
      aria-hidden="true"
      className="inline-grid shrink-0 overflow-hidden rounded-(--patchy-icon-radius) ring-1 ring-foreground/20 dark:ring-0"
      style={{ width: size, height: size }}
    >
      <svg className="size-full" viewBox="-4 -4 32 32">
        <rect x={-4} y={-4} width={32} height={32} fill={background} />
        <path
          d={icon?.path ?? pickForName(name, SHAPES)}
          fill="var(--patchy-icon-ink)"
          fillRule="evenodd"
        />
        {icon?.cutout ? (
          <path
            d={icon.cutout}
            fill="none"
            stroke={background}
            strokeWidth={2.4}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}
      </svg>
    </span>
  );
}

interface AssistantMarkProps {
  readonly name: string;
  readonly id: string;
  readonly isDefault: boolean;
  readonly size?: number;
}

export function AssistantMark(
  props: AssistantMarkProps & { readonly environmentId: EnvironmentId | null },
) {
  const src = useAssistantPicture(props.environmentId, props.id);
  return <AssistantSticker {...props} src={src} />;
}

/** Keep the initial visible until the picture decodes, or if its host is unavailable. */
export function AssistantSticker(props: AssistantMarkProps & { readonly src: string | null }) {
  const size = props.size ?? 20;
  const tint = props.isDefault ? MARK_TINTS[0] : pickForName(props.id, MARK_TINTS.slice(1));
  const { src } = props;
  return (
    <span
      aria-hidden="true"
      className="relative inline-grid shrink-0 place-items-center overflow-hidden rounded-full border-(length:--patchy-stroke) border-foreground font-extrabold text-foreground"
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.46),
        background: tint,
      }}
    >
      {props.name.trim().charAt(0).toUpperCase() || "?"}
      {src ? (
        <img
          alt=""
          draggable={false}
          src={src}
          className="absolute inset-0 size-full object-cover opacity-0"
          style={{ background: tint }}
          onError={(event) => {
            event.currentTarget.style.opacity = "0";
          }}
          onLoad={(event) => {
            event.currentTarget.style.opacity = "1";
          }}
        />
      ) : null}
    </span>
  );
}
