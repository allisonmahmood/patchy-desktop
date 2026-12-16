import { setLocale } from "gt-react";
import { expect, it, vi } from "vite-plus/test";

import { readMediaBlob } from "./mediaContent";

it("falls back to English for a failed fetch after a locale switch", async () => {
  await setLocale("en");
  await using _english = { [Symbol.asyncDispose]: () => setLocale("en") };
  const response = Promise.withResolvers<Response>();
  const switched = Promise.withResolvers<void>();
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    void setLocale("de").then(switched.resolve);
    return response.promise;
  });

  const read = readMediaBlob("https://example.com/image.png");
  await switched.promise;
  response.resolve(new Response(null, { status: 404 }));

  await expect(read).rejects.toThrow("The file could not be fetched (HTTP 404).");
});
