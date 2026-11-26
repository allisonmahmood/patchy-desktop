// Patchy's glyph (a green patch with an offset shadow), the "Patchy" wordmark used in the shell, and
// the small tinted square that marks each patch in the sidebar and the command palette.
import { cn } from "~/lib/utils";

export function PatchyGlyph(props: { readonly className?: string | undefined }) {
  return (
    <svg
      aria-hidden="true"
      className={props.className}
      viewBox="90 86 340 340"
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect
        x="114"
        y="110"
        width="286"
        height="286"
        rx="82"
        fill="#15130F"
        transform="rotate(-6 257 253) translate(22 22)"
      />
      <rect
        x="114"
        y="110"
        width="286"
        height="286"
        rx="82"
        fill="#91DD5A"
        stroke="#15130F"
        strokeWidth="30"
        transform="rotate(-6 257 253)"
      />
      <path
        d="M256 180H326V250"
        fill="none"
        stroke="#15130F"
        strokeWidth="30"
        strokeLinecap="round"
        strokeLinejoin="round"
        transform="rotate(-6 291 215)"
      />
    </svg>
  );
}

export function PatchyWordmark(props: { readonly className?: string | undefined }) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5", props.className)}>
      <PatchyGlyph className="size-[18px] shrink-0" />
      <span className="truncate text-[15px] font-extrabold tracking-tight text-foreground">
        Patchy
      </span>
    </span>
  );
}

const MARK_TINTS = ["#ffd76e", "#cdeebb", "#cfe4ff", "#f6d3e4"] as const;

function markTint(name: string): string {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return MARK_TINTS[hash % MARK_TINTS.length]!;
}

export function PatchMark(props: { readonly name: string }) {
  return (
    <span
      aria-hidden="true"
      className="size-4 shrink-0 rounded-[4px] border-[1.5px] border-foreground"
      style={{ background: markTint(props.name) }}
    />
  );
}
