import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  PatchyDesktopProjectFile,
  PATCHY_DESKTOP_PROJECT_FILE_SCHEMA_URL,
} from "@patchy-desktop/contracts/patchyDesktopProjectFile";

import { fromLenientJson } from "./schemaJson.ts";

export const PatchyDesktopProjectFileFromJson = fromLenientJson(PatchyDesktopProjectFile);

const decodePatchyDesktopProjectFile = Schema.decodeExit(PatchyDesktopProjectFileFromJson);

export function parsePatchyDesktopProjectFile(contents: string): PatchyDesktopProjectFile | null {
  const decoded = decodePatchyDesktopProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

export function buildPatchyDesktopProjectFileJsonSchema(): Record<string, unknown> {
  const document = Schema.toJsonSchemaDocument(PatchyDesktopProjectFile, {
    onExcessProperty: "error",
  });
  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: PATCHY_DESKTOP_PROJECT_FILE_SCHEMA_URL,
    ...document.schema,
  };
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    jsonSchema.$defs = document.definitions;
  }
  return jsonSchema;
}
