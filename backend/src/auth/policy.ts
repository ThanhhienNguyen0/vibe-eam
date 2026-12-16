/**
 * Rechte-Vokabular und Policy (REQ-24, Ausbau #152). Reine Datei ohne Abhängigkeiten:
 * Backend (Prüfung) und Frontend (Anzeige) nutzen dieselbe Quelle.
 *
 * Ein Recht ist „Ressource:Aktion“, bei Komponenten und Verbindungen zusätzlich je Typ:
 *   component:create:*        alle Komponententypen anlegen
 *   component:create:<typId>  nur diesen Typ anlegen
 *   diagram:update            Diagramme bearbeiten
 * Lesen dürfen alle Rollen einer Firma (vertrauliche Bereiche folgen mit #154).
 * Rechte sind additiv; was nicht erlaubt ist, ist verboten (deny by default).
 */

/** Systemrollen: in jeder Firma gleich, nicht änderbar und nicht löschbar. */
export const ROLES = ["Admin", "Architect", "Modeler", "Viewer"] as const;
export type Role = typeof ROLES[number];

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && ROLES.some((role) => role === value);
}

export const RESOURCES = [
  "component", "connection", "diagram", "catalog", "folder",
  "componentType", "connectionType", "connectionRule", "viewpoint",
  "import", "model", "audit", "users", "integration"
] as const;
export type Resource = typeof RESOURCES[number];

export const CRUD = ["create", "update", "delete"] as const;
export type Action = "create" | "update" | "deleteOwn" | "delete" | "run" | "import" | "read" | "manage";

/**
 * Inhalte, bei denen es zusätzlich „Eigene löschen“ gibt: nur löschen, was man selbst angelegt hat
 * (laut Audit-Protokoll). „Löschen“ schließt „Eigene löschen“ ein.
 */
export const OWNABLE = ["create", "update", "deleteOwn", "delete"] as const;

/** Welche Aktionen es je Ressource gibt (Grundlage für Matrix, Validierung und Tests). */
export const RESOURCE_ACTIONS: Readonly<Record<Resource, readonly Action[]>> = {
  component: OWNABLE,
  connection: OWNABLE,
  diagram: OWNABLE,
  catalog: OWNABLE,
  folder: ["update"],
  componentType: CRUD,
  connectionType: CRUD,
  connectionRule: CRUD,
  viewpoint: CRUD,
  import: ["run"],
  model: ["import"],
  audit: ["read"],
  users: ["manage"],
  integration: ["manage"]
};

/** Ressourcen, deren Rechte je Komponenten- bzw. Verbindungstyp vergeben werden können. */
export const TYPED_RESOURCES: readonly Resource[] = ["component", "connection"];
export const ALL_TYPES = "*";

export type Grant = string;

export function grantKey(resource: Resource, action: Action, typeId?: string): Grant {
  return TYPED_RESOURCES.includes(resource) ? `${resource}:${action}:${typeId ?? ALL_TYPES}` : `${resource}:${action}`;
}

function allGrants(resources: readonly Resource[], actions?: readonly Action[]): Grant[] {
  return resources.flatMap((resource) => RESOURCE_ACTIONS[resource]
    .filter((action) => !actions || actions.includes(action))
    .map((action) => grantKey(resource, action)));
}

const ARCHITECTURE: readonly Resource[] = ["component", "connection", "diagram", "catalog"];
const METAMODEL: readonly Resource[] = ["componentType", "connectionType", "connectionRule", "viewpoint"];

/** Rechte der Systemrollen. Admin, Architekt und Viewer entsprechen exakt dem Stand vor #152. */
export const SYSTEM_ROLE_GRANTS: Readonly<Record<Role, readonly Grant[]>> = {
  Admin: allGrants(RESOURCES),
  Architect: [...allGrants(ARCHITECTURE), "folder:update", "import:run", "audit:read"],
  // Modellierer: pflegt Inhalte und löscht nur, was er selbst angelegt hat; kein Metamodell.
  Modeler: [...allGrants(["component", "connection", "diagram"], ["create", "update", "deleteOwn"]), "folder:update"],
  Viewer: []
};

export function systemRoleGrants(role: Role): readonly Grant[] {
  return SYSTEM_ROLE_GRANTS[role];
}

/** Bündel der Rechte einer Person – schnell prüfbar. */
export type GrantSet = ReadonlySet<Grant>;

export function grantSet(grants: Iterable<Grant>): GrantSet {
  return new Set(grants);
}

/**
 * Darf das? Für Komponenten/Verbindungen mit `typeId` genau dieser Typ (oder alle Typen);
 * ohne `typeId` reicht ein Recht für irgendeinen Typ (grobe Vorprüfung an der Route).
 */
export function can(grants: GrantSet, resource: Resource, action: Action, typeId?: string): boolean {
  if (!TYPED_RESOURCES.includes(resource)) return grants.has(`${resource}:${action}`);
  if (grants.has(`${resource}:${action}:${ALL_TYPES}`)) return true;
  if (typeId !== undefined) return grants.has(`${resource}:${action}:${typeId}`);
  const prefix = `${resource}:${action}:`;
  for (const grant of grants) if (grant.startsWith(prefix)) return true;
  return false;
}

/**
 * Darf das Element gelöscht werden? Mit „Löschen“ immer, mit „Eigene löschen“ nur, wenn die Person es
 * selbst angelegt hat.
 */
export function canRemove(grants: GrantSet, resource: Resource, typeId: string | undefined, createdByMe: boolean): boolean {
  return can(grants, resource, "delete", typeId) || (createdByMe && can(grants, resource, "deleteOwn", typeId));
}

/**
 * Anforderung einer Route: öffentlich, nur angemeldet (lesen) oder ein bestimmtes Recht.
 * `…:remove` = „Löschen“ oder „Eigene löschen“ (der Handler prüft dann, wem das Element gehört).
 */
export type Requirement = "public" | "read" | `${Resource}:${Action}` | `${Resource}:remove`;

export function meets(grants: GrantSet | null, requirement: Requirement): boolean {
  if (requirement === "public") return true;
  if (!grants) return false;
  if (requirement === "read") return true;
  const [resource, action] = requirement.split(":") as [Resource, Action | "remove"];
  if (action === "remove") return can(grants, resource, "delete") || can(grants, resource, "deleteOwn");
  return can(grants, resource, action);
}

/** Bequeme Sammelrechte für die Oberfläche. */
export function writesArchitecture(grants: GrantSet): boolean {
  return [...ARCHITECTURE, "folder" as const].some((resource) => RESOURCE_ACTIONS[resource].some((action) => can(grants, resource, action)));
}

export function managesMetamodel(grants: GrantSet): boolean {
  return can(grants, "model", "import") || METAMODEL.some((resource) => CRUD.some((action) => can(grants, resource, action)));
}

export const MAX_ROLE_GRANTS = 2000;

/**
 * Prüft eine Rechteliste aus einer Anfrage. Unbekannte Ressourcen/Aktionen werden abgelehnt;
 * Typ-IDs müssen (falls Listen übergeben werden) existieren. Ergebnis ist sortiert und ohne Doppelte.
 */
export function parseGrants(
  input: unknown,
  known?: { componentTypeIds: ReadonlySet<string>; connectionTypeIds: ReadonlySet<string> }
): { grants: Grant[] } | { error: string } {
  if (!Array.isArray(input)) return { error: "Die Rechte müssen eine Liste sein." };
  if (input.length > MAX_ROLE_GRANTS) return { error: "Zu viele Einzelrechte." };
  const result = new Set<Grant>();
  for (const raw of input) {
    if (typeof raw !== "string") return { error: "Ungültiges Recht." };
    const [resource, action, typeId, ...rest] = raw.split(":");
    if (rest.length > 0 && !TYPED_RESOURCES.includes(resource as Resource)) return { error: `Unbekanntes Recht „${raw}“.` };
    if (!(RESOURCES as readonly string[]).includes(resource)) return { error: `Unbekanntes Recht „${raw}“.` };
    const typed = TYPED_RESOURCES.includes(resource as Resource);
    if (!RESOURCE_ACTIONS[resource as Resource].includes(action as Action)) return { error: `Unbekanntes Recht „${raw}“.` };
    if (!typed) {
      if (typeId !== undefined) return { error: `„${raw}“ gilt nicht je Typ.` };
      result.add(`${resource}:${action}`);
      continue;
    }
    // Typ-IDs der Firma enthalten selbst Doppelpunkte („firma:ct-app“) – alles nach der Aktion ist die Typ-ID.
    const id = raw.slice(resource.length + action.length + 2);
    if (!id) return { error: `„${raw}“ braucht einen Typ oder „*“.` };
    if (id !== ALL_TYPES && known) {
      const ids = resource === "component" ? known.componentTypeIds : known.connectionTypeIds;
      if (!ids.has(id)) return { error: "Ein Recht verweist auf einen Typ, den es nicht gibt." };
    }
    result.add(`${resource}:${action}:${id}`);
  }
  // Ein „alle Typen“-Recht macht einzelne Typ-Rechte derselben Aktion überflüssig.
  for (const grant of [...result]) {
    const parts = grant.split(":");
    if (parts.length >= 3 && parts[2] !== ALL_TYPES && result.has(`${parts[0]}:${parts[1]}:${ALL_TYPES}`)) result.delete(grant);
  }
  return { grants: [...result].sort() };
}

/* ── Texte (gemeinsam für Server-Meldungen und Oberfläche) ─────────────────── */

export const ROLE_LABELS: Readonly<Record<Role, string>> = { Admin: "Admin", Architect: "Architekt", Modeler: "Modellierer", Viewer: "Viewer" };

export const RESOURCE_LABELS: Readonly<Record<Resource, string>> = {
  component: "Komponenten",
  connection: "Verbindungen",
  diagram: "Diagramme",
  catalog: "Kataloge",
  folder: "Ordner",
  componentType: "Komponententypen",
  connectionType: "Verbindungstypen",
  connectionRule: "Connection Rules",
  viewpoint: "Viewpoints",
  import: "Excel/CSV-Import",
  model: "Modell-/Metamodell-Import",
  audit: "Protokoll",
  users: "Nutzer & Rollen",
  integration: "Integrationen"
};

const ACTION_VERBS: Readonly<Record<Action, string>> = {
  create: "anlegen", update: "bearbeiten", deleteOwn: "eigene löschen", delete: "löschen", run: "ausführen", import: "importieren", read: "lesen", manage: "verwalten"
};

export function actionLabel(action: Action): string {
  return ACTION_VERBS[action];
}

export function roleLabel(role: string, customName?: string): string {
  return isRole(role) ? ROLE_LABELS[role] : customName ?? role;
}

/** „Deine Rolle „Modellierer“ darf Komponenten vom Typ „Server“ nicht löschen.“ */
export function deniedText(roleName: string, resource: Resource, action: Action, typeName?: string): string {
  const what = typeName && TYPED_RESOURCES.includes(resource)
    ? `${RESOURCE_LABELS[resource]} vom Typ „${typeName}“`
    : RESOURCE_LABELS[resource];
  return `Keine Berechtigung: Deine Rolle „${roleName}“ darf ${what} nicht ${ACTION_VERBS[action]}.`;
}

/** „Deine Rolle „Modellierer“ darf nur selbst angelegte Komponenten vom Typ „Server“ löschen.“ */
export function deniedOwnText(roleName: string, resource: Resource, typeName?: string): string {
  const what = typeName && TYPED_RESOURCES.includes(resource)
    ? `${RESOURCE_LABELS[resource]} vom Typ „${typeName}“`
    : RESOURCE_LABELS[resource];
  return `Keine Berechtigung: Deine Rolle „${roleName}“ darf nur selbst angelegte ${what} löschen.`;
}
