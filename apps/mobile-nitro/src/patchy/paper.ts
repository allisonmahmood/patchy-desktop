// Patchy's light palette (paper, ink, yellow selection) over the base app's default light theme, as
// the web client's patchy.css does. Dark mode and themes the person picks are untouched.
// Hook: ui/theme.ts, where a theme is built.
import {
  DEFAULT_MOBILE_THEME_ID,
  type MobileThemeAppearance,
  type MobileThemeVariables,
} from "@patchy-desktop/shared/mobileTheme";

const PAPER = "#fffdf4";
const INK = "#12110f";
const SOFT = "#f6f4eb";
const LINE = "#d9d7cf";
const MUTED = "#5e5950";
const YELLOW = "#ffeec4";

const LIGHT: Partial<Record<keyof MobileThemeVariables, string>> = {
  "--color-screen": PAPER,
  "--color-sheet": PAPER,
  "--color-sheet-solid": PAPER,
  "--color-thread-canvas": PAPER,
  "--color-status-bar": PAPER,
  "--color-header": "rgba(255, 253, 244, 0.97)",
  "--color-header-foreground": INK,
  "--color-drawer": PAPER,
  "--color-drawer-foreground": INK,
  "--color-drawer-foreground-muted": MUTED,
  "--color-drawer-border": "#e7e5dd",
  "--color-thread-selected": YELLOW,
  "--color-thread-selected-foreground": INK,
  "--color-thread-selected-foreground-muted": MUTED,
  "--color-row-hover": SOFT,
  "--color-card": "#fffefa",
  "--color-card-alt": "#fffefa",
  "--color-grouped-card": SOFT,
  "--color-composer-panel": "rgba(255, 253, 244, 0.88)",
  "--color-composer-surface": "rgba(255, 254, 250, 0.96)",
  "--color-composer-border": LINE,
  "--color-foreground": INK,
  "--color-foreground-secondary": MUTED,
  "--color-foreground-muted": MUTED,
  "--color-foreground-tertiary": MUTED,
  "--color-placeholder": MUTED,
  "--color-border": LINE,
  "--color-border-subtle": "#e7e5dd",
  "--color-separator": "#e7e5dd",
  "--color-subtle": SOFT,
  "--color-subtle-strong": SOFT,
  "--color-secondary": SOFT,
  "--color-secondary-foreground": INK,
  "--color-secondary-border": LINE,
  "--color-input": "#fffefa",
  "--color-input-border": LINE,
  "--color-icon": INK,
  "--color-icon-muted": MUTED,
  "--color-icon-subtle": MUTED,
  "--color-primary": INK,
  "--color-primary-foreground": PAPER,
  "--color-prominent-action": INK,
  "--color-prominent-action-foreground": PAPER,
  "--color-user-bubble": SOFT,
  "--color-user-bubble-foreground": INK,
  "--color-md-body": INK,
  "--color-md-strong": INK,
  "--color-md-code-bg": "#fffefa",
  "--color-md-blockquote-bg": SOFT,
  "--color-md-blockquote-border": LINE,
  "--color-md-hr": LINE,
};

export function patchyPaper(
  themeId: string,
  appearance: MobileThemeAppearance,
  variables: MobileThemeVariables,
): MobileThemeVariables {
  return themeId === DEFAULT_MOBILE_THEME_ID && appearance === "light"
    ? { ...variables, ...LIGHT }
    : variables;
}

/** Colors of the marks and cards, the same in either theme. */
export const MARK_INK = "#12110f";
export const ATTENTION = "#ffbf35";
export const MARK_TINTS = ["#ffd76e", "#cdeebb", "#cfe4ff", "#f6d3e4"] as const;
