// Patchy prototype: the profile's editors for an assistant's instructions and memory, kept outside
// the page for the life of the window, one per assistant and file. A save's answer that comes back
// after the person left the page still reaches its editor, and coming back shows the draft, or the
// conflict to settle: nothing typed is dropped unless the person chooses to drop it.
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

import {
  FILE_VIEW,
  type FileEditor,
  type FileEditorEvent,
  fileEditor,
} from "@patchy-desktop/client-runtime/patchy/profile";

/** One file's editor, and the line typed to add to it. */
export interface FileEditorEntry {
  readonly editor: FileEditor;
  readonly line: string;
}

const UNTOUCHED: FileEditorEntry = { editor: FILE_VIEW, line: "" };

export const fileEditorKey = (environmentId: string, assistantId: string, file: string) =>
  `${environmentId}:${assistantId}:${file}`;

const fileEditors = createStore<Readonly<Record<string, FileEditorEntry>>>(() => ({}));

/** Moves the editor at `key` on by `event`, whether or not its page is showing. */
export function sendFileEditor(key: string, event: FileEditorEvent): void {
  fileEditors.setState((entries) => {
    const entry = entries[key] ?? UNTOUCHED;
    const editor = fileEditor(entry.editor, event);
    return editor === entry.editor ? entries : { ...entries, [key]: { ...entry, editor } };
  });
}

/** Drops every editor of an assistant the person deleted, drafts and all. */
export function forgetFileEditors(environmentId: string, assistantId: string): void {
  const prefix = fileEditorKey(environmentId, assistantId, "");
  fileEditors.setState(
    (entries) =>
      Object.fromEntries(Object.entries(entries).filter(([key]) => !key.startsWith(prefix))),
    true,
  );
}

export function setFileEditorLine(key: string, line: string): void {
  fileEditors.setState((entries) => ({
    ...entries,
    [key]: { ...(entries[key] ?? UNTOUCHED), line },
  }));
}

export const readFileEditor = (key: string): FileEditorEntry =>
  fileEditors.getState()[key] ?? UNTOUCHED;

export const useFileEditor = (key: string): FileEditorEntry =>
  useStore(fileEditors, (entries) => entries[key] ?? UNTOUCHED);
