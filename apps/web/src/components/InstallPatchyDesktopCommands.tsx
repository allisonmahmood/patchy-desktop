import { CLI_RELEASE_REPOSITORY } from "@patchy-desktop/shared/cliRelease";
import { T } from "gt-react";
import { APP_VERSION } from "~/branding";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/** These commands run on the host. A fresh install needn't have ~/.local/bin on PATH. */
export function InstallPatchyDesktopCommands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">
        <T>Install on macOS or Linux x64 with GitHub CLI signed in.</T>
      </p>
      <CommandBlock
        command={`gh release download v${APP_VERSION} --repo ${CLI_RELEASE_REPOSITORY} --pattern patchy-host.sh --clobber && sh patchy-host.sh install`}
      />
      {command === "patchy-desktop pair" ? (
        <>
          <p className="text-xs text-muted-foreground">
            <T>Allow pairing on a trusted network.</T>
          </p>
          <CommandBlock command="~/.local/bin/patchy-desktop up --lan" />
        </>
      ) : null}
      <CommandBlock command={`~/.local/bin/${command}`} />
    </div>
  );
}
