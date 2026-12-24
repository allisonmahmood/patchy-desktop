import { AuthOrchestrationOperateScope } from "@patchy-desktop/contracts/auth";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import { type Assistant, AssistantPictureKey } from "@patchy-desktop/contracts/patchy";
import { imageMimeType } from "@patchy-desktop/shared/image";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { CameraIcon } from "lucide-react";
import { useRef, useState } from "react";

import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { useSharedTooltip } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import {
  createComposerImageThumbnail,
  isHeicImageFile,
  MAX_COMPRESSIBLE_SOURCE_BYTES,
} from "~/lib/imageCompression";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { updateAssistant, useAssistantPicture, useAssistants } from "./patchyAssistants";
import { AssistantSticker } from "./PatchyMark";
import { pendingPicture, type PicturePreview } from "@patchy-desktop/client-runtime/patchy/profile";

const PNG_PREFIX = "data:image/png;base64,";
const hasPicture = Schema.is(AssistantPictureKey);

export function AssistantPictureEditor(props: {
  readonly assistant: Assistant;
  readonly environmentId: EnvironmentId;
  readonly name: string;
}) {
  const gt = useGT();
  const { assistant, environmentId } = props;
  const { supportsPictures, refreshing, refresh } = useAssistants(environmentId);
  const canEdit = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const update = useAtomCommand(updateAssistant, { reportFailure: false });
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const picture = useAssistantPicture(environmentId, assistant.id);
  const [local, setPreview] = useState<PicturePreview | null>(null);
  const preview = pendingPicture(local, refreshing, assistant.avatar, picture);
  if (local && !preview) setPreview(null);
  const editing = preview ? preview.src !== null : hasPicture(assistant.avatar);
  const label = editing
    ? gt`Change picture for ${{ name: assistant.name }}`
    : gt`Add picture for ${{ name: assistant.name }}`;
  const tooltip = useSharedTooltip(
    { render: () => label, contentKey: label },
    supportsPictures && canEdit && !busy,
  );
  const mark = (
    <AssistantSticker
      name={props.name}
      id={assistant.id}
      isDefault={assistant.isDefault}
      size={44}
      src={preview && canEdit && supportsPictures ? preview.src : picture}
    />
  );
  if (!supportsPictures || !canEdit) return mark;

  const save = (file: File | null) => {
    if (busy) return;
    if (file && file.size > MAX_COMPRESSIBLE_SOURCE_BYTES) {
      toastManager.add({ type: "error", title: gt`Choose a picture smaller than 50 MB` });
      return;
    }
    setBusy(true);
    const savePicture = async () => {
      // The thumbnail worker center-crops and re-encodes even tiny files. Only its static
      // PNG crosses the connection, without the original name, location or other metadata.
      let src: string | null = null;
      if (file) {
        const supported =
          imageMimeType({ name: file.name, mimeType: file.type }) || isHeicImageFile(file);
        const thumbnail = supported ? await createComposerImageThumbnail(file) : null;
        if (!thumbnail?.startsWith(PNG_PREFIX)) {
          toastManager.add({ type: "error", title: gt`Couldn't read that picture` });
          return;
        }
        src = thumbnail;
      }
      setPreview({ src });
      const avatar = src ? { png: src.slice(PNG_PREFIX.length) } : null;
      const result = await update({ environmentId, input: { id: assistant.id, avatar } });
      if (result._tag === "Failure") {
        setPreview(null);
        toastManager.add({ type: "error", title: gt`Couldn't save the picture` });
      } else {
        setPreview({ src, saved: result.value.avatar });
      }
      refresh();
    };
    return savePicture().finally(() => setBusy(false));
  };

  const choose = () => input.current?.click();
  return (
    <>
      <input
        ref={input}
        type="file"
        hidden
        accept="image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif,.heic,.heif"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void save(file);
        }}
      />
      <Menu
        onOpenChange={(open, details) => {
          if (open && (!editing || busy)) details.cancel();
        }}
      >
        <MenuTrigger
          aria-label={label}
          aria-haspopup={editing ? "menu" : "dialog"}
          aria-disabled={busy}
          {...tooltip}
          onClick={!editing && !busy ? choose : undefined}
          render={
            <button
              type="button"
              className="group relative -m-1 inline-flex shrink-0 cursor-pointer rounded-full p-1 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-disabled:cursor-wait"
            />
          }
        >
          {mark}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute end-0.5 bottom-0.5 grid size-5 place-items-center rounded-full bg-secondary text-foreground ring-2 ring-background group-hover:bg-foreground group-hover:text-background group-focus-visible:bg-foreground group-focus-visible:text-background"
          >
            <CameraIcon className="size-3" />
          </span>
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuItem onClick={choose}>
            <T>Change picture…</T>
          </MenuItem>
          <MenuItem onClick={() => void save(null)}>
            <T>Remove picture</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </>
  );
}
