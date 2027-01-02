import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/PatchyPage";

export interface PatchyPageNavigation {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
}

export interface PatchyPageError {
  description: string;
  /** The device has no internet connection, as far as the system knows. */
  offline: boolean;
}

/**
 * A page on Patchy: a tool, All patches or the sign-in. Every view shares the app's own cookie
 * store, which outlives it, so signing in once signs in every page. A link to another site opens in
 * the browser.
 */
@iOS({ language: "swift", implementation: { className: "HybridPatchyPage" } })
@Android({ language: "kotlin", implementation: { className: "HybridPatchyPage" } })
export declare class PatchyPage extends View {
  public constructor();
  /** The Patchy the page belongs to. Nothing outside it and its sign-in loads. */
  instance: string;
  url: string;
  /** Shown until the page first paints, as #RRGGBB. */
  background: string;

  reload(): void;
  goBack(): void;

  setOnNavigation(listener?: (navigation: PatchyPageNavigation) => void): void;
  setOnError(listener?: (error: PatchyPageError) => void): void;
}
