import type { PullRequestChangeBreakdown } from "@patchy-desktop/contracts/pullRequest";
import { summarizeChangedFiles } from "@patchy-desktop/shared/changedFileKind";
import type { ProviderFileStats } from "@patchy-desktop/source-control-core/server/PullRequestProvider";

export function toChangeBreakdown(stats: ProviderFileStats): PullRequestChangeBreakdown {
  if (stats.truncated) return null;
  return summarizeChangedFiles(stats.files);
}
