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
  ["git@github.com:Example/patchy-desktop.git", "Example/patchy-desktop"],
  ["git@github.com:/Example/patchy-desktop.git", "Example/patchy-desktop"],
  ["github.com:Example/patchy-desktop.git", "Example/patchy-desktop"],
  ["github.com:/Example/patchy-desktop.git", "Example/patchy-desktop"],
  ["gitlab.com:Example/platform/patchy-desktop", "Example/platform/patchy-desktop"],
  ["hg::user@host:Owner/Repo.git", null],
  ["https://github.com/Example/patchy-desktop.git", "Example/patchy-desktop"],
  ["https://github.com/Example/patchy-desktop.git?view=compact", "Example/patchy-desktop"],
  ["https://github.com/Example/patchy-desktop.git#section", "Example/patchy-desktop"],
  ["C:/repos/patchy-desktop", null],
  ["file:///tmp/Example/patchy-desktop.git", null],
])("reads the repository path of %s", (remoteUrl, expected) => {
  assert.strictEqual(repositoryPathFromRemoteUrl(remoteUrl), expected);
});
