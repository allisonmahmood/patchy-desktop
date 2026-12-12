// Patchy's glyph (a green patch with an offset shadow), the "Patchy" wordmark used in the shell, the
// small tinted square that marks each patch, and the round sticker with an initial that marks each
// assistant, so the two never mix.
import { PatchyDesktopWordmark } from "~/components/PatchyDesktopWordmark";
import { cn } from "~/lib/utils";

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

function markTint(name: string, tints: ReadonlyArray<string> = MARK_TINTS): string {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return tints[hash % tints.length]!;
}

export function PatchMark(props: { readonly name: string; readonly size?: number }) {
  const size = props.size ?? 16;
  return (
    <span
      aria-hidden="true"
      className="shrink-0 rounded-sm border-(length:--patchy-stroke) border-foreground"
      style={{ width: size, height: size, background: markTint(props.name) }}
    />
  );
}

/** An assistant's sticker: its initial on a tint; the default assistant's is yellow. */
export function AssistantMark(props: {
  readonly name: string;
  readonly id: string;
  readonly isDefault: boolean;
  readonly size?: number;
}) {
  const size = props.size ?? 20;
  return (
    <span
      aria-hidden="true"
      className="inline-grid shrink-0 place-items-center rounded-full border-(length:--patchy-stroke) border-foreground font-extrabold text-foreground"
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.46),
        background: props.isDefault ? MARK_TINTS[0] : markTint(props.id, MARK_TINTS.slice(1)),
      }}
    >
      {props.name.trim().charAt(0).toUpperCase() || "?"}
    </span>
  );
}
