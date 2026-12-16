import { can, deniedText, roleLabel } from "../auth/policy.js";
import type { SidebarState } from "../Sidebar/sidebarTypes.js";
import { currentPrincipal } from "../tenant.js";
import type { Denied } from "./importPlan.js";

/**
 * #152: Zeilen, die die importierende Person nicht ändern darf, werden als Fehler markiert.
 * Gemeinsam für Datei-Import und ServiceNow-Abgleich (#157).
 */
export function deniedForCurrentPrincipal(state: SidebarState): Denied {
  const principal = currentPrincipal();
  return (resource, action, typeId) => {
    if (!principal || can(principal.grants, resource, action, typeId)) return null;
    const types: Array<{ id: string; name: string }> = resource === "component" ? state.componentTypes : state.connectionTypes;
    return deniedText(roleLabel(principal.role, principal.roleName), resource, action, types.find((type) => type.id === typeId)?.name);
  };
}
