import type { SVGProps } from "react";

const ink = "#15130F";
const green = "#91DD5A";

export function PatchyDesktopWordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="90 86 340 340" xmlns="http://www.w3.org/2000/svg">
      <rect
        x="114"
        y="110"
        width="286"
        height="286"
        rx="82"
        fill={ink}
        transform="rotate(-6 257 253) translate(22 22)"
      />
      <rect
        x="114"
        y="110"
        width="286"
        height="286"
        rx="82"
        fill={green}
        stroke={ink}
        strokeWidth="30"
        transform="rotate(-6 257 253)"
      />
      <path
        d="M256 180H326V250"
        fill="none"
        stroke={ink}
        strokeWidth="30"
        strokeLinecap="round"
        strokeLinejoin="round"
        transform="rotate(-6 291 215)"
      />
    </svg>
  );
}
