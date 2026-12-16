import type { SidebarState } from "../../Sidebar/sidebarTypes.js";
import {
  findComponentType,
  findConnectionType,
  normalizeCloudOrigin,
  suggestFieldMappings,
  type IntegrationProvider,
  type IntegrationSettings,
  type MappingRules
} from "../provider.js";
import { JiraAssetsClient } from "./jiraAssetsClient.js";

/**
 * Jira Service Management Assets (Cloud) als Quellsystem (#157). Objekttypen statt CI-Klassen,
 * Referenz-Attribute statt Beziehungstypen, Attribute statt Felder. Filter in AQL.
 */
const NAME = /^[^\n\r"\\]{1,100}$/;

export const JIRA_ASSETS_RULES: MappingRules = {
  className: NAME,
  classLabel: "Objekttypen",
  classExample: "Server",
  relationType: NAME,
  relationLabel: "Referenz-Attribute",
  relationExample: "Depends on",
  field: NAME,
  fieldExample: "Owner",
  reservedFields: new Set(["name", "key", "description", "beschreibung", "created", "updated"]),
  lowercaseClassNames: false,
  lowercaseFields: false
};

/** Nur echte Atlassian-Cloud-Seiten (https://<name>.atlassian.net); Tests per JIRA_ALLOWED_ORIGINS. */
export function normalizeJiraUrl(raw: unknown, environment: NodeJS.ProcessEnv = process.env): string {
  return normalizeCloudOrigin(raw, environment, {
    hostPattern: /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/,
    example: "https://<name>.atlassian.net",
    allowedOriginsVariable: "JIRA_ALLOWED_ORIGINS",
    systemLabel: "Jira"
  });
}

export function jiraDefaultSettings(state: Pick<SidebarState, "componentTypes" | "connectionTypes">): IntegrationSettings {
  const app = findComponentType(state, "ct-app", "Application");
  const node = findComponentType(state, "ct-technology-node", "Technology Node", "Server");
  const dependsOn = findConnectionType(state, "conn-depends-on", "depends_on");
  const pairs = (entries: Array<[string, string | undefined]>) =>
    entries.flatMap(([key, typeId]) => (typeId ? [[key, typeId] as const] : []));
  const classMappings = pairs([["Application", app], ["Server", node]]).map(([className, componentTypeId]) => ({ className, componentTypeId }));
  const relationMappings = pairs([["Depends on", dependsOn], ["Runs on", dependsOn]]).map(([relationType, connectionTypeId]) => ({ relationType, connectionTypeId }));
  const fieldMappings = suggestFieldMappings(state, classMappings, [["Owner", "owner"], ["Version", "version"], ["Environment", "environment"], ["Operating System", "platform"]]);
  return { authMode: "basic", autoSync: false, classMappings, relationMappings, fieldMappings, filter: "", maxItems: 1000 };
}

export const jiraAssetsProvider: IntegrationProvider = {
  kind: "jira-assets",
  label: "Jira Assets",
  externalPrefix: "jira-assets:",
  supportsOAuth: false,
  credentialLabels: { account: "die E-Mail-Adresse des Atlassian-Kontos", secret: "den API-Token" },
  rules: JIRA_ASSETS_RULES,
  normalizeInstanceUrl: normalizeJiraUrl,
  defaultSettings: jiraDefaultSettings,
  createClient: (credentials, fetchImpl) => new JiraAssetsClient(credentials, fetchImpl)
};
