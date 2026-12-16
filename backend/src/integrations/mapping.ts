import { createHash } from "node:crypto";
import type { ParsedImportFile } from "../importExport/tabular.js";
import type { IntegrationSettings, SourceSnapshot } from "./provider.js";

/**
 * Übersetzt einen Abzug aus einem Quellsystem in die Tabellen des Excel/CSV-Imports (#157). So gelten dieselben
 * Regeln wie beim Dateiimport: Vorschau, Metamodellprüfung, Rechte je Typ, Audit.
 * Abgleich über die Externe ID „<präfix><id>“ (z. B. „servicenow:<sys_id>“) – Umbenanntes wird aktualisiert, nicht doppelt angelegt.
 */
export const RELATION_MARK = "rel:";
export const EXTERNAL_PREFIX = "servicenow:";
export const RELATION_PREFIX = `${EXTERNAL_PREFIX}${RELATION_MARK}`;
/** Präfixe aller Anbieter – hier statt in der Anbieterliste, damit das Modell-Backend nichts von Clients laden muss. */
export const EXTERNAL_PREFIXES: Record<string, string> = { servicenow: "servicenow:", "jira-assets": "jira-assets:", rest: "rest-cmdb:" };

export function ciExternalId(sysId: string, prefix = EXTERNAL_PREFIX): string {
  return `${prefix}${sysId}`;
}

export function relationExternalId(id: string, prefix = EXTERNAL_PREFIX): string {
  return `${prefix}${RELATION_MARK}${id}`;
}

export function isServiceNowExternalId(externalId: string | undefined): boolean {
  return !!externalId?.startsWith(EXTERNAL_PREFIX);
}

/** Anbieter, aus dem ein Element stammt (oder undefined bei eigenen Elementen). */
export function integrationKindOf(externalId: string | undefined): string | undefined {
  if (!externalId) return undefined;
  return Object.entries(EXTERNAL_PREFIXES).find(([, prefix]) => externalId.startsWith(prefix))?.[0];
}

export function isIntegrationExternalId(externalId: string | undefined): boolean {
  return integrationKindOf(externalId) !== undefined;
}

/**
 * `propertyKeysByType`: Eigenschaften je Komponententyp. Ein Feld wird nur für Typen befüllt, die die Eigenschaft
 * kennen – sonst bliebe die Spalte leer statt eine Warnung je Eintrag zu erzeugen.
 */
export function snapshotToImportFile(snapshot: SourceSnapshot, settings: IntegrationSettings,
  propertyKeysByType: Map<string, Set<string>> = new Map(), prefix = EXTERNAL_PREFIX): ParsedImportFile {
  const fieldMappings = settings.fieldMappings ?? [];
  const componentType = new Map(settings.classMappings.map((mapping) => [mapping.className, mapping.componentTypeId]));
  const connectionType = new Map(settings.relationMappings.map((mapping) => [mapping.relationType, mapping.connectionTypeId]));
  const items = [...snapshot.items].sort((a, b) => a.name.localeCompare(b.name, "de") || a.id.localeCompare(b.id));
  const elements = [
    ["Externe ID", "Typ", "Name", "Beschreibung", ...fieldMappings.map((mapping) => mapping.property)],
    // Ein Eintrag ohne Namen wird nicht verschluckt, sondern erscheint in der Vorschau als Fehler.
    ...items.map((item) => {
      const typeId = componentType.get(item.mappedClass) ?? "";
      const keys = propertyKeysByType.get(typeId);
      return [ciExternalId(item.id, prefix), typeId, item.name, item.description,
        ...fieldMappings.map((mapping) => (keys?.has(mapping.property) ? item.fields?.[mapping.field] ?? "" : ""))];
    })
  ];
  const relations = [
    ["Externe ID", "Typ", "Quelle", "Ziel"],
    ...[...snapshot.relations]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((relation) => [relationExternalId(relation.id, prefix), connectionType.get(relation.relationType) ?? "", ciExternalId(relation.parent, prefix), ciExternalId(relation.child, prefix)])
  ];
  return { elements, ...(relations.length > 1 ? { relations } : {}) };
}

/** Fingerabdruck des Abzugs: der Commit übernimmt nur, was in der Vorschau zu sehen war. */
export function snapshotHash(file: ParsedImportFile): string {
  return createHash("sha256").update(JSON.stringify(file)).digest("hex");
}
