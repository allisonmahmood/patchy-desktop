set(PatchyDesktopH_LEXER "${CMAKE_CURRENT_LIST_DIR}/../lexer")

add_library(PatchyDesktopHighlightsLexer STATIC
  "${PatchyDesktopH_LEXER}/pd_highlights.c"
  "${PatchyDesktopH_LEXER}/Vendor/highlights/highlights.c"
  "${PatchyDesktopH_LEXER}/Vendor/wasm2c/wasm-rt-impl.c"
  "${PatchyDesktopH_LEXER}/Vendor/wasm2c/wasm-rt-mem-impl.c"
)

set_target_properties(PatchyDesktopHighlightsLexer PROPERTIES
  C_STANDARD 99
  C_EXTENSIONS ON
)

target_include_directories(PatchyDesktopHighlightsLexer
  PUBLIC "${PatchyDesktopH_LEXER}/include"
  PRIVATE
    "${PatchyDesktopH_LEXER}"
    "${PatchyDesktopH_LEXER}/Vendor"
    "${PatchyDesktopH_LEXER}/Vendor/highlights"
    "${PatchyDesktopH_LEXER}/Vendor/wasm2c"
)

# Plain malloc memory with explicit bounds checks: no guard-page signal handlers competing with ART.
target_compile_definitions(PatchyDesktopHighlightsLexer PRIVATE
  WASM_RT_USE_MMAP=0
  WASM_RT_MEMCHECK_BOUNDS_CHECK=1
  WASM_RT_SKIP_SIGNAL_RECOVERY=1
)

# Generated lexers are several times slower unoptimized, so Debug builds use -O2 too.
target_compile_options(PatchyDesktopHighlightsLexer PRIVATE -O2)

target_link_libraries(PatchyDesktopHighlights PatchyDesktopHighlightsLexer)
