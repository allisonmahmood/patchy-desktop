// The production icon, as GitHub shows the Patchy app, whatever this build's channel.
import appIconUrl from "../../../../assets/prod/patchy-desktop-black-web-apple-touch-180.png";

export function PatchyDesktopAppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
