import { describe, expect, it } from "vite-plus/test";

import { splitForMiddleTruncate } from "./middle-truncate";

describe("splitForMiddleTruncate", () => {
  it("keeps a short last path segment whole", () => {
    expect(splitForMiddleTruncate("feature/ui-polish")).toEqual({
      head: "feature/",
      tail: "ui-polish",
    });
  });

  it("starts a long segment's tail on a word, not mid-word", () => {
    expect(splitForMiddleTruncate("patchy-desktop/clone-repo-to-other-machine")?.tail).toBe(
      "machine",
    );
    expect(splitForMiddleTruncate("patchy-desktop/investigate-release-build-times")?.tail).toBe(
      "times",
    );
  });

  it("falls back to an earlier word when the last one is too short", () => {
    expect(splitForMiddleTruncate("patchy-desktop/compare-long-featurenames-ab")?.tail).toBe(
      "featurenames-ab",
    );
  });

  it("keeps the fixed tail when no word break is near", () => {
    expect(splitForMiddleTruncate("patchy-desktop/abcdefghijklmnopqrstuvwxyz")?.tail).toBe(
      "qrstuvwxyz",
    );
  });

  it("respects an explicit tail length", () => {
    expect(splitForMiddleTruncate("patchy-desktop/clone-repo-to-other-machine", 6)?.tail).toBe(
      "achine",
    );
  });

  it("keeps combining marks with their base letter", () => {
    expect(
      splitForMiddleTruncate("patchy-desktop/abcdefghijklmnopqrstuvwxye\u0301abcdefghi")?.tail,
    ).toBe("e\u0301abcdefghi");
    expect(splitForMiddleTruncate("patchy-desktop/परीक्षणशाखानयापेजबदलावक")?.tail).toBe("यापेजबदलावक");
  });
});
