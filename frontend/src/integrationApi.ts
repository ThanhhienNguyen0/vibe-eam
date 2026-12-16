import { useEffect, useReducer } from "react";
import { API_ROOT, apiRequest } from "./authApi";
import type { ImportPreview } from "./transferApi";

/** #157: Schnittstellen zu CMDBs (nur lesend, Quellsystem → EAM): ServiceNow und Jira Assets. */
export interface ClassMapping { className: string; componentTypeId: string }
export interface RelationMapping { relationType: string; connectionTypeId: string }
/** Feld eines CIs (z. B. owned_by) → Eigenschaft im EAM (z. B. owner). */
export interface FieldMapping { field: string; property: string }
export type AuthMode = "basic" | "oauth" | "token";

/** „Andere CMDB“: wo im JSON die Einträge und Beziehungen stehen (Pfade relativ zur Basisadresse, Felder als Punkt-Pfad). */
export interface RestSourceConfig {
  itemsPath: string;
  itemsList: string;
  idField: string;
  nameField: string;
  classField: string;
  descriptionField: string;
  nextField: string;
  relationsPath: string;
  relationsList: string;
  relationFromField: string;
  relationToField: string;
  relationTypeField: string;
}

export interface ServiceNowSettings {
  authMode: AuthMode;
  autoSync: boolean;
  classMappings: ClassMapping[];
  relationMappings: RelationMapping[];
  fieldMappings: FieldMapping[];
  filter: string;
  maxItems: number;
  /** Nur bei „Andere CMDB“ (REST/JSON). */
  source?: RestSourceConfig;
  /** Letzte erfolgreiche Verbindung mit genau diesem Zugang – setzt nur der Server. */
  verifiedAt?: string;
}

export interface SyncSummary {
  created?: number;
  changed?: number;
  skipped?: number;
  unchanged?: number;
  removed?: number;
  automatic?: boolean;
  /** Fehlermeldung des letzten (automatischen) Versuchs. */
  error?: string;
  attemptedAt?: string;
}

export interface SyncHistoryEntry {
  at: string;
  actor: string;
  automatic: boolean;
  succeeded: boolean;
  created?: number;
  changed?: number;
  removed?: number;
  skipped?: number;
  error?: string;
}

export interface PlannedRemoval { kind: "component" | "connection"; id: string; label: string; attachedConnections: number; error?: string }

export interface ServiceNowConfig {
  configured: boolean;
  version: number;
  instanceUrl: string;
  username: string;
  hasPassword: boolean;
  settings: ServiceNowSettings;
  lastSyncAt: string | null;
  lastSyncSummary: SyncSummary | null;
  /** Die letzten Abgleiche, neueste zuerst. */
  syncHistory: SyncHistoryEntry[];
  canManage: boolean;
  canSync: boolean;
  /** Was an der gespeicherten Zuordnung nicht mehr zum Metamodell passt (z. B. gelöschter Typ). */
  mappingIssues?: string[];
}

export type IntegrationStatusTone = "off" | "warn" | "ok";

/**
 * SN-01/SN-03: „Eingerichtet“ erst, wenn die Verbindung mit diesem Zugang einmal funktioniert hat und die Zuordnung
 * vollständig ist. Sonst „nicht geprüft“ bzw. „Zuordnung unvollständig“.
 */
export function integrationStatus(config: Pick<ServiceNowConfig, "configured" | "settings" | "lastSyncAt" | "mappingIssues"> | null | undefined): { label: string; tone: IntegrationStatusTone } {
  if (!config?.configured) return { label: "Nicht eingerichtet", tone: "off" };
  if ((config.mappingIssues ?? []).length > 0) return { label: "Zuordnung unvollständig", tone: "warn" };
  if (!config.settings.verifiedAt && !config.lastSyncAt) return { label: "Gespeichert, nicht geprüft", tone: "warn" };
  return { label: "Eingerichtet", tone: "ok" };
}

/** SN-05: Nur fachliche EAM-Typen lassen sich aus einer CMDB befüllen – keine BPMN-Elemente und keine abstrakten Typen. */
export function isMappableComponentType(type: { isAbstract?: boolean; category?: string; layer?: string }): boolean {
  return !type.isAbstract && type.category?.toUpperCase() !== "BPMN" && type.layer?.toUpperCase() !== "BPMN";
}

export function isMappableConnectionType(type: { category?: string }): boolean {
  return type.category?.toUpperCase() !== "BPMN";
}

export interface ServiceNowForm {
  instanceUrl: string;
  username: string;
  /** Leer = gespeichertes Passwort behalten (nur bei gleicher Adresse und gleichem Benutzer). */
  password: string;
}

export interface ServiceNowPreview extends Omit<ImportPreview, "fileName" | "format"> {
  instanceUrl: string;
  sourceHash: string;
  source: { items: number; relations: number };
  warnings: string[];
  removals: PlannedRemoval[];
  removableCount: number;
  removalBlockedReason: string | null;
}

/** #157: angebundene Quellsysteme. */
export type IntegrationKind = "servicenow" | "jira-assets" | "rest";
export const INTEGRATION_KINDS: IntegrationKind[] = ["servicenow", "jira-assets", "rest"];

export function integrationApiFor(kind: IntegrationKind) {
  const base = `${API_ROOT}/integrations/${kind}`;
  return {
    get: () => apiRequest<ServiceNowConfig>(base),
    save: (form: ServiceNowForm, settings: ServiceNowSettings, version: number) =>
      apiRequest<{ version: number; verificationError: string | null }>(base, { method: "PUT", body: JSON.stringify({ ...form, settings, version }) }),
    test: (form: ServiceNowForm, authMode: AuthMode, source?: RestSourceConfig) =>
      apiRequest<{ ok: true; message: string; verifiedAt: string | null }>(`${base}/test`, { method: "POST", body: JSON.stringify({ ...form, authMode, ...(source ? { source } : {}) }) }),
    preview: () => apiRequest<ServiceNowPreview>(`${base}/preview`, { method: "POST" }),
    commit: (preview: Pick<ServiceNowPreview, "dataRevision" | "sourceHash">, skipInvalid: boolean, removeMissing = false) => {
      const search = new URLSearchParams({ expectedRevision: String(preview.dataRevision), sourceHash: preview.sourceHash });
      if (skipInvalid) search.set("skipInvalid", "true");
      if (removeMissing) search.set("removeMissing", "true");
      return apiRequest<ServiceNowPreview & { applied: boolean; removed: number }>(`${base}/commit?${search.toString()}`, { method: "POST" });
    }
  };
}

/** Texte, Beispiele und Vorschläge je System – die Oberfläche ist sonst für alle gleich. */
export interface ProviderMeta {
  kind: IntegrationKind;
  label: string;
  /** „ServiceNow-Abgleich“, „Jira-Assets-Abgleich“. */
  compound: string;
  title: string;
  description: string;
  /** Kurzname im Umschalter. */
  tabLabel: string;
  /** Erlaubte Anmeldearten; mehr als eine → Umschalter. */
  authModes: AuthMode[];
  /** Kurzbezeichnung der Adresse in der Übersicht („Instanz“, „Jira-Seite“ …). */
  instanceShort: string;
  instanceLabel: string;
  urlPlaceholder: string;
  accountLabel: string;
  /** Geheimnis im Nominativ / Akkusativ: „Das Passwort“ / „den API-Token“. */
  secret: { label: string; nominative: string; accusative: string };
  connectionHint: string;
  mappingHint: string;
  classColumn: string;
  classAria: string;
  classPlaceholder: string;
  addClass: string;
  classHeading: string;
  relationColumn: string;
  relationAria: string;
  relationPlaceholder: string;
  addRelation: string;
  relationHeading: string;
  fieldColumn: string;
  fieldAria: string;
  fieldPlaceholder: string;
  addField: string;
  filterLabel: string;
  filterPlaceholder: string;
  filterHelp: string;
  itemsWord: string;
  classSuggestions: string[];
  relationSuggestions: string[];
  fieldSuggestions: string[];
  externalPrefix: string;
  /** Link auf den Datensatz im Quellsystem. */
  recordUrl: (instanceUrl: string, id: string, relation: boolean) => string | null;
}

/** Vorschläge für die Eingabefelder (Tabellennamen und Beziehungstypen aus dem ServiceNow-Standard). */
export const CLASS_SUGGESTIONS = [
  "cmdb_ci_business_app", "cmdb_ci_appl", "cmdb_ci_service", "cmdb_ci_service_auto", "cmdb_ci_server", "cmdb_ci_linux_server",
  "cmdb_ci_win_server", "cmdb_ci_vm_instance", "cmdb_ci_db_instance", "cmdb_ci_database", "cmdb_ci_cloud_service_account"
];
export const RELATION_SUGGESTIONS = [
  "Depends on::Used by", "Runs on::Runs", "Hosted on::Hosts", "Uses::Used by", "Connects to::Connected by",
  "Sends data to::Receives data from", "Contains::Contained by", "Provides::Provided by"
];
/** Häufige CI-Felder; Referenzen (owned_by, support_group …) kommen als lesbarer Name. */
export const FIELD_SUGGESTIONS = [
  "owned_by", "managed_by", "support_group", "assigned_to", "version", "environment", "os", "operational_status",
  "install_status", "business_criticality", "manufacturer", "vendor", "location", "cost_center", "ip_address", "fqdn"
];

const origin = (instanceUrl: string) => (/^https?:\/\//.test(instanceUrl) ? instanceUrl.replace(/\/+$/, "") : null);

export const PROVIDERS: Record<IntegrationKind, ProviderMeta> = {
  servicenow: {
    kind: "servicenow",
    label: "ServiceNow",
    compound: "ServiceNow",
    title: "ServiceNow CMDB",
    tabLabel: "ServiceNow",
    instanceShort: "Instanz",
    description: "Übernimmt Anwendungen, Server, Datenbanken und ihre Abhängigkeiten aus der CMDB. Die Schnittstelle liest nur – in ServiceNow ändert sich nichts. Bereits übernommene Elemente werden wiedererkannt und aktualisiert.",
    authModes: ["basic", "oauth"],
    instanceLabel: "Adresse der Instanz",
    urlPlaceholder: "https://firma.service-now.com",
    accountLabel: "Benutzer (Integrationskonto, nur Leserechte)",
    secret: { label: "Passwort", nominative: "Das Passwort", accusative: "das Passwort" },
    connectionHint: "Am besten ein eigenes Integrationskonto mit reinen Leserechten (z. B. Rolle cmdb_read) und „Web service access only“ verwenden.",
    mappingHint: "Welche Daten aus der CMDB werden zu welchen Typen im EAM? Unterklassen sind automatisch enthalten (cmdb_ci_server liefert z. B. auch Linux- und Windows-Server).",
    classColumn: "CI-Klasse (Tabelle in ServiceNow)",
    classAria: "CI-Klasse",
    classPlaceholder: "z. B. cmdb_ci_server",
    addClass: "CI-Klasse hinzufügen",
    classHeading: "CI-Klassen",
    relationColumn: "Beziehungstyp in ServiceNow",
    relationAria: "Beziehungstyp",
    relationPlaceholder: "z. B. Depends on::Used by",
    addRelation: "Beziehungstyp hinzufügen",
    relationHeading: "Beziehungstypen",
    fieldColumn: "Feld in ServiceNow",
    fieldAria: "Feld in ServiceNow",
    fieldPlaceholder: "z. B. owned_by",
    addField: "Feld hinzufügen",
    filterLabel: "Filter (Encoded Query, optional)",
    filterPlaceholder: "z. B. operational_status=1",
    filterHelp: "Gilt für jede CI-Klasse. „operational_status=1“ übernimmt nur CIs im Betrieb.",
    itemsWord: "CIs",
    classSuggestions: CLASS_SUGGESTIONS,
    relationSuggestions: RELATION_SUGGESTIONS,
    fieldSuggestions: FIELD_SUGGESTIONS,
    externalPrefix: "servicenow:",
    recordUrl: (instanceUrl, id, relation) => {
      const base = origin(instanceUrl);
      if (!base || !/^[0-9a-f]{32}$/.test(id)) return null;
      return `${base}/nav_to.do?uri=${encodeURIComponent(`${relation ? "cmdb_rel_ci" : "cmdb_ci"}.do?sys_id=${id}`)}`;
    }
  },
  "jira-assets": {
    kind: "jira-assets",
    label: "Jira Assets",
    compound: "Jira-Assets",
    title: "Jira Service Management Assets",
    tabLabel: "Jira Assets",
    instanceShort: "Jira-Seite",
    description: "Übernimmt Objekte (z. B. Anwendungen und Server) und ihre Referenzen aus Assets, der CMDB in Jira Service Management. Die Schnittstelle liest nur – in Jira ändert sich nichts. Bereits übernommene Elemente werden wiedererkannt und aktualisiert.",
    authModes: ["basic"],
    instanceLabel: "Adresse der Jira-Seite",
    urlPlaceholder: "https://firma.atlassian.net",
    accountLabel: "E-Mail-Adresse (Atlassian-Konto)",
    secret: { label: "API-Token", nominative: "Der API-Token", accusative: "den API-Token" },
    connectionHint: "API-Token unter id.atlassian.com → Sicherheit → „API-Token erstellen“. Das Konto braucht Leserechte auf die Objektschemata in Assets.",
    mappingHint: "Welche Objekttypen aus Assets werden zu welchen Typen im EAM? Untertypen sind automatisch enthalten. Beziehungen sind in Assets Referenz-Attribute (z. B. „Depends on“).",
    classColumn: "Objekttyp in Assets",
    classAria: "Objekttyp",
    classPlaceholder: "z. B. Server",
    addClass: "Objekttyp hinzufügen",
    classHeading: "Objekttypen",
    relationColumn: "Referenz-Attribut in Assets",
    relationAria: "Referenz-Attribut",
    relationPlaceholder: "z. B. Depends on",
    addRelation: "Referenz-Attribut hinzufügen",
    relationHeading: "Referenz-Attribute",
    fieldColumn: "Attribut in Assets",
    fieldAria: "Attribut in Assets",
    fieldPlaceholder: "z. B. Owner",
    addField: "Attribut hinzufügen",
    filterLabel: "Filter (AQL, optional)",
    filterPlaceholder: "z. B. Status = \"Aktiv\"",
    filterHelp: "Gilt für jeden Objekttyp und wird mit AND angehängt. Beispiel: Status = \"Aktiv\".",
    itemsWord: "Objekte",
    classSuggestions: ["Application", "Business Service", "Server", "Virtual Machine", "Database", "Network Device"],
    relationSuggestions: ["Depends on", "Runs on", "Installed on", "Connected to", "Uses", "Hosted on"],
    fieldSuggestions: ["Owner", "Version", "Environment", "Operating System", "Status", "Vendor", "Location", "Criticality"],
    externalPrefix: "jira-assets:",
    // Nicht offiziell dokumentiert; Format der Jira-Oberfläche (Cloud).
    recordUrl: (instanceUrl, id, relation) => {
      const base = origin(instanceUrl);
      if (!base || relation || !/^\d{1,20}$/.test(id)) return null;
      return `${base}/jira/servicedesk/assets/object/${id}`;
    }
  },
  rest: {
    kind: "rest",
    label: "REST-CMDB",
    compound: "REST-CMDB",
    title: "Andere CMDB (REST/JSON)",
    tabLabel: "Andere",
    description: "Für jede CMDB, die ihre Einträge als JSON über eine REST-Schnittstelle ausliefert (z. B. iTop, i-doit, Device42 oder ein eigener Export). Du legst fest, wo Liste, ID, Name und Klasse im JSON stehen. Die Schnittstelle liest nur.",
    authModes: ["token", "basic"],
    instanceShort: "Adresse",
    instanceLabel: "Basisadresse der CMDB",
    urlPlaceholder: "https://cmdb.firma.de/api",
    accountLabel: "Benutzer (nur Leserechte)",
    secret: { label: "Passwort", nominative: "Das Passwort", accusative: "das Passwort" },
    connectionHint: "Nur HTTPS. Adressen im internen Netz sind aus Sicherheitsgründen gesperrt – eine CMDB im eigenen Netz muss der Betrieb freigeben (REST_CMDB_ALLOWED_ORIGINS).",
    mappingHint: "Welche Klassen (Wert im Feld „Klasse“) werden zu welchen Typen im EAM? Groß-/Kleinschreibung egal. Felder sind Punkt-Pfade im JSON, z. B. attributes.owner.",
    classColumn: "Klasse in der CMDB",
    classAria: "Klasse",
    classPlaceholder: "z. B. Server",
    addClass: "Klasse hinzufügen",
    classHeading: "Klassen",
    relationColumn: "Beziehungstyp in der CMDB",
    relationAria: "Beziehungstyp",
    relationPlaceholder: "z. B. depends_on",
    addRelation: "Beziehungstyp hinzufügen",
    relationHeading: "Beziehungstypen",
    fieldColumn: "Feld im JSON (Punkt-Pfad)",
    fieldAria: "Feld im JSON",
    fieldPlaceholder: "z. B. attributes.owner",
    addField: "Feld hinzufügen",
    filterLabel: "Zusätzliche Abfrageparameter (optional)",
    filterPlaceholder: "z. B. status=active",
    filterHelp: "Werden an die erste Abfrage der Einträge angehängt, z. B. status=active&env=prod.",
    itemsWord: "Einträge",
    classSuggestions: ["Application", "Server", "Virtual Machine", "Database", "Service"],
    relationSuggestions: ["depends_on", "runs_on", "connected_to", "uses"],
    fieldSuggestions: ["owner", "version", "environment", "attributes.owner", "attributes.environment"],
    externalPrefix: "rest-cmdb:",
    // Keine allgemeine Adresse für Einzeleinträge bekannt.
    recordUrl: () => null
  }
};

/** System, aus dem ein Element stammt (oder undefined bei eigenen Elementen). */
export function sourceOf(externalId: string | undefined): ProviderMeta | undefined {
  if (!externalId) return undefined;
  return INTEGRATION_KINDS.map((kind) => PROVIDERS[kind]).find((meta) => externalId.startsWith(meta.externalPrefix));
}

/** Link auf den Datensatz im Quellsystem (Eintrag oder Beziehung), sonst null. */
export function sourceLink(instanceUrl: string | undefined, externalId: string | undefined): string | null {
  const meta = sourceOf(externalId);
  if (!meta || !instanceUrl) return null;
  const rest = externalId!.slice(meta.externalPrefix.length);
  const relation = rest.startsWith("rel:");
  return meta.recordUrl(instanceUrl, relation ? rest.slice(4) : rest, relation);
}

/* Gemeinsamer Stand je System für Detail-Panel und Reiter: einmal laden, nach Speichern/Abgleich auffrischen. */
const shared = new Map<IntegrationKind, ServiceNowConfig | null>();
const loading = new Map<IntegrationKind, Promise<void>>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

export function refreshIntegrationInfo(kind?: IntegrationKind): Promise<void> {
  const kinds = kind ? [kind] : INTEGRATION_KINDS;
  return Promise.all(kinds.map((item) => {
    const request = integrationApiFor(item).get()
      .then((config) => { shared.set(item, config); })
      .catch(() => { shared.set(item, null); })
      .finally(() => { loading.delete(item); });
    loading.set(item, request);
    return request;
  })).then(notify);
}

/** Nach Abmelden/Firmenwechsel nichts Fremdes weiterzeigen. */
export function resetIntegrationInfo(): void {
  shared.clear();
  notify();
}

export function useIntegrationInfo(kind: IntegrationKind | undefined): ServiceNowConfig | null {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    listeners.add(rerender);
    if (kind && !shared.has(kind) && !loading.has(kind)) void refreshIntegrationInfo(kind);
    return () => { listeners.delete(rerender); };
  }, [kind]);
  return kind ? shared.get(kind) ?? null : null;
}

/** Eigenschaften eines Typs, die der Abgleich aus dem Quellsystem setzt (nur wenn die Schnittstelle eingerichtet ist). */
export function managedProperties(info: ServiceNowConfig | null, typeKeys: string[]): string[] {
  if (!info?.configured) return [];
  return (info.settings.fieldMappings ?? []).map((mapping) => mapping.property).filter((key) => typeKeys.includes(key));
}
