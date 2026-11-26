// Prototype helper: attach to the running Electron prototype over the DevTools protocol, optionally
// run a steps module against its window, and save a screenshot.
// Usage: node scripts/patchy-cdp-shot.mjs <out.png> [--port 9339] [--steps steps.mjs]
import { chromium } from "playwright-core";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const out = args[0];
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${flag("port", "9339")}`);
const page = browser
  .contexts()
  .flatMap((context) => context.pages())
  .find((candidate) => /^patchy-desktop(-dev)?:\/\/app/.test(candidate.url()));
if (!page) throw new Error("No Patchy window found");
const steps = flag("steps", undefined);
if (steps) await (await import(steps)).default(page);
await page.screenshot({ path: out });
console.log("saved", out, page.url());
await browser.close();
