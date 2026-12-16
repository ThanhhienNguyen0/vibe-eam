import type { SidebarState } from "../../Sidebar/sidebarTypes.js";
import {
  IntegrationInputError,
  findComponentType,
  findConnectionType,
  normalizeCloudOrigin,
  suggestFieldMappings,
  type IntegrationSettings,
  type MappingRules
} from "../provider.js";
import { parseSettings as parseGenericSettings } from "../settings.js";

/**
 * ServiceNow-spezifische Teile der Einstellungen (#157): Adressprüfung, Namensregeln und Standard-Zuordnung
 * passend zum Standard-Metamodell. Prüfen und Lesen sind allgemein (../settings.ts).
 */
export { IntegrationInputError };
export { MAX_ITEMS_LIMIT, MAX_RELATIONS_LIMIT, readStoredSettings } from "../settings.js";
export type { AuthMode, ClassMapping, FieldMapping, RelationMapping } from "../provider.js";
export type ServiceNowSettings = IntegrationSettings;

/** Diese Felder liest die Schnittstelle immer selbst (Name, Beschreibung, Klasse). */
export const RESERVED_FIELDS = new Set(["sys_id", "name", "short_description", "sys_class_name"]);

export const SERVICENOW_RULES: MappingRules = {
  // Nur Tabellen der CMDB-Hierarchie (cmdb_ci…) – sys_user & Co. würden Personendaten ins EAM holen.
  className: /^cmdb_ci(?:_[a-z0-9_]{1,72})?$/,
  classLabel: "CI-Klassen",
  classExample: "cmdb_ci_server",
  relationType: /^[^\n\r^]{1,100}::[^\n\r^]{1,100}$/,
  relationLabel: "Beziehungstypen",
  relationExample: "Depends on::Used by",
  field: /^[a-z][a-z0-9_]{0,79}$/,
  fieldExample: "owned_by",
  reservedFields: RESERVED_FIELDS,
  lowercaseClassNames: true,
  lowercaseFields: true
};

/**
 * Nur echte ServiceNow-Instanzen per HTTPS (https://<name>.service-now.com). Für Tests und eigene Proxys können
 * weitere Ursprünge per SERVICENOW_ALLOWED_ORIGINS (kommagetrennt, z. B. „http://localhost:4999“) freigegeben werden.
 */
export function normalizeInstanceUrl(raw: unknown, environment: NodeJS.ProcessEnv = process.env): string {
  return normalizeCloudOrigin(raw, environment, {
    hostPattern: /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.service-now\.com$/,
    example: "https://<name>.service-now.com",
    allowedOriginsVariable: "SERVICENOW_ALLOWED_ORIGINS",
    systemLabel: "ServiceNow"
  });
}

/** Vorschlag für eine neue Verbindung, passend zum Standard-Metamodell (nur Typen, die es gibt). */
export function defaultSettings(state: Pick<SidebarState, "componentTypes" | "connectionTypes">): IntegrationSettings {
  const app = findComponentType(state, "ct-app", "Application");
  const node = findComponentType(state, "ct-technology-node", "Technology Node", "Server");
  const dependsOn = findConnectionType(state, "conn-depends-on", "depends_on");
  const pairs = (entries: Array<[string, string | undefined]>) =>
    entries.flatMap(([key, typeId]) => (typeId ? [[key, typeId] as const] : []));
  const classMappings = pairs([
    ["cmdb_ci_business_app", app],
    ["cmdb_ci_appl", app],
    ["cmdb_ci_server", node],
    ["cmdb_ci_db_instance", node]
  ]).map(([className, componentTypeId]) => ({ className, componentTypeId }));
  const relationMappings = pairs([
    ["Depends on::Used by", dependsOn],
    ["Runs on::Runs", dependsOn],
    ["Hosted on::Hosts", dependsOn]
  ]).map(([relationType, connectionTypeId]) => ({ relationType, connectionTypeId }));
  const fieldMappings = suggestFieldMappings(state, classMappings, [["owned_by", "owner"], ["version", "version"], ["environment", "environment"], ["os", "platform"]]);
  return { authMode: "basic", autoSync: false, classMappings, relationMappings, fieldMappings, filter: "", maxItems: 1000 };
}

/** Prüft die Einstellungen mit den ServiceNow-Regeln. */
export function parseSettings(input: unknown, state: Pick<SidebarState, "componentTypes" | "connectionTypes">): IntegrationSettings {
  return parseGenericSettings(input, state, { rules: SERVICENOW_RULES, authModes: ["basic", "oauth"] });
}
