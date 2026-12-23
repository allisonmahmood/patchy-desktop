import type {
  ProviderDriverKind,
  ProviderInstanceId,
} from "@patchy-desktop/contracts/providerInstance";
import type { ServerProvider } from "@patchy-desktop/contracts/server";
import type * as Stream from "effect/Stream";
import type { ManagedServerProvider } from "@patchy-desktop/provider-core/server/snapshot";

export type ProviderSnapshotSource = {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly getSnapshot: ManagedServerProvider["getSnapshot"];
  readonly refresh: ManagedServerProvider["refresh"];
  readonly streamChanges: Stream.Stream<ServerProvider>;
};
