import { ALL_TYPES, RESOURCE_LABELS, TYPED_RESOURCES, actionLabel, type Action, type Grant, type Resource } from "../../backend/src/auth/policy";

/**
 * #152: Rechte-Matrix für den Rollen-Editor (rein, ohne DOM). Zeilen = Ressource (bei Komponenten und
 * Verbindungen je Typ), Spalten = Aktion. „Alle Typen“ setzt ein `…:*`-Recht, das einzelne Typen umfasst.
 */

export interface MatrixRow {
  key: string;
  label: string;
  resource: Resource;
  /** Bei Komponenten/Verbindungen: Typ-ID oder „*“ für alle Typen. */
  typeId?: string;
  actions: readonly Action[];
  /** Eingerückte Zeile eines einzelnen Typs. */
  nested?: boolean;
}

export interface MatrixGroup {
  title: string;
  hint?: string;
  rows: MatrixRow[];
}

const CRUD: readonly Action[] = ["create", "update", "delete"];
/** Inhalte mit zusätzlich „Eigene löschen“ (nur selbst Angelegtes). */
const OWNABLE: readonly Action[] = ["create", "update", "deleteOwn", "delete"];

/** Spalten der Matrix. Sonderrechte haben genau eine Aktion und stehen in der Spalte „Erlaubt“. */
export const MATRIX_COLUMNS: ReadonlyArray<{ action: Action; label: string; hint?: string }> = [
  { action: "create", label: "Anlegen" },
  { action: "update", label: "Bearbeiten" },
  { action: "deleteOwn", label: "Eigene löschen", hint: "Nur löschen, was die Person selbst angelegt hat" },
  { action: "delete", label: "Löschen" }
];

export function matrixGroups(
  componentTypes: ReadonlyArray<{ id: string; name: string }>,
  connectionTypes: ReadonlyArray<{ id: string; name: string }>
): MatrixGroup[] {
  const typed = (resource: Resource, types: ReadonlyArray<{ id: string; name: string }>, allLabel: string): MatrixRow[] => [
    { key: `${resource}:*`, label: allLabel, resource, typeId: ALL_TYPES, actions: OWNABLE },
    ...[...types].sort((a, b) => a.name.localeCompare(b.name, "de")).map((type) => ({
      key: `${resource}:${type.id}`, label: type.name, resource, typeId: type.id, actions: OWNABLE, nested: true
    }))
  ];
  return [
    { title: "Komponenten", hint: "je Komponententyp", rows: typed("component", componentTypes, "Alle Komponententypen") },
    { title: "Verbindungen", hint: "je Verbindungstyp", rows: typed("connection", connectionTypes, "Alle Verbindungstypen") },
    {
      title: "Inhalte",
      rows: [
        { key: "diagram", label: "Diagramme", resource: "diagram", actions: OWNABLE },
        { key: "catalog", label: "Kataloge", resource: "catalog", actions: OWNABLE },
        { key: "folder", label: "Ordner im Navigationsbaum", resource: "folder", actions: ["update"] }
      ]
    },
    {
      title: "Metamodell",
      rows: (["componentType", "connectionType", "connectionRule", "viewpoint"] as const).map((resource) => ({
        key: resource, label: RESOURCE_LABELS[resource], resource, actions: CRUD
      }))
    },
    {
      title: "Sonderrechte",
      rows: [
        { key: "import", label: "Excel/CSV-Import", resource: "import", actions: ["run"] },
        { key: "model", label: "Ganzes Modell oder Metamodell importieren (ersetzt Daten)", resource: "model", actions: ["import"] },
        { key: "audit", label: "Protokoll lesen", resource: "audit", actions: ["read"] },
        { key: "users", label: "Nutzer & Rollen verwalten", resource: "users", actions: ["manage"] },
        { key: "integration", label: "Integrationen verwalten (z. B. Zugang zu ServiceNow oder Jira Assets)", resource: "integration", actions: ["manage"] }
      ]
    }
  ];
}

const keyOf = (resource: Resource, action: Action, typeId?: string): Grant =>
  TYPED_RESOURCES.includes(resource) ? `${resource}:${action}:${typeId ?? ALL_TYPES}` : `${resource}:${action}`;

/**
 * Ist das Recht gesetzt – direkt, über „alle Typen“ (`viaAll`) oder als „Eigene löschen“, das in „Löschen“
 * enthalten ist (`implied`)?
 */
export function grantState(grants: readonly Grant[], resource: Resource, action: Action, typeId?: string): { checked: boolean; viaAll: boolean; implied: boolean } {
  if (action === "deleteOwn" && grantState(grants, resource, "delete", typeId).checked) return { checked: true, viaAll: false, implied: true };
  const set = new Set(grants);
  if (!TYPED_RESOURCES.includes(resource)) return { checked: set.has(keyOf(resource, action)), viaAll: false, implied: false };
  const viaAll = typeId !== ALL_TYPES && set.has(keyOf(resource, action, ALL_TYPES));
  return { checked: viaAll || set.has(keyOf(resource, action, typeId)), viaAll, implied: false };
}

function normalized(grants: Iterable<Grant>): Grant[] {
  const set = new Set(grants);
  for (const grant of [...set]) {
    const [resource, action, ...rest] = grant.split(":");
    const typeId = rest.join(":");
    // Ein „alle Typen“-Recht macht einzelne Typ-Rechte derselben Aktion überflüssig.
    if (typeId && typeId !== ALL_TYPES && set.has(`${resource}:${action}:${ALL_TYPES}`)) set.delete(grant);
    // „Löschen“ schließt „Eigene löschen“ ein.
    if (action === "deleteOwn") {
      const covered = typeId
        ? set.has(`${resource}:delete:${typeId}`) || set.has(`${resource}:delete:${ALL_TYPES}`)
        : set.has(`${resource}:delete`);
      if (covered) set.delete(grant);
    }
  }
  return [...set].sort();
}

/** Setzt oder entfernt ein einzelnes Recht. */
export function toggleGrant(grants: readonly Grant[], resource: Resource, action: Action, typeId: string | undefined, on: boolean): Grant[] {
  const key = keyOf(resource, action, typeId);
  const next = new Set(grants);
  if (on) next.add(key);
  else next.delete(key);
  return normalized(next);
}

/** Alle Aktionen einer Zeile an oder aus („Alles“-Knopf je Zeile). */
export function toggleRow(grants: readonly Grant[], row: MatrixRow, on: boolean): Grant[] {
  return row.actions.reduce<Grant[]>((current, action) => toggleGrant(current, row.resource, action, row.typeId, on), [...grants]);
}

/** Kurzbeschreibung einer Rolle für Listen, z. B. „Komponenten: anlegen (2 Typen), bearbeiten (alle Typen)“. */
const ACTION_ORDER: readonly Action[] = ["create", "update", "deleteOwn", "delete", "run", "import", "read", "manage"];
const actionRank = (grant: Grant) => ACTION_ORDER.indexOf(grant.split(":")[1] as Action);

export function summarizeGrants(grants: readonly Grant[]): string[] {
  const parts = new Map<Resource, string[]>();
  const typedCounts = new Map<string, number>();
  // Natürliche Reihenfolge: anlegen, bearbeiten, löschen.
  for (const grant of [...grants].sort((a, b) => actionRank(a) - actionRank(b))) {
    const [resource, action, ...rest] = grant.split(":") as [Resource, Action, ...string[]];
    if (TYPED_RESOURCES.includes(resource)) {
      const typeId = rest.join(":");
      const key = `${resource}:${action}`;
      typedCounts.set(key, typeId === ALL_TYPES ? Number.POSITIVE_INFINITY : (typedCounts.get(key) ?? 0) + 1);
      continue;
    }
    parts.set(resource, [...(parts.get(resource) ?? []), actionLabel(action)]);
  }
  for (const [key, count] of typedCounts) {
    const [resource, action] = key.split(":") as [Resource, Action];
    const scope = count === Number.POSITIVE_INFINITY ? "alle Typen" : count === 1 ? "1 Typ" : `${count} Typen`;
    parts.set(resource, [...(parts.get(resource) ?? []), `${actionLabel(action)} (${scope})`]);
  }
  const order: Resource[] = ["component", "connection", "diagram", "catalog", "folder", "componentType", "connectionType", "connectionRule", "viewpoint", "import", "model", "audit", "users", "integration"];
  return order.filter((resource) => parts.has(resource)).map((resource) => `${RESOURCE_LABELS[resource]}: ${parts.get(resource)!.join(", ")}`);
}
