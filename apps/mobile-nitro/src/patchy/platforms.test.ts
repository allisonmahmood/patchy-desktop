// oxlint-disable effecttsgo/node-builtin-import -- reads the app's own sources on disk.
// One app on iPhone, iPad and Android. These catch what would work on one and quietly not on the
// other: a native view written for one platform, or an icon only iOS can draw.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const app = NodePath.resolve(import.meta.dirname, "../..");
const read = (path: string) => NodeFS.readFileSync(NodePath.join(app, path), "utf8");
const list = (path: string) => NodeFS.readdirSync(NodePath.join(app, path));

describe("Patchy's screens on both platforms", () => {
  const views = "Modules/PatchyViews";
  const specs = list(`${views}/src`).filter((file) => file.endsWith(".nitro.ts"));

  it.each(specs)("%s has a Swift and a Kotlin side", (file) => {
    const spec = read(`${views}/src/${file}`);
    const swift = /@iOS\(\{[^)]*className: "(\w+)"/.exec(spec)?.[1];
    const kotlin = /@Android\(\{[^)]*className: "(\w+)"/.exec(spec)?.[1];
    expect(list(`${views}/ios`)).toContain(`${swift}.swift`);
    expect(list(`${views}/android/src/main/java/com/margelo/nitro/app/patchyviews`)).toContain(
      `${kotlin}.kt`,
    );
  });

  it("names only icons Android has a drawing for", () => {
    // SF Symbols draw themselves on iOS. Android shows nothing for a name outside this table, which
    // scripts/pierre-symbols.ts writes: add the name there and run it. This reads a name where it is
    // given to an icon, so one that arrives in a variable goes unchecked.
    const drawn = new Set(
      [...read("src/ui/icons/pierreSymbols.ts").matchAll(/^ {2}"?([\w.-]+)"?: pierre_/gm)].map(
        ([, name]) => name,
      ),
    );
    const named = list("src/patchy")
      .filter((file) => file.endsWith(".tsx") || file.endsWith(".ts"))
      .flatMap((file) =>
        [
          ...read(`src/patchy/${file}`).matchAll(
            /(?:\b(?:name|icon)=|\b(?:icon|symbol|systemImage):)\s*(\{[^}]*\}|"[^"]*")/g,
          ),
        ].flatMap(([, value]) => [...(value ?? "").matchAll(/"([a-z0-9]+(?:\.[a-z0-9]+)*)"/g)]),
      )
      .map(([, name]) => name);
    expect(named).toContain("square.and.pencil");
    expect(named.filter((name) => !drawn.has(name))).toEqual([]);
  });
});
