import { ALL_TYPES, can, deniedText, grantSet, isRole, roleLabel, systemRoleGrants, TYPED_RESOURCES, type Action, type Grant, type GrantSet, type Resource } from "./policy.js";
import type { PublicUser, StoredUser } from "./authTypes.js";
import { AuthHttpError } from "./authErrors.js";
import { currentPrincipal } from "../tenant.js";

/** #152: Rolle und Rechte einer Person – eigene Rolle vor Systemrolle. */
export function effectiveAccess(user: Pick<StoredUser, "role" | "customRole">): { role: string; roleName: string; systemRole: boolean; grants: Grant[] } {
  if (user.customRole) return { role: user.customRole.id, roleName: user.customRole.name, systemRole: false, grants: [...user.customRole.grants] };
  return { role: user.role, roleName: user.role, systemRole: true, grants: isRole(user.role) ? [...systemRoleGrants(user.role)] : [] };
}

export function publicUser(user: StoredUser): PublicUser {
  const access = effectiveAccess(user);
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    companyId: user.companyId,
    companyName: user.companyName,
    role: access.role,
    roleName: access.roleName,
    systemRole: access.systemRole,
    permissions: access.grants,
    active: user.active !== false
  };
}

/**
 * Keine Rechteausweitung: Jedes Recht der Liste muss die handelnde Person selbst haben.
 * Liefert die Rechte, die ihr fehlen.
 */
export function grantsBeyond(actor: GrantSet, grants: readonly Grant[]): Grant[] {
  return grants.filter((grant) => {
    const [resource, action] = grant.split(":") as [Resource, Action];
    if (!TYPED_RESOURCES.includes(resource)) return !can(actor, resource, action);
    const typeId = grant.slice(resource.length + action.length + 2);
    if (typeId === ALL_TYPES) return !actor.has(`${resource}:${action}:${ALL_TYPES}`);
    return !can(actor, resource, action, typeId);
  });
}

export { grantSet };

/**
 * #152: Feinprüfung im Handler (die Route hat grob geprüft). Wirft 403 mit verständlicher Meldung.
 * Ohne angemeldete Person (interne Aufrufe, Tests ohne Kontext) wird nicht geprüft.
 */
export function assertCan(resource: Resource, action: Action, typeId?: string, typeName?: string): void {
  const principal = currentPrincipal();
  if (!principal) return;
  if (can(principal.grants, resource, action, typeId)) return;
  throw new AuthHttpError(403, deniedText(roleLabel(principal.role, principal.roleName), resource, action, typeName));
}
