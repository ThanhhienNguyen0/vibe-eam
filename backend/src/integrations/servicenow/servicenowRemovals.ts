import type { SidebarState } from "../../Sidebar/sidebarTypes.js";
import type { ServiceNowSnapshot } from "./servicenowClient.js";
import { EXTERNAL_PREFIX, RELATION_PREFIX } from "./servicenowMapping.js";

/**
 * Elemente, die aus ServiceNow übernommen wurden, dort aber nicht mehr im Abgleichsumfang liegen
 * (gelöscht, ausgefiltert oder Klasse nicht mehr zugeordnet). Entfernt wird nur auf ausdrücklichen Wunsch.
 */
export interface PlannedRemoval {
  kind: "component" | "connection";
  id: string;
  label: string;
  /** Weitere Verbindungen, die mit der Komponente verschwinden (auch selbst angelegte). */
  attachedConnections: number;
  /** Warum diese Entfernung nicht erlaubt ist (fehlendes Löschrecht). */
  error?: string;
}

export interface RemovalPlan {
  removals: PlannedRemoval[];
  /** Grund, warum gar nichts entfernt werden darf (z. B. unvollständig gelesen). */
  blockedReason?: string;
  /** Stand nach dem Entfernen aller erlaubten Einträge (nie an den Browser). */
  nextState: SidebarState;
}

export type RemovalDenied = (resource: "component" | "connection", typeId: string) => string | null;

export function planRemovals(state: SidebarState, snapshot: Pick<ServiceNowSnapshot, "items" | "relations" | "complete">, denied: RemovalDenied): RemovalPlan {
  const ciIds = new Set(snapshot.items.map((item) => item.sysId));
  const relationIds = new Set(snapshot.relations.map((relation) => relation.sysId));
  const isCi = (externalId?: string) => !!externalId?.startsWith(EXTERNAL_PREFIX) && !externalId.startsWith(RELATION_PREFIX);

  const missingComponents = state.components.filter((item) => isCi(item.externalId) && !ciIds.has(item.externalId!.slice(EXTERNAL_PREFIX.length)));
  const missingComponentIds = new Set(missingComponents.map((item) => item.id));
  const missingConnections = state.connections.filter((item) => item.externalId?.startsWith(RELATION_PREFIX)
    && !relationIds.has(item.externalId.slice(RELATION_PREFIX.length))
    && !missingComponentIds.has(item.sourceComponentId) && !missingComponentIds.has(item.targetComponentId));

  const names = new Map(state.components.map((item) => [item.id, item.name]));
  const removals: PlannedRemoval[] = [
    ...missingComponents.map((item) => {
      const error = denied("component", item.componentTypeId);
      return {
        kind: "component" as const,
        id: item.id,
        label: item.name,
        attachedConnections: state.connections.filter((connection) => connection.sourceComponentId === item.id || connection.targetComponentId === item.id).length,
        ...(error ? { error } : {})
      };
    }),
    ...missingConnections.map((item) => {
      const error = denied("connection", item.connectionTypeId);
      return {
        kind: "connection" as const,
        id: item.id,
        label: `${names.get(item.sourceComponentId) ?? "?"} → ${names.get(item.targetComponentId) ?? "?"}`,
        attachedConnections: 0,
        ...(error ? { error } : {})
      };
    })
  ].sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label, "de"));

  // Schutz vor versehentlichem Massenlöschen: nur bei vollständigem Abzug und wenn überhaupt etwas gelesen wurde.
  const blockedReason = !snapshot.complete
    ? "ServiceNow wurde nicht vollständig gelesen (Obergrenze erreicht). Entfernen ist deshalb gesperrt."
    : snapshot.items.length === 0
      ? "ServiceNow hat keine CIs geliefert. Zum Schutz vor versehentlichem Löschen wird nichts entfernt – Filter und Zuordnung prüfen."
      : undefined;
  if (blockedReason || removals.length === 0) return { removals, blockedReason, nextState: state };

  const removeComponents = new Set(removals.filter((item) => item.kind === "component" && !item.error).map((item) => item.id));
  const removeConnections = new Set([
    ...removals.filter((item) => item.kind === "connection" && !item.error).map((item) => item.id),
    ...state.connections.filter((item) => removeComponents.has(item.sourceComponentId) || removeComponents.has(item.targetComponentId)).map((item) => item.id)
  ]);
  const nextState: SidebarState = {
    ...state,
    components: state.components.filter((item) => !removeComponents.has(item.id)),
    connections: state.connections.filter((item) => !removeConnections.has(item.id)),
    diagrams: state.diagrams.map((diagram) => {
      const touched = diagram.componentIds.some((id) => removeComponents.has(id)) || diagram.connectionIds.some((id) => removeConnections.has(id));
      if (!touched) return diagram;
      return {
        ...diagram,
        componentIds: diagram.componentIds.filter((id) => !removeComponents.has(id)),
        connectionIds: diagram.connectionIds.filter((id) => !removeConnections.has(id)),
        positions: Object.fromEntries(Object.entries(diagram.positions).filter(([id]) => !removeComponents.has(id)))
      };
    })
  };
  return { removals, nextState };
}
