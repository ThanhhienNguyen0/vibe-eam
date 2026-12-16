import type { IntegrationKind, IntegrationProvider } from "./provider.js";
import { EXTERNAL_PREFIXES } from "./mapping.js";
import { servicenowProvider } from "./servicenow/servicenowProvider.js";
import { jiraAssetsProvider } from "./jira/jiraAssetsProvider.js";
import { restProvider } from "./rest/restProvider.js";

/** Alle angebundenen Quellsysteme (#157). Ein neues System: Anbieter anlegen und hier eintragen. */
export const PROVIDERS: Record<IntegrationKind, IntegrationProvider> = {
  servicenow: servicenowProvider,
  "jira-assets": jiraAssetsProvider,
  rest: restProvider
};

for (const provider of Object.values(PROVIDERS)) {
  if (EXTERNAL_PREFIXES[provider.kind] !== provider.externalPrefix) throw new Error(`Präfix für ${provider.kind} fehlt in EXTERNAL_PREFIXES.`);
}

export function providerFor(kind: string): IntegrationProvider | undefined {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, kind) ? PROVIDERS[kind as IntegrationKind] : undefined;
}
