import type { SidebarState } from "../../Sidebar/sidebarTypes.js";

/**
 * Einstellungen der ServiceNow-Schnittstelle (#157): welche CI-Klassen als welcher Komponententyp und
 * welche CMDB-Beziehungstypen als welcher Verbindungstyp übernommen werden.
 */
export interface ClassMapping { className: string; componentTypeId: string }
export interface RelationMapping { relationType: string; connectionTypeId: string }

export type AuthMode = "basic" | "oauth";

export interface ServiceNowSettings {
  /** basic = Benutzer/Passwort; oauth = OAuth Client Credentials (Client-ID/Secret). */
  authMode: AuthMode;
  /** Täglicher automatischer Abgleich: übernimmt nur gültige Einträge, entfernt nie etwas. */
  autoSync: boolean;
  classMappings: ClassMapping[];
  relationMappings: RelationMapping[];
  /** Encoded Query von ServiceNow, gilt für jede CI-Klasse (z. B. „operational_status=1“). */
  filter: string;
  /** Obergrenze je Abgleich, schützt beide Systeme vor Riesenmengen. */
  maxItems: number;
}

export const MAX_ITEMS_LIMIT = 5000;
export const MAX_RELATIONS_LIMIT = 10000;
const MAX_MAPPINGS = 50;
const CLASS_NAME = /^[a-z][a-z0-9_]{1,79}$/;
const RELATION_TYPE = /^[^\n\r^]{1,100}::[^\n\r^]{1,100}$/;

export class IntegrationInputError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
  }
}

/**
 * Nur echte ServiceNow-Instanzen per HTTPS (https://<name>.service-now.com), damit der Server nicht als
 * Sprungbrett ins interne Netz dient (SSRF). Für Tests und eigene Proxys können weitere Ursprünge per
 * SERVICENOW_ALLOWED_ORIGINS (kommagetrennt, z. B. „http://localhost:4999“) freigegeben werden.
 */
export function normalizeInstanceUrl(raw: unknown, environment: NodeJS.ProcessEnv = process.env): string {
  if (typeof raw !== "string" || !raw.trim()) throw new IntegrationInputError("Bitte die Adresse der ServiceNow-Instanz angeben.");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new IntegrationInputError("Die Adresse ist keine gültige URL.");
  }
  const origin = url.origin.toLowerCase();
  const allowed = (environment.SERVICENOW_ALLOWED_ORIGINS ?? "").split(",").map((item) => item.trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean);
  if (url.username || url.password) throw new IntegrationInputError("Die Adresse darf keine Zugangsdaten enthalten.");
  if (url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new IntegrationInputError("Bitte nur die Adresse der Instanz angeben, ohne Pfad (z. B. https://firma.service-now.com).");
  }
  if (allowed.includes(origin)) return origin;
  if (url.protocol !== "https:") throw new IntegrationInputError("Die Verbindung muss HTTPS verwenden.");
  if (url.port) throw new IntegrationInputError("Ein eigener Port ist nicht erlaubt.");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.service-now\.com$/.test(url.hostname)) {
    throw new IntegrationInputError("Erlaubt sind nur ServiceNow-Instanzen der Form https://<name>.service-now.com.");
  }
  return origin;
}

/** Vorschlag für eine neue Verbindung, passend zum Standard-Metamodell (nur Typen, die es gibt). */
export function defaultSettings(state: Pick<SidebarState, "componentTypes" | "connectionTypes">): ServiceNowSettings {
  const componentType = (...candidates: string[]) => {
    for (const candidate of candidates) {
      const found = state.componentTypes.find((type) => !type.isAbstract
        && (type.id === candidate || type.id.endsWith(`:${candidate}`) || type.name.toLowerCase() === candidate.toLowerCase()));
      if (found) return found.id;
    }
    return undefined;
  };
  const connectionType = (...candidates: string[]) => {
    for (const candidate of candidates) {
      const found = state.connectionTypes.find((type) =>
        type.id === candidate || type.id.endsWith(`:${candidate}`) || type.name.toLowerCase() === candidate.toLowerCase());
      if (found) return found.id;
    }
    return undefined;
  };
  const app = componentType("ct-app", "Application");
  const node = componentType("ct-technology-node", "Technology Node", "Server");
  const dependsOn = connectionType("conn-depends-on", "depends_on");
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
  return { authMode: "basic", autoSync: false, classMappings, relationMappings, filter: "", maxItems: 1000 };
}

/** Prüft die Einstellungen aus einer Anfrage gegen das aktuelle Metamodell. */
export function parseSettings(input: unknown, state: Pick<SidebarState, "componentTypes" | "connectionTypes">): ServiceNowSettings {
  if (!input || typeof input !== "object") throw new IntegrationInputError("Die Zuordnung fehlt.");
  const raw = input as Record<string, unknown>;
  const componentTypeIds = new Set(state.componentTypes.filter((type) => !type.isAbstract).map((type) => type.id));
  const connectionTypeIds = new Set(state.connectionTypes.map((type) => type.id));

  const list = (value: unknown, label: string): Record<string, unknown>[] => {
    if (!Array.isArray(value)) throw new IntegrationInputError(`${label} muss eine Liste sein.`);
    if (value.length > MAX_MAPPINGS) throw new IntegrationInputError(`Höchstens ${MAX_MAPPINGS} Einträge bei ${label}.`);
    return value.map((item) => (item && typeof item === "object" ? item as Record<string, unknown> : {}));
  };
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

  const classMappings: ClassMapping[] = [];
  for (const item of list(raw.classMappings, "CI-Klassen")) {
    const className = text(item.className).toLowerCase();
    const componentTypeId = text(item.componentTypeId);
    if (!CLASS_NAME.test(className)) throw new IntegrationInputError(`„${className || "(leer)"}“ ist kein gültiger Tabellenname einer CI-Klasse (z. B. cmdb_ci_server).`);
    if (!componentTypeIds.has(componentTypeId)) throw new IntegrationInputError(`Für „${className}“ ist kein gültiger Komponententyp gewählt.`);
    if (classMappings.some((other) => other.className === className)) throw new IntegrationInputError(`Die CI-Klasse „${className}“ ist doppelt eingetragen.`);
    classMappings.push({ className, componentTypeId });
  }
  if (classMappings.length === 0) throw new IntegrationInputError("Mindestens eine CI-Klasse zuordnen.");

  const relationMappings: RelationMapping[] = [];
  for (const item of list(raw.relationMappings, "Beziehungstypen")) {
    const relationType = text(item.relationType);
    const connectionTypeId = text(item.connectionTypeId);
    if (!RELATION_TYPE.test(relationType)) throw new IntegrationInputError(`„${relationType || "(leer)"}“ ist kein gültiger Beziehungstyp (Form „Depends on::Used by“).`);
    if (!connectionTypeIds.has(connectionTypeId)) throw new IntegrationInputError(`Für „${relationType}“ ist kein gültiger Verbindungstyp gewählt.`);
    if (relationMappings.some((other) => other.relationType === relationType)) throw new IntegrationInputError(`Der Beziehungstyp „${relationType}“ ist doppelt eingetragen.`);
    relationMappings.push({ relationType, connectionTypeId });
  }

  const filter = text(raw.filter);
  if (filter.length > 500 || /[\r\n]/.test(filter)) throw new IntegrationInputError("Der Filter ist zu lang oder enthält Zeilenumbrüche.");
  const maxItems = raw.maxItems === undefined ? 1000 : Number(raw.maxItems);
  if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > MAX_ITEMS_LIMIT) {
    throw new IntegrationInputError(`Die Obergrenze muss zwischen 1 und ${MAX_ITEMS_LIMIT} liegen.`);
  }
  const authMode = raw.authMode === undefined ? "basic" : raw.authMode;
  if (authMode !== "basic" && authMode !== "oauth") throw new IntegrationInputError("Unbekannte Anmeldeart.");
  if (raw.autoSync !== undefined && typeof raw.autoSync !== "boolean") throw new IntegrationInputError("autoSync muss wahr oder falsch sein.");
  return { authMode, autoSync: raw.autoSync === true, classMappings, relationMappings, filter, maxItems };
}

/** Gespeicherte Einstellungen lesen (tolerant: unbekannte Typen bleiben stehen und fallen in der Vorschau auf). */
export function readStoredSettings(value: unknown): ServiceNowSettings {
  const raw = (value && typeof value === "object" ? value : {}) as Partial<ServiceNowSettings>;
  return {
    authMode: raw.authMode === "oauth" ? "oauth" : "basic",
    autoSync: raw.autoSync === true,
    classMappings: Array.isArray(raw.classMappings) ? raw.classMappings : [],
    relationMappings: Array.isArray(raw.relationMappings) ? raw.relationMappings : [],
    filter: typeof raw.filter === "string" ? raw.filter : "",
    maxItems: typeof raw.maxItems === "number" ? raw.maxItems : 1000
  };
}
