import type { ComponentInstance, ConnectionInstance, SidebarState } from "../Sidebar/sidebarTypes.js";
import { readIntegration } from "./integrationStore.js";
import type { IntegrationKind } from "./provider.js";
import { readStoredSettings } from "./settings.js";
import { isIntegrationExternalId } from "./mapping.js";

/**
 * Was aus einem Quellsystem (ServiceNow, Jira Assets …) kommt, wird dort gepflegt (#157). Eine Änderung im EAM ginge beim nächsten Abgleich
 * stillschweigend verloren – deshalb lehnt der Server sie ab, solange die Schnittstelle eingerichtet ist.
 * Frei im EAM bleiben: Diagramme, Ordner, nicht zugeordnete Eigenschaften und eigene Verbindungen.
 */
const same = (a: unknown, b: unknown) => (typeof a === "string" ? a : "") === (typeof b === "string" ? b : "");

/** Eigenschaften, die der Abgleich je Komponententyp setzt; null = Schnittstelle nicht eingerichtet. */
export async function managedPropertiesByType(state: Pick<SidebarState, "componentTypes">, kind: IntegrationKind = "servicenow"): Promise<Map<string, string[]> | null> {
  const stored = await readIntegration(kind);
  if (!stored) return null;
  const properties = readStoredSettings(stored.settings).fieldMappings.map((mapping) => mapping.property);
  return new Map(state.componentTypes.map((type) => [type.id, properties.filter((key) => (type.customPropertyKeys ?? []).includes(key))]));
}

export function lockedComponentFields(existing: ComponentInstance, patch: Record<string, unknown>, managed: Map<string, string[]>): string[] {
  if (!isIntegrationExternalId(existing.externalId)) return [];
  const locked: string[] = [];
  if ("name" in patch && !same(patch.name, existing.name)) locked.push("Name");
  if ("componentTypeId" in patch && !same(patch.componentTypeId, existing.componentTypeId)) locked.push("Typ");
  if ("description" in patch && !same(patch.description, existing.description)) locked.push("Beschreibung");
  if ("externalId" in patch && !same(patch.externalId, existing.externalId)) locked.push("Externe ID");
  if ("properties" in patch && patch.properties && typeof patch.properties === "object") {
    const next = patch.properties as Record<string, unknown>;
    for (const key of managed.get(existing.componentTypeId) ?? []) {
      if (!same(next[key], existing.properties?.[key])) locked.push(key);
    }
  }
  return locked;
}

export function lockedConnectionFields(existing: ConnectionInstance, patch: Record<string, unknown>): string[] {
  if (!isIntegrationExternalId(existing.externalId)) return [];
  const locked: string[] = [];
  if ("connectionTypeId" in patch && !same(patch.connectionTypeId, existing.connectionTypeId)) locked.push("Typ");
  if ("sourceComponentId" in patch && !same(patch.sourceComponentId, existing.sourceComponentId)) locked.push("Quelle");
  if ("targetComponentId" in patch && !same(patch.targetComponentId, existing.targetComponentId)) locked.push("Ziel");
  if ("externalId" in patch && !same(patch.externalId, existing.externalId)) locked.push("Externe ID");
  return locked;
}
