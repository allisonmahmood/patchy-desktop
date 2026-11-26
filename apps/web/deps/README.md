The Words tarball is a prebuilt fork of [pierrecomputer/pierre](https://github.com/pierrecomputer/pierre)'s `@pierre/words`. The fork metadata file inside it records the source commit and the base it forked from. The fork adds opt-in options, all off by default so default output stays byte-identical to the original:

- `singleTilde: false`: only `~~` strikes.
- `windowsPaths`: backslashes in Windows drive paths stay.
- `codeMeta`: code fence info after the language becomes `data-meta`.
- `sourcePositions`: `data-sourcepos` byte ranges on list items, links, images, code blocks, math and directives.
- `directives`: the named remark-directive text and leaf directives.
- `escapeHtml`: raw HTML renders as escaped text.
- `leadingWhitespace`: spaces typed at the start of paragraph lines show, in `data-leading-whitespace` spans.
- `texDelimiters`: with `math`, `\(…\)` and `\[…\]` are math, as Patchy's llm-math reads them.
- `autolinkBoundaries`: end ASCII bare URLs before CJK/Arabic punctuation and keep trailing `_`/`~` when not closing emphasis.

To replace it, build a new tarball from the fork's source, name it with the first eight characters of its source commit, update the path in `apps/web/package.json`, and run `pnpm install`.

Change it through the fork, never with a pnpm patch: the next tarball would drop the patch without a trace.
