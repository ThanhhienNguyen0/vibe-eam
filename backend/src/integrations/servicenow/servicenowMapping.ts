import { createHash } from "node:crypto";
import type { ParsedImportFile } from "../../importExport/tabular.js";
import type { ServiceNowSettings } from "./servicenowConfig.js";
import type { ServiceNowSnapshot } from "./servicenowClient.js";

/**
 * Übersetzt einen ServiceNow-Abzug in die Tabellen des Excel/CSV-Imports (#157). So gelten dieselben
 * Regeln wie beim Dateiimport: Vorschau, Metamodellprüfung, Rechte je Typ, Audit.
 * Abgleich über die Externe ID „servicenow:<sys_id>“ – umbenannte CIs werden aktualisiert, nicht doppelt angelegt.
 */
export const EXTERNAL_PREFIX = "servicenow:";
export const RELATION_PREFIX = "servicenow:rel:";

export function ciExternalId(sysId: string): string {
  return `${EXTERNAL_PREFIX}${sysId}`;
}

export function isServiceNowExternalId(externalId: string | undefined): boolean {
  return !!externalId?.startsWith(EXTERNAL_PREFIX);
}

export function snapshotToImportFile(snapshot: ServiceNowSnapshot, settings: ServiceNowSettings): ParsedImportFile {
  const componentType = new Map(settings.classMappings.map((mapping) => [mapping.className, mapping.componentTypeId]));
  const connectionType = new Map(settings.relationMappings.map((mapping) => [mapping.relationType, mapping.connectionTypeId]));
  const items = [...snapshot.items].sort((a, b) => a.name.localeCompare(b.name, "de") || a.sysId.localeCompare(b.sysId));
  const elements = [
    ["Externe ID", "Typ", "Name", "Beschreibung"],
    // Ein CI ohne Namen wird nicht verschluckt, sondern erscheint in der Vorschau als Fehler.
    ...items.map((item) => [ciExternalId(item.sysId), componentType.get(item.mappedClass) ?? "", item.name, item.description])
  ];
  const relations = [
    ["Externe ID", "Typ", "Quelle", "Ziel"],
    ...[...snapshot.relations]
      .sort((a, b) => a.sysId.localeCompare(b.sysId))
      .map((relation) => [`${RELATION_PREFIX}${relation.sysId}`, connectionType.get(relation.relationType) ?? "", ciExternalId(relation.parent), ciExternalId(relation.child)])
  ];
  return { elements, ...(relations.length > 1 ? { relations } : {}) };
}

/** Fingerabdruck des Abzugs: der Commit übernimmt nur, was in der Vorschau zu sehen war. */
export function snapshotHash(file: ParsedImportFile): string {
  return createHash("sha256").update(JSON.stringify(file)).digest("hex");
}
