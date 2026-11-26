// Prototype helper: open a URL in headless Chromium with a persistent profile and save a screenshot.
// Usage: node scripts/patchy-shot.mjs <url> <out.png> [--profile dir] [--wait ms] [--width w --height h] [--eval js] [--steps steps.mjs]
// The profile defaults to ~/.local/share/patchy-desktop-dev/browser-profile.
// A steps module default-exports async (page) => {} and runs before the screenshot.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { chromium } from "playwright-core";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const [url, out] = args;
const profile = flag(
  "profile",
  NodePath.join(NodeOS.homedir(), ".local/share/patchy-desktop-dev/browser-profile"),
);
const wait = Number(flag("wait", "4000"));
const width = Number(flag("width", "1440"));
const height = Number(flag("height", "900"));
const script = flag("eval", undefined);
const steps = flag("steps", undefined);

const context = await chromium.launchPersistentContext(profile, {
  // A Chromium or Chrome binary; CHROMIUM_PATH overrides.
  executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium",
  headless: true,
  viewport: { width, height },
  colorScheme: "light",
});
const page = context.pages()[0] ?? (await context.newPage());
page.on("console", (m) => {
  if (m.type() === "error") console.error("[console]", m.text().slice(0, 300));
});
await page.goto(url, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(wait);
if (steps) {
  const module = await import(steps);
  await module.default(page);
}
if (script) console.log(JSON.stringify(await page.evaluate(script)));
await page.screenshot({ path: out });
console.log("saved", out, page.url());
await context.close();
