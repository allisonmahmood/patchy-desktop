import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/PatchyDesktopHighlights";

/** apps/mobile's @pierre/highlights lexer (modules/patchy-desktop-highlights), compiled to C with wasm2c. */
@iOS({
  language: "c++",
  implementation: {
    include: '"HybridPatchyDesktopHighlights.hpp"',
    className: "HybridPatchyDesktopHighlights",
  },
})
@Android({
  language: "c++",
  implementation: {
    include: '"HybridPatchyDesktopHighlights.hpp"',
    className: "HybridPatchyDesktopHighlights",
  },
})
export declare class PatchyDesktopHighlights extends HybridObject {
  public constructor();

  /**
   * Lexes `source` with @pierre/highlights language `language`. Returns
   * `(endUtf16, tokenId)` uint32 pairs, where token ID 0xffffffff ends a line,
   * or undefined when the lexer could not run.
   */
  tokenize(source: string, language: number): ArrayBuffer | undefined;
}
