import { API_ROOT, apiRequest } from "./authApi";
import type { ImportPreview } from "./transferApi";

/** #157: ServiceNow-CMDB-Schnittstelle (nur lesend, ServiceNow → EAM). */
export interface ClassMapping { className: string; componentTypeId: string }
export interface RelationMapping { relationType: string; connectionTypeId: string }
export type AuthMode = "basic" | "oauth";

export interface ServiceNowSettings {
  authMode: AuthMode;
  autoSync: boolean;
  classMappings: ClassMapping[];
  relationMappings: RelationMapping[];
  filter: string;
  maxItems: number;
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
  canManage: boolean;
  canSync: boolean;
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

const BASE = `${API_ROOT}/integrations/servicenow`;

export const integrationApi = {
  get: () => apiRequest<ServiceNowConfig>(BASE),
  save: (form: ServiceNowForm, settings: ServiceNowSettings, version: number) =>
    apiRequest<{ version: number }>(BASE, { method: "PUT", body: JSON.stringify({ ...form, settings, version }) }),
  test: (form: ServiceNowForm, authMode: AuthMode) =>
    apiRequest<{ ok: true; message: string }>(`${BASE}/test`, { method: "POST", body: JSON.stringify({ ...form, authMode }) }),
  preview: () => apiRequest<ServiceNowPreview>(`${BASE}/preview`, { method: "POST" }),
  commit: (preview: Pick<ServiceNowPreview, "dataRevision" | "sourceHash">, skipInvalid: boolean, removeMissing = false) => {
    const search = new URLSearchParams({ expectedRevision: String(preview.dataRevision), sourceHash: preview.sourceHash });
    if (skipInvalid) search.set("skipInvalid", "true");
    if (removeMissing) search.set("removeMissing", "true");
    return apiRequest<ServiceNowPreview & { applied: boolean; removed: number }>(`${BASE}/commit?${search.toString()}`, { method: "POST" });
  }
};

/** Vorschläge für die Eingabefelder (Tabellennamen und Beziehungstypen aus dem ServiceNow-Standard). */
export const CLASS_SUGGESTIONS = [
  "cmdb_ci_business_app", "cmdb_ci_appl", "cmdb_ci_service", "cmdb_ci_service_auto", "cmdb_ci_server", "cmdb_ci_linux_server",
  "cmdb_ci_win_server", "cmdb_ci_vm_instance", "cmdb_ci_db_instance", "cmdb_ci_database", "cmdb_ci_cloud_service_account"
];
export const RELATION_SUGGESTIONS = [
  "Depends on::Used by", "Runs on::Runs", "Hosted on::Hosts", "Uses::Used by", "Connects to::Connected by",
  "Sends data to::Receives data from", "Contains::Contained by", "Provides::Provided by"
];

/** Elemente aus ServiceNow tragen die Externe ID „servicenow:<sys_id>“. */
export function isFromServiceNow(externalId: string | undefined): boolean {
  return !!externalId?.startsWith("servicenow:");
}
