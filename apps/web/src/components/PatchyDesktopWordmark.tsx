import type { SVGProps } from "react";

import { PatchyGlyph } from "~/patchy/PatchyMark";

// Patchy: every place the base app shows its wordmark shows Patchy's glyph instead.
export function PatchyDesktopWordmark(props: SVGProps<SVGSVGElement>) {
  return <PatchyGlyph className={props.className} />;
}
