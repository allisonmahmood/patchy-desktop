set(PATCHY_DESKTOP_REPO_ROOT "${CMAKE_CURRENT_LIST_DIR}/../../../../..")
set(PATCHY_DESKTOP_GHOSTTY_JNILIBS "${PATCHY_DESKTOP_REPO_ROOT}/apps/mobile/modules/patchy-desktop-terminal/android/src/main/jniLibs")

add_library(patchy-desktop-ghostty-vt SHARED IMPORTED)
set_target_properties(
  patchy-desktop-ghostty-vt
  PROPERTIES IMPORTED_LOCATION "${PATCHY_DESKTOP_GHOSTTY_JNILIBS}/${ANDROID_ABI}/libghostty-vt.so"
)

target_include_directories(
  PatchyDesktopTerminal
  PRIVATE "${PATCHY_DESKTOP_REPO_ROOT}/native/libghostty-vt/include"
)

target_link_libraries(PatchyDesktopTerminal patchy-desktop-ghostty-vt log)

# PatchyDesktopTerminal is linked into NitroUIRuntime as a STATIC archive without --whole-archive,
# so lld drops PatchyDesktopTerminalJni.cpp.o because its Java_* JNI exports are only resolved via dlsym.
target_sources(
  NitroUIRuntime
  PRIVATE "${CMAKE_CURRENT_LIST_DIR}/src/main/cpp/PatchyDesktopTerminalJni.cpp"
)
target_include_directories(
  NitroUIRuntime
  PRIVATE "${PATCHY_DESKTOP_REPO_ROOT}/native/libghostty-vt/include"
)
target_link_libraries(NitroUIRuntime PRIVATE patchy-desktop-ghostty-vt log)
