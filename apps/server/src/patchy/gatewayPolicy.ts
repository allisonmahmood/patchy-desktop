import { managedCapabilityDenial } from "@patchy-desktop/contracts/managedPolicy";

import type { ServerSettingsService } from "../serverSettings.ts";

/** A managed policy can switch the MCP gateway off, and with it everything that goes through it. */
export const gatewayDenied = ({ managedPolicy }: ServerSettingsService["Service"]) =>
  managedCapabilityDenial(managedPolicy, "mcpGateway") !== undefined;
