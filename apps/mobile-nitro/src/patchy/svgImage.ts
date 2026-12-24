// Small drawings the app writes itself (its glyph, patch icons), rasterized once per drawing and size.
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { rasterizeSvg } from "../ui/uikit.ts";

const loaders = new Map<string, ImageLoader>();
const MAX_LOADERS = 200;

/** `svg` at `size` points, sharp on a 3x screen. */
export function svgImageLoader(svg: string, size: number): ImageLoader {
  const key = `${size}:${svg}`;
  const known = loaders.get(key);
  if (known !== undefined) return known;
  if (loaders.size >= MAX_LOADERS) loaders.delete(loaders.keys().next().value!);
  const loader = new ImageLoader(async () => rasterizeSvg(svg, Math.ceil(size * 3)), {
    allowCaching: true,
  });
  loaders.set(key, loader);
  return loader;
}
