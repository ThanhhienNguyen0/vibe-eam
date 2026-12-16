import { createContext, useContext, useMemo } from "react";
import {
  can,
  canRemove,
  deniedOwnText,
  deniedText,
  grantSet,
  isRole,
  managesMetamodel,
  systemRoleGrants,
  writesArchitecture,
  type Action,
  type Resource,
  type Role
} from "../../backend/src/auth/policy";

export { ROLES, isRole, type Role } from "../../backend/src/auth/policy";

export const ROLE_LABELS: Record<Role, string> = { Admin: "Admin", Architect: "Architekt", Modeler: "Modellierer", Viewer: "Viewer (nur lesen)" };
export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  Admin: "Kann Nutzer und Rollen, das Metamodell sowie Architektur und Diagramme verwalten.",
  Architect: "Kann Architektur, Beziehungen und Diagramme bearbeiten, aber keine Nutzer oder Rollen verwalten.",
  Modeler: "Kann Komponenten, Verbindungen und Diagramme anlegen und bearbeiten und nur selbst angelegte löschen; kein Metamodell.",
  Viewer: "Kann Architektur und Diagramme ansehen, aber keine Daten verändern."
};

/** #152: Rolle und effektive Rechte der angemeldeten Person (vom Server, geprüft wird dort). */
export interface AccessInfo {
  /** Systemrolle („Admin“ …) oder ID der eigenen Rolle. */
  role: string;
  roleName: string;
  systemRole: boolean;
  permissions: readonly string[];
}

export const AccessContext = createContext<AccessInfo | null>(null);

/** Rechte einer Systemrolle – für Tests und als Rückfall. */
export function systemAccess(role: Role | null): AccessInfo | null {
  return role ? { role, roleName: role, systemRole: true, permissions: systemRoleGrants(role) } : null;
}

/** Anzeigename der Rolle („Modellierer“ bzw. Name der eigenen Rolle). */
export function displayRoleName(access: Pick<AccessInfo, "role" | "roleName" | "systemRole"> | null): string {
  if (!access) return "";
  return access.systemRole && isRole(access.role) ? ROLE_LABELS[access.role].replace(" (nur lesen)", "") : access.roleName;
}

function opensIntegrations(grants: ReturnType<typeof grantSet>): boolean {
  return can(grants, "integration", "manage") || can(grants, "import", "run");
}

export function useAccess() {
  const access = useContext(AccessContext);
  return useMemo(() => {
    const grants = grantSet(access?.permissions ?? []);
    const roleName = displayRoleName(access);
    return {
      /** Irgendein Schreibrecht an Architektur-Inhalten (für allgemeine Bedienelemente). */
      canWrite: writesArchitecture(grants),
      canManageMetamodel: managesMetamodel(grants),
      canManageUsers: can(grants, "users", "manage"),
      canReadAudit: can(grants, "audit", "read"),
      /** #157: Integrationen sehen alle, die den Zugang verwalten oder einen Abgleich starten dürfen. */
      canOpenIntegrations: opensIntegrations(grants),
      /** Feine Prüfung, z. B. `can("component", "delete", typeId)`. */
      can: (resource: Resource, action: Action, typeId?: string) => can(grants, resource, action, typeId),
      /** Darf das Element gelöscht werden? „Löschen“ – oder „Eigene löschen“, wenn die Person es angelegt hat. */
      canRemove: (resource: Resource, typeId: string | undefined, createdByMe: boolean) => canRemove(grants, resource, typeId, createdByMe),
      /** Begründung, wenn nur eigene Elemente gelöscht werden dürfen. */
      whyOwn: (resource: Resource, typeName?: string) => deniedOwnText(roleName, resource, typeName),
      /** Begründung für eine gesperrte Aktion – gleicher Text wie die Server-Meldung. */
      why: (resource: Resource, action: Action, typeName?: string) => deniedText(roleName, resource, action, typeName),
      roleName
    };
  }, [access]);
}

/** #115: Darf die Person diesen Hauptbereich öffnen? (Kataloge sehen alle, die übrigen brauchen ihr Recht.) */
export function canOpenArea(access: Pick<AccessInfo, "permissions"> | null, area: "catalogs" | "metamodel" | "users" | "audit" | "integrations"): boolean {
  if (!access) return false;
  const grants = grantSet(access.permissions);
  if (area === "metamodel") return managesMetamodel(grants);
  if (area === "users") return can(grants, "users", "manage");
  if (area === "audit") return can(grants, "audit", "read");
  if (area === "integrations") return opensIntegrations(grants);
  return true;
}
