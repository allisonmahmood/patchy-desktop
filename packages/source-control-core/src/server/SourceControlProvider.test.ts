import { assert, it } from "@effect/vitest";

import {
  repositoryPathFromRemoteUrl,
  transportSafeSourceControlErrorValue,
} from "./SourceControlProvider.ts";

it("removes URL credentials, query parameters, and fragments from error transport values", () => {
  assert.strictEqual(
    transportSafeSourceControlErrorValue(
      "https://user:secret@example.test/org/repo/pull/42?token=secret#discussion",
    ),
    "https://example.test/org/repo/pull/42",
  );
});

it.each([
  ["git@github.com:example/patchy-desktop.git", "example/patchy-desktop"],
  ["git@github.com:/example/patchy-desktop.git", "example/patchy-desktop"],
  ["github.com:example/patchy-desktop.git", "example/patchy-desktop"],
  ["github.com:/example/patchy-desktop.git", "example/patchy-desktop"],
  [
    "gitlab.com:PatchyDesktopTools/platform/patchy-desktop",
    "PatchyDesktopTools/platform/patchy-desktop",
  ],
  ["hg::user@host:Owner/Repo.git", null],
  ["https://github.com/example/patchy-desktop.git", "example/patchy-desktop"],
  ["https://github.com/example/patchy-desktop.git?view=compact", "example/patchy-desktop"],
  ["https://github.com/example/patchy-desktop.git#section", "example/patchy-desktop"],
  ["C:/repos/patchy-desktop", null],
  ["file:///tmp/example/patchy-desktop.git", null],
])("reads the repository path of %s", (remoteUrl, expected) => {
  assert.strictEqual(repositoryPathFromRemoteUrl(remoteUrl), expected);
});
