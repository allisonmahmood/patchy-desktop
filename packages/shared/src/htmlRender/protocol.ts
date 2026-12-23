export const HOST_CONTEXT_CHANGED_METHOD = "ui/notifications/host-context-changed";
export const OPEN_LINK_METHOD = "ui/open-link";
export const SIZE_CHANGED_METHOD = "ui/notifications/size-changed";
// Custom bridge forwards app shortcuts because focused frames otherwise capture them.
export const SHORTCUTS_METHOD = "patchy-desktop/notifications/shortcuts";
export const KEY_DOWN_METHOD = "patchy-desktop/notifications/keydown";
export const OPEN_IMAGE_METHOD = "patchy/notifications/open-image";

export const THEME_FRAGMENT_KEY = "patchy-desktop-theme";

export const CONTAIN_SCROLL_FRAGMENT_KEY = "patchy-desktop-contain-scroll";

export const INERT_LINKS_FRAGMENT_KEY = "patchy-desktop-inert-links";

export const FILE_PREVIEW_SCROLL_METHOD = "patchy/notifications/file-preview-scroll";
export const FILE_PREVIEW_RESTORE_SCROLL_METHOD = "patchy/file-preview/restore-scroll";
export const FILE_PREVIEW_SCROLL_RESTORED_METHOD =
  "patchy/notifications/file-preview-scroll-restored";
