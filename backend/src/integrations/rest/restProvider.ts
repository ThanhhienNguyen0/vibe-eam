import { isIP } from "node:net";
import type { SidebarState } from "../../Sidebar/sidebarTypes.js";
import { allowedOrigins, isBlockedAddress } from "../guardedFetch.js";
import {
  IntegrationInputError,
  findComponentType,
  findConnectionType,
  suggestFieldMappings,
  type AuthMode,
  type IntegrationProvider,
  type IntegrationSettings,
  type MappingRules,
  type RestSourceConfig
} from "../provider.js";
import { RestCmdbClient } from "./restClient.js";

/**
 * „Andere CMDB“ (#157): jede CMDB, die Einträge als JSON per REST ausliefert (iTop, i-doit, Device42, eigene Exporte …).
 * Wo die Liste, ID, Name, Klasse und Beziehungen im JSON stehen, legt die verwaltende Person fest.
 * Adresse frei, aber nur HTTPS und nie ins interne Netz (siehe guardedFetch.ts).
 */
const NAME = /^[^\n\r"\\]{1,100}$/;
/** Punkt-Pfad im JSON, z. B. „attributes.owner.name“ oder „items.0.id“. */
const JSON_PATH = /^(?!(?:.*\.)?(?:__proto__|prototype|constructor)(?:\.|$))[A-Za-z0-9_$@-]{1,64}(?:\.[A-Za-z0-9_$@-]{1,64}){0,9}$/;
const FORBIDDEN_HEADERS = new Set(["host", "cookie", "content-length", "content-type", "transfer-encoding", "connection", "accept", "te", "upgrade", "proxy-authorization"]);

export const REST_RULES: MappingRules = {
  className: NAME,
  classLabel: "Klassen",
  classExample: "Server",
  relationType: NAME,
  relationLabel: "Beziehungstypen",
  relationExample: "depends_on",
  field: JSON_PATH,
  fieldExample: "attributes.owner",
  reservedFields: new Set(),
  lowercaseClassNames: false,
  lowercaseFields: false
};

export function isSafeJsonPath(value: string): boolean {
  return JSON_PATH.test(value);
}

/**
 * Basisadresse der CMDB (Pfad erlaubt, z. B. https://cmdb.firma.de/api). Nur HTTPS; IP-Adressen im internen Netz
 * und „localhost“ werden sofort abgelehnt, Hostnamen zusätzlich bei jeder Verbindung nach der DNS-Auflösung.
 */
export function normalizeRestUrl(raw: unknown, environment: NodeJS.ProcessEnv = process.env): string {
  if (typeof raw !== "string" || !raw.trim()) throw new IntegrationInputError("Bitte die Adresse der CMDB angeben.");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new IntegrationInputError("Die Adresse ist keine gültige URL.");
  }
  if (url.username || url.password) throw new IntegrationInputError("Die Adresse darf keine Zugangsdaten enthalten.");
  if (url.search || url.hash) throw new IntegrationInputError("Bitte die Basisadresse ohne ?… und #… angeben. Pfade kommen in die Datenquelle.");
  // Der URL-Parser löst „..“ still auf – deshalb die Eingabe selbst prüfen.
  if (/\/\.{1,2}(?:\/|$)/.test(raw.trim().replace(/^[a-z]+:\/\//i, ""))) throw new IntegrationInputError("Die Adresse darf kein „..“ enthalten.");
  const path = url.pathname.replace(/\/+$/, "");
  const result = `${url.origin}${path}`;
  if (allowedOrigins(environment).includes(url.origin.toLowerCase())) return result;
  if (url.protocol !== "https:") throw new IntegrationInputError("Die Verbindung muss HTTPS verwenden.");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")
    || (isIP(host) && isBlockedAddress(host)) || (!isIP(host) && !host.includes("."))) {
    throw new IntegrationInputError("Adressen im internen Netz sind gesperrt. Eine CMDB im eigenen Netz muss der Betrieb ausdrücklich freigeben (REST_CMDB_ALLOWED_ORIGINS).");
  }
  return result;
}

function parsePath(value: unknown, label: string, required: boolean): string {
  const path = typeof value === "string" ? value.trim() : "";
  if (!path) {
    if (required) throw new IntegrationInputError(`Bitte ${label} angeben (z. B. /api/cis).`);
    return "";
  }
  if (path.length > 500 || !path.startsWith("/") || path.startsWith("//") || /[\s#\\]/.test(path)
    || path.split("?")[0].split("/").some((segment) => segment === ".." || segment === ".")) {
    throw new IntegrationInputError(`${label} muss ein Pfad wie „/api/cis?limit=100“ sein (beginnt mit /, ohne „..“, Leerzeichen und #).`);
  }
  return path;
}

function parseField(value: unknown, label: string, required: boolean): string {
  const field = typeof value === "string" ? value.trim() : "";
  if (!field) {
    if (required) throw new IntegrationInputError(`Bitte das Feld für ${label} angeben.`);
    return "";
  }
  if (!isSafeJsonPath(field)) throw new IntegrationInputError(`„${field}“ ist kein gültiger Feldpfad (${label}), z. B. „data“ oder „attributes.name“.`);
  return field;
}

export function parseRestSource(raw: unknown): RestSourceConfig {
  if (!raw || typeof raw !== "object") throw new IntegrationInputError("Die Datenquelle fehlt.");
  const input = raw as Record<string, unknown>;
  const relationsPath = parsePath(input.relationsPath, "den Pfad der Beziehungen", false);
  return {
    itemsPath: parsePath(input.itemsPath, "den Pfad der Einträge", true),
    itemsList: parseField(input.itemsList, "die Liste der Einträge", false),
    idField: parseField(input.idField, "die ID", true),
    nameField: parseField(input.nameField, "den Namen", true),
    classField: parseField(input.classField, "die Klasse", true),
    descriptionField: parseField(input.descriptionField, "die Beschreibung", false),
    nextField: parseField(input.nextField, "die nächste Seite", false),
    relationsPath,
    relationsList: parseField(input.relationsList, "die Liste der Beziehungen", false),
    relationFromField: parseField(input.relationFromField, "die Quelle der Beziehung", !!relationsPath),
    relationToField: parseField(input.relationToField, "das Ziel der Beziehung", !!relationsPath),
    relationTypeField: parseField(input.relationTypeField, "den Typ der Beziehung", !!relationsPath)
  };
}

/** Token-Anmeldung: Name des Headers, z. B. „Authorization“ oder „X-API-Key“. */
export function checkRestCredentials({ username, authMode }: { username: string; authMode: AuthMode }): void {
  if (authMode !== "token") return;
  if (!/^[A-Za-z0-9-]{1,64}$/.test(username) || FORBIDDEN_HEADERS.has(username.toLowerCase())) {
    throw new IntegrationInputError("Der Header-Name ist ungültig (z. B. „Authorization“ oder „X-API-Key“).");
  }
}

export const REST_DEFAULT_SOURCE: RestSourceConfig = {
  itemsPath: "/api/cis",
  itemsList: "data",
  idField: "id",
  nameField: "name",
  classField: "type",
  descriptionField: "description",
  nextField: "links.next",
  relationsPath: "/api/relations",
  relationsList: "data",
  relationFromField: "source",
  relationToField: "target",
  relationTypeField: "type"
};

export function restDefaultSettings(state: Pick<SidebarState, "componentTypes" | "connectionTypes">): IntegrationSettings {
  const app = findComponentType(state, "ct-app", "Application");
  const node = findComponentType(state, "ct-technology-node", "Technology Node", "Server");
  const dependsOn = findConnectionType(state, "conn-depends-on", "depends_on");
  const pairs = (entries: Array<[string, string | undefined]>) =>
    entries.flatMap(([key, typeId]) => (typeId ? [[key, typeId] as const] : []));
  const classMappings = pairs([["Application", app], ["Server", node]]).map(([className, componentTypeId]) => ({ className, componentTypeId }));
  const relationMappings = pairs([["depends_on", dependsOn]]).map(([relationType, connectionTypeId]) => ({ relationType, connectionTypeId }));
  const fieldMappings = suggestFieldMappings(state, classMappings, [["owner", "owner"], ["version", "version"], ["environment", "environment"]]);
  return { authMode: "token", autoSync: false, classMappings, relationMappings, fieldMappings, filter: "", maxItems: 1000, source: { ...REST_DEFAULT_SOURCE } };
}

export const restProvider: IntegrationProvider = {
  kind: "rest",
  label: "REST-CMDB",
  externalPrefix: "rest-cmdb:",
  authModes: ["token", "basic"],
  credentialLabels: {
    account: "den Benutzernamen",
    secret: "das Passwort",
    tokenAccount: "den Header-Namen (z. B. Authorization)",
    tokenSecret: "den API-Schlüssel"
  },
  checkCredentials: checkRestCredentials,
  parseSource: parseRestSource,
  rules: REST_RULES,
  normalizeInstanceUrl: normalizeRestUrl,
  defaultSettings: restDefaultSettings,
  createClient: (credentials, fetchImpl) => new RestCmdbClient(credentials, fetchImpl)
};
