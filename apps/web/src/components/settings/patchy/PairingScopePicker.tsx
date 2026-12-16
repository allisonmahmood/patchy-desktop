import {
  AuthAccessWriteScope,
  AuthRelayConfigureScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  type AuthGrantScopes,
} from "@patchy-desktop/contracts";
import { AUTH_SCOPE_OPTIONS as PAIRING_SCOPE_OPTIONS } from "@patchy-desktop/shared/authScopeOptions";
import { T, useGT, useMessages } from "gt-react";
import { Checkbox } from "../../ui/checkbox";
import { togglePairingScopeSelection } from "../ConnectionsSettings.logic";

export function PairingScopePicker({
  delegatableScopes,
  pairingScopes,
  disabled,
  onChange,
}: {
  readonly delegatableScopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly pairingScopes: AuthGrantScopes;
  readonly disabled: boolean;
  readonly onChange: (scopes: AuthGrantScopes) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const selectedScopes = pairingScopes.filter((scope) => delegatableScopes.includes(scope));
  const terminalSelected = selectedScopes.includes(AuthTerminalOperateScope);
  const relayAdminSelected = selectedScopes.includes(AuthRelayConfigureScope);
  return (
    <>
      <div className="divide-y divide-border/60 rounded-lg border border-input bg-muted/25">
        {PAIRING_SCOPE_OPTIONS.filter(({ scope }) => delegatableScopes.includes(scope)).map(
          ({ scope, title, description }) => (
            <label
              key={scope}
              className="flex cursor-pointer items-start gap-3 px-3 py-2.5 transition-colors hover:bg-muted/40"
            >
              <Checkbox
                className="mt-0.5"
                checked={pairingScopes.includes(scope)}
                disabled={disabled}
                onCheckedChange={(checked) =>
                  onChange(togglePairingScopeSelection(pairingScopes, scope, checked === true))
                }
              />
              <span className="min-w-0">
                <span className="block text-xs font-medium text-foreground">{m(title)}</span>
                <span className="block text-xs leading-snug text-muted-foreground">
                  {m(description)}
                </span>
                {terminalSelected && scope === AuthTerminalOperateScope ? (
                  <span className="block text-xs text-warning">
                    {gt`Terminal commands can read or change files within the server account’s permissions.`}
                  </span>
                ) : null}
                {relayAdminSelected && scope === AuthRelayConfigureScope ? (
                  <span className="block text-xs text-warning">
                    {gt`This client can change who can issue pairing credentials.`}
                  </span>
                ) : null}
              </span>
            </label>
          ),
        )}
      </div>
      {selectedScopes.length === 0 ? (
        <p className="text-xs text-destructive">
          <T>Select at least one permission.</T>
        </p>
      ) : selectedScopes.includes(AuthAccessWriteScope) ? (
        <p className="text-xs text-warning">
          <T>This client can create or revoke access for other devices.</T>
        </p>
      ) : null}
    </>
  );
}
