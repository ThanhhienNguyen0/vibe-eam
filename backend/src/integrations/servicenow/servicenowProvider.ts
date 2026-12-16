import type { IntegrationProvider } from "../provider.js";
import { ServiceNowClient } from "./servicenowClient.js";
import { SERVICENOW_RULES, defaultSettings, normalizeInstanceUrl } from "./servicenowConfig.js";

/** ServiceNow CMDB über die Table API (#157). */
export const servicenowProvider: IntegrationProvider = {
  kind: "servicenow",
  label: "ServiceNow",
  externalPrefix: "servicenow:",
  authModes: ["basic", "oauth"],
  credentialLabels: { account: "den Benutzernamen des ServiceNow-Integrationskontos", secret: "das Passwort" },
  rules: SERVICENOW_RULES,
  normalizeInstanceUrl,
  defaultSettings,
  createClient: (credentials, fetchImpl) => new ServiceNowClient(credentials, fetchImpl)
};
