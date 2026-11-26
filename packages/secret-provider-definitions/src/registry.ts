import { makeSecretProviderDefinitionRegistry } from "@patchy-desktop/secret-provider-core/shared/definition";
import * as OnePassword from "@patchy-desktop/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
]);
