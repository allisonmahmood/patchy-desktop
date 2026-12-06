import { describe, expect, it } from "vite-plus/test";
import { restorePastedMarkdownLinks } from "./markdown-clipboard";

describe("restoring pasted Markdown links", () => {
  it.each([
    {
      case: "repeated labels with distinct destinations",
      plain: "Guide: Guide, Guide.",
      html: '<p>Guide: <a href="https://example.com/start">Guide</a>, <a href="https://example.com/end">Guide</a>.</p>',
      expected: "Guide: [Guide](https://example.com/start), [Guide](https://example.com/end).",
    },
    {
      case: "nested labels, punctuation and native clipboard line breaks",
      plain: "First line\n\nRead [the guide] & notes",
      html: '<p>First line</p><p>Read <a href="https://example.com/guide(part)?a=1&amp;b=2"><strong>[the guide]</strong></a> &amp; notes</p>',
      expected:
        "First line\n\nRead [\\[the guide\\]](https://example.com/guide\\(part\\)?a=1&amp;b=2) & notes",
    },
    {
      case: "linked identifiers inside code samples as code",
      plain: "pub fn new(v: Vec<u8>) -> Self",
      html: '<pre><code>pub fn new(v: <a href="https://doc.rust-lang.org/std/vec/struct.Vec.html">Vec</a>&lt;<a href="https://doc.rust-lang.org/std/primitive.u8.html">u8</a>&gt;) -&gt; Self</code></pre>',
      expected: "pub fn new(v: Vec<u8>) -> Self",
    },
    {
      case: "bare web addresses that URL normalization rewrites",
      plain:
        "See https://hosted.invalid, https://de.wikipedia.org/wiki/Straße, https://hosted.invalid/docs, https://hosted.invalid:443/docs, http://hosted.invalid:80/docs, https://hosted.invalid?q=1, and https://hosted.invalid#top.",
      html: '<p>See <a href="https://hosted.invalid/">https://hosted.invalid</a>, <a href="https://de.wikipedia.org/wiki/Stra%C3%9Fe">https://de.wikipedia.org/wiki/Straße</a>, <a href="https://hosted.invalid/docs">https://hosted.invalid/docs</a>, <a href="https://hosted.invalid/docs">https://hosted.invalid:443/docs</a>, <a href="http://hosted.invalid/docs">http://hosted.invalid:80/docs</a>, <a href="https://hosted.invalid/?q=1">https://hosted.invalid?q=1</a>, and <a href="https://hosted.invalid/#top">https://hosted.invalid#top</a>.</p>',
      expected:
        "See https://hosted.invalid, https://de.wikipedia.org/wiki/Straße, https://hosted.invalid/docs, https://hosted.invalid:443/docs, http://hosted.invalid:80/docs, https://hosted.invalid?q=1, and https://hosted.invalid#top.",
    },
  ])("keeps $case", ({ plain, html, expected }) => {
    expect(restorePastedMarkdownLinks(plain, html)).toBe(expected);
  });
});
