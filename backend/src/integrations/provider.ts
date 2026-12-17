import type { SidebarState } from "../Sidebar/sidebarTypes.js";

/**
 * Gemeinsame Sprache aller Quellsysteme (#157): ein Anbieter liefert Einträge und Beziehungen in diesem Format,
 * der Rest (Zuordnung, Vorschau, Übernahme, Entfernen, Schreibschutz, Verlauf, Zeitplan) ist für alle gleich.
 */
export type IntegrationKind = "servicenow" | "jira-assets" | "rest";
export const INTEGRATION_KINDS: readonly IntegrationKind[] = ["servicenow", "jira-assets", "rest"];

/** basic = Benutzer/Passwort; oauth = OAuth Client Credentials; token = API-Schlüssel in einem Header. */
export type AuthMode = "basic" | "oauth" | "token";
export const AUTH_MODES: readonly AuthMode[] = ["basic", "oauth", "token"];

/**
 * Wie eine beliebige CMDB per REST/JSON gelesen wird („Andere“). Pfade relativ zur Basisadresse,
 * Felder als Punkt-Pfad im JSON (z. B. „attributes.owner.name“).
 */
export interface RestSourceConfig {
  /** GET-Pfad der Einträge, z. B. „/api/v1/cis?limit=100“. */
  itemsPath: string;
  /** Wo im JSON die Liste steht, z. B. „data“; leer = Antwort ist selbst die Liste. */
  itemsList: string;
  idField: string;
  nameField: string;
  classField: string;
  descriptionField: string;
  /** Punkt-Pfad zur Adresse der nächsten Seite (z. B. „links.next“); leer = keine Seiten. */
  nextField: string;
  /** Eigener GET-Pfad für Beziehungen; leer = keine Beziehungen. */
  relationsPath: string;
  relationsList: string;
  relationFromField: string;
  relationToField: string;
  relationTypeField: string;
}

export interface ClassMapping { className: string; componentTypeId: string }
export interface RelationMapping { relationType: string; connectionTypeId: string }
/** Feld im Quellsystem (z. B. owned_by) → Eigenschaft im EAM (z. B. owner). Gilt für jeden Typ, der die Eigenschaft hat. */
export interface FieldMapping { field: string; property: string }

export interface IntegrationSettings {
  /** basic = Benutzer/Passwort bzw. E-Mail/API-Token; oauth/token nur wo unterstützt. */
  authMode: AuthMode;
  /** Täglicher automatischer Abgleich: übernimmt nur gültige Einträge, entfernt nie etwas. */
  autoSync: boolean;
  classMappings: ClassMapping[];
  relationMappings: RelationMapping[];
  fieldMappings: FieldMapping[];
  /** Zusätzliche Einschränkung in der Abfragesprache des Systems (ServiceNow: Encoded Query, Jira: AQL). */
  filter: string;
  /** Obergrenze je Abgleich, schützt beide Systeme vor Riesenmengen. */
  maxItems: number;
  /** Nur bei frei konfigurierbaren Quellen (REST/JSON). */
  source?: RestSourceConfig;
  /** Zeitpunkt der letzten erfolgreichen Verbindung mit genau diesem Zugang (Test, Speichern oder Abgleich). Setzt nur der Server. */
  verifiedAt?: string;
}

export interface SourceCredentials {
  instanceUrl: string;
  /** Benutzer, Client-ID (OAuth) oder E-Mail (Jira). */
  username: string;
  /** Passwort, Client-Secret oder API-Token. */
  password: string;
  authMode?: AuthMode;
}

export interface SourceItem {
  /** Kennung im Quellsystem (ServiceNow: sys_id, Jira Assets: Objekt-ID). */
  id: string;
  name: string;
  description: string;
  /** Genaue Klasse bzw. Objekttyp des Eintrags. */
  className: string;
  /** Klasse der Zuordnung, über die der Eintrag gefunden wurde (Oberklasse möglich). */
  mappedClass: string;
  /** Zugeordnete Zusatzfelder als Anzeigewert. */
  fields?: Record<string, string>;
}

export interface SourceRelation { id: string; parent: string; child: string; relationType: string }

export interface SourceSnapshot {
  items: SourceItem[];
  relations: SourceRelation[];
  warnings: string[];
  /** Wurde alles im Abgleichsumfang gelesen (keine Obergrenze erreicht)? Nur dann darf etwas entfernt werden. */
  complete: boolean;
}

export interface SourceClient {
  /** Anmeldung und Leserecht prüfen (frei konfigurierbare Quellen brauchen dazu ihre Quellkonfiguration). */
  test(settings?: Pick<IntegrationSettings, "source">): Promise<void>;
  snapshot(settings: IntegrationSettings): Promise<SourceSnapshot>;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Verständlicher Fehler aus dem Quellsystem (Anmeldung, Rechte, Erreichbarkeit). */
export class SourceSystemError extends Error {
  constructor(message: string, public readonly status = 502) {
    super(message);
  }
}

export class IntegrationInputError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
  }
}

/** Was Eingaben in der Zuordnung erfüllen müssen – je System verschieden. */
export interface MappingRules {
  className: RegExp;
  classLabel: string;
  classExample: string;
  relationType: RegExp;
  relationLabel: string;
  relationExample: string;
  field: RegExp;
  fieldExample: string;
  /** Felder, die ohnehin gelesen werden (Name, Beschreibung …). */
  reservedFields: ReadonlySet<string>;
  /** Groß-/Kleinschreibung der Klassennamen vereinheitlichen? */
  lowercaseClassNames: boolean;
  lowercaseFields: boolean;
}

export interface IntegrationProvider {
  kind: IntegrationKind;
  /** Anzeigename, z. B. „ServiceNow“. */
  label: string;
  /** Präfix der Externen ID, z. B. „servicenow:“; Beziehungen zusätzlich „rel:“. */
  externalPrefix: string;
  /** Erlaubte Anmeldearten, die erste ist Standard. */
  authModes: readonly AuthMode[];
  /** Für Fehlermeldungen: „den Benutzernamen des ServiceNow-Integrationskontos“, „das Passwort“ … */
  credentialLabels: { account: string; secret: string; tokenAccount?: string; tokenSecret?: string };
  /** Zusätzliche Prüfung der Zugangsdaten (z. B. erlaubter Header-Name). */
  checkCredentials?(credentials: { username: string; authMode: AuthMode }): void;
  /** Quellkonfiguration prüfen – nur bei frei konfigurierbaren Quellen. */
  parseSource?(raw: unknown): RestSourceConfig;
  rules: MappingRules;
  normalizeInstanceUrl(raw: unknown, environment?: NodeJS.ProcessEnv): string;
  defaultSettings(state: Pick<SidebarState, "componentTypes" | "connectionTypes">): IntegrationSettings;
  createClient(credentials: SourceCredentials, fetchImpl?: FetchLike): SourceClient;
}

/**
 * Nur die echte Cloud-Adresse des Systems per HTTPS, damit der Server nicht als Sprungbrett ins interne Netz dient
 * (SSRF). Für Tests und eigene Proxys lassen sich weitere Ursprünge per Umgebungsvariable freigeben.
 */
export function normalizeCloudOrigin(raw: unknown, environment: NodeJS.ProcessEnv, options: {
  hostPattern: RegExp;
  example: string;
  allowedOriginsVariable: string;
  systemLabel: string;
}): string {
  if (typeof raw !== "string" || !raw.trim()) throw new IntegrationInputError(`Bitte die Adresse der ${options.systemLabel}-Instanz angeben.`);
  const trimmed = raw.trim();
  // „firma.service-now.com“ ohne Schema: https:// ergänzen statt ablehnen.
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[^/:]+:\d+(\/|$)/.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new IntegrationInputError("Die Adresse ist keine gültige URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new IntegrationInputError(`Die Adresse muss mit https:// beginnen (z. B. ${options.example}).`);
  }
  const origin = url.origin.toLowerCase();
  const allowed = (environment[options.allowedOriginsVariable] ?? "").split(",").map((item) => item.trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean);
  if (url.username || url.password) throw new IntegrationInputError("Die Adresse darf keine Zugangsdaten enthalten.");
  if (url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new IntegrationInputError(`Bitte nur die Adresse der Instanz angeben, ohne Pfad (z. B. ${options.example}).`);
  }
  if (allowed.includes(origin)) return origin;
  if (url.protocol !== "https:") throw new IntegrationInputError("Die Verbindung muss HTTPS verwenden.");
  if (url.port) throw new IntegrationInputError("Ein eigener Port ist nicht erlaubt.");
  if (!options.hostPattern.test(url.hostname)) {
    throw new IntegrationInputError(`Erlaubt sind nur ${options.systemLabel}-Instanzen der Form ${options.example}.`);
  }
  return origin;
}

/** Typ suchen: per ID, ID-Endung („firma:ct-app“) oder Name. */
export function findComponentType(state: Pick<SidebarState, "componentTypes">, ...candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    const found = state.componentTypes.find((type) => !type.isAbstract
      && (type.id === candidate || type.id.endsWith(`:${candidate}`) || type.name.toLowerCase() === candidate.toLowerCase()));
    if (found) return found.id;
  }
  return undefined;
}

/**
 * Nur fachliche EAM-Typen lassen sich aus einer CMDB befüllen – keine BPMN-Elemente (Ereignisse, Gateways, Pools …)
 * und keine abstrakten Typen.
 */
export function isMappableComponentType(type: { isAbstract?: boolean; category?: string; layer?: string }): boolean {
  return !type.isAbstract && type.category?.toUpperCase() !== "BPMN" && type.layer?.toUpperCase() !== "BPMN";
}

export function isMappableConnectionType(type: { category?: string }): boolean {
  return type.category?.toUpperCase() !== "BPMN";
}

export function findConnectionType(state: Pick<SidebarState, "connectionTypes">, ...candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    const found = state.connectionTypes.find((type) =>
      type.id === candidate || type.id.endsWith(`:${candidate}`) || type.name.toLowerCase() === candidate.toLowerCase());
    if (found) return found.id;
  }
  return undefined;
}

/** Felder nur vorschlagen, wenn ein zugeordneter Typ die Eigenschaft auch hat. */
export function suggestFieldMappings(state: Pick<SidebarState, "componentTypes">, classMappings: ClassMapping[], candidates: Array<[string, string]>): FieldMapping[] {
  const mappedTypes = new Set(classMappings.map((mapping) => mapping.componentTypeId));
  const keys = new Set(state.componentTypes.filter((type) => mappedTypes.has(type.id)).flatMap((type) => type.customPropertyKeys ?? []));
  return candidates.filter(([, property]) => keys.has(property)).map(([field, property]) => ({ field, property }));
}

/** Für zusammengesetzte Wörter: „ServiceNow-Abgleich“, „Jira-Assets-Abgleich“. */
export function compoundLabel(provider: Pick<IntegrationProvider, "label">): string {
  return provider.label.replace(/\s+/g, "-");
}
