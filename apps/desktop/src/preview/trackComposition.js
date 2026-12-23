(() => {
  const finish = () => {
    globalThis.__patchyDesktopPreviewComposition?.resolve();
    delete globalThis.__patchyDesktopPreviewComposition;
  };
  document.addEventListener(
    "compositionstart",
    () => {
      finish();
      globalThis.__patchyDesktopPreviewComposition = Promise.withResolvers();
    },
    true,
  );
  document.addEventListener("compositionend", finish, true);
  document.addEventListener("blur", finish, true);
})();
