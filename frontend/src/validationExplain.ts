import type { ValidationResult } from "./Sidebar/metamodelRules";
import type { SidebarState, ValidationMessage, ValidationSeverity } from "./Sidebar/sidebarTypes";

/**
 * #130: Turns the validation result (local or from the server) into German explanations:
 * what is wrong, what to do, and which elements are affected – by name, never by internal ID.
 * The text is built from the message code and the model data, so it does not depend on the
 * (English) message text of the rule engine. Identical findings are grouped into one entry.
 */

export interface AffectedElement {
  id: string;
  kind: "component" | "connection";
  label: string;
}

export interface ExplainedIssue {
  key: string;
  severity: ValidationSeverity;
  /** What is wrong, in one line. */
  title: string;
  /** What to do about it. */
  action: string;
  /** Elements the finding is about (empty for findings about the whole diagram). */
  elements: AffectedElement[];
  /** How often the finding occurred (equals `elements.length` when it is about elements). */
  count: number;
  /** Technical codes, only for the tooltip / bug reports – not shown as text. */
  codes: string[];
}

export interface ExplainedValidation {
  errors: ExplainedIssue[];
  warnings: ExplainedIssue[];
}

type ExplainState = Pick<
  SidebarState,
  "componentTypes" | "connectionTypes" | "connectionRules" | "viewpoints" | "components" | "connections"
> & Partial<Pick<SidebarState, "validationRules">>;

interface ExplainDiagram {
  viewpointId?: string;
}

const quote = (text: string) => `„${text}“`;

function plural(count: number, singular: string, pluralForm: string): string {
  return count === 1 ? singular : pluralForm;
}

export function explainValidation(result: ValidationResult, state: ExplainState, diagram: ExplainDiagram = {}): ExplainedValidation {
  const componentTypeName = (id?: string) => state.componentTypes.find((type) => type.id === id)?.name;
  const connectionTypeName = (id?: string) => state.connectionTypes.find((type) => type.id === id)?.name;
  const componentType = (id?: string) => quote(componentTypeName(id) ?? "unbekannter Typ");
  const connectionType = (id?: string) => quote(connectionTypeName(id) ?? "unbekannter Verbindungstyp");
  const viewpointName = quote(state.viewpoints.find((item) => item.id === diagram.viewpointId)?.name ?? "dieser Ansicht");
  const componentName = (id: string) => state.components.find((item) => item.id === id)?.name || "Unbenannte Komponente";

  function element(id?: string): AffectedElement | null {
    if (!id) return null;
    const component = state.components.find((item) => item.id === id);
    if (component) return { id, kind: "component", label: quote(component.name || "Unbenannte Komponente") };
    const connection = state.connections.find((item) => item.id === id);
    if (connection) {
      const name = connection.name?.trim() || connectionTypeName(connection.connectionTypeId) || "Verbindung";
      return { id, kind: "connection", label: `${quote(name)}: ${componentName(connection.sourceComponentId)} → ${componentName(connection.targetComponentId)}` };
    }
    return null;
  }

  /** Component types and connection type of a connection, for findings about its combination. */
  function connectionTriple(id?: string) {
    const connection = state.connections.find((item) => item.id === id);
    if (!connection) return null;
    const source = state.components.find((item) => item.id === connection.sourceComponentId);
    const target = state.components.find((item) => item.id === connection.targetComponentId);
    return { source: source?.componentTypeId, type: connection.connectionTypeId, target: target?.componentTypeId };
  }

  const missingComponentTypes = [...result.missingRequiredComponentTypeIds];
  const missingConnectionTypes = [...result.missingRequiredConnectionTypeIds];

  function explain(item: ValidationMessage): Omit<ExplainedIssue, "elements" | "count" | "codes"> & { element: AffectedElement | null } {
    const base = { severity: item.severity, element: null as AffectedElement | null };
    const rule = state.connectionRules.find((candidate) => candidate.id === item.ruleId);
    switch (item.code) {
      case "REQUIRED_CONNECTION_RULE_MISSING": {
        const min = rule?.minOccurrences ?? 1;
        return {
          ...base,
          key: `${item.code}|${item.ruleId}`,
          title: rule
            ? `Pflichtverbindung fehlt: ${componentType(rule.sourceComponentTypeId)} ${connectionType(rule.connectionTypeId)} ${componentType(rule.targetComponentTypeId)}`
            : "Eine vorgeschriebene Verbindung fehlt im Diagramm",
          action: rule
            ? `Ziehe ${min > 1 ? `mindestens ${min} Verbindungen` : "eine Verbindung"} vom Typ ${connectionType(rule.connectionTypeId)} von einer Komponente vom Typ ${componentType(rule.sourceComponentTypeId)} zu einer vom Typ ${componentType(rule.targetComponentTypeId)}.`
            : "Ergänze die fehlende Verbindung im Diagramm."
        };
      }
      case "CONNECTION_RULE_MAX_EXCEEDED":
        return {
          ...base,
          key: `${item.code}|${item.ruleId}`,
          title: rule
            ? `Zu viele Verbindungen ${componentType(rule.sourceComponentTypeId)} ${connectionType(rule.connectionTypeId)} ${componentType(rule.targetComponentTypeId)}`
            : "Zu viele Verbindungen einer Art",
          action: rule?.maxOccurrences !== undefined
            ? `Erlaubt ${plural(rule.maxOccurrences, "ist", "sind")} höchstens ${rule.maxOccurrences}. Entferne die überzähligen Verbindungen aus dem Diagramm.`
            : "Entferne die überzähligen Verbindungen aus dem Diagramm."
        };
      case "REQUIRED_COMPONENT_MISSING": {
        const typeId = missingComponentTypes.shift();
        return {
          ...base,
          key: `${item.code}|${typeId ?? item.id}`,
          title: `Pflichtkomponente fehlt: Die Ansicht ${viewpointName} verlangt eine Komponente vom Typ ${componentType(typeId)}`,
          action: `Füge über die Palette mindestens eine Komponente vom Typ ${componentType(typeId)} hinzu.`
        };
      }
      case "REQUIRED_CONNECTION_MISSING": {
        const typeId = missingConnectionTypes.shift();
        return {
          ...base,
          key: `${item.code}|${typeId ?? item.id}`,
          title: `Pflichtverbindung fehlt: Die Ansicht ${viewpointName} verlangt eine Verbindung vom Typ ${connectionType(typeId)}`,
          action: `Ziehe mindestens eine Verbindung vom Typ ${connectionType(typeId)} zwischen zwei passenden Komponenten.`
        };
      }
      case "VALIDATION_RULE_MIN_OCCURRENCES": {
        const validationRule = state.validationRules?.find((candidate) => candidate.id === item.ruleId);
        if (!validationRule) {
          return { ...base, element: element(item.affectedEntityId), key: `${item.code}|${item.ruleId}`, title: "Eine Modellierungsregel ist nicht erfüllt", action: "Ergänze die fehlende Verbindung an der betroffenen Komponente." };
        }
        const min = validationRule.minOccurrences;
        const amount = min > 1 ? `mindestens ${min} Verbindungen` : "eine Verbindung";
        const outgoing = validationRule.direction === "outgoing";
        return {
          ...base,
          element: element(item.affectedEntityId),
          key: `${item.code}|${item.ruleId}`,
          title: outgoing
            ? `${componentType(validationRule.sourceComponentTypeId)} ohne ausgehende Verbindung ${connectionType(validationRule.requiredConnectionTypeId)} zu ${componentType(validationRule.targetComponentTypeId)}`
            : `${componentType(validationRule.sourceComponentTypeId)} ohne eingehende Verbindung ${connectionType(validationRule.requiredConnectionTypeId)} von ${componentType(validationRule.targetComponentTypeId)}`,
          action: outgoing
            ? `Ziehe ${amount} vom Typ ${connectionType(validationRule.requiredConnectionTypeId)} von der betroffenen Komponente zu einer Komponente vom Typ ${componentType(validationRule.targetComponentTypeId)}.`
            : `Ziehe ${amount} vom Typ ${connectionType(validationRule.requiredConnectionTypeId)} von einer Komponente vom Typ ${componentType(validationRule.targetComponentTypeId)} zur betroffenen Komponente.`
        };
      }
      case "CONNECTION_RULE_DENIED":
      case "CONNECTION_RULE_MISSING": {
        const triple = connectionTriple(item.affectedEntityId);
        return {
          ...base,
          element: element(item.affectedEntityId),
          key: `CONNECTION_RULE|${triple ? `${triple.source}|${triple.type}|${triple.target}` : item.affectedEntityId}`,
          title: triple
            ? `Verbindung laut Metamodell nicht erlaubt: ${componentType(triple.source)} ${connectionType(triple.type)} ${componentType(triple.target)}`
            : "Verbindung laut Metamodell nicht erlaubt",
          action: "Wähle im Detail-Panel einen erlaubten Verbindungstyp oder entferne die Verbindung. Welche Kombinationen erlaubt sind, legt das Metamodell fest."
        };
      }
      case "VIEWPOINT_RULE_DENIED":
      case "VIEWPOINT_CONNECTION_DENIED": {
        const triple = connectionTriple(item.affectedEntityId);
        return {
          ...base,
          element: element(item.affectedEntityId),
          key: `VIEWPOINT_CONNECTION|${triple ? `${triple.source}|${triple.type}|${triple.target}` : item.affectedEntityId}`,
          title: triple
            ? `Verbindung ${componentType(triple.source)} ${connectionType(triple.type)} ${componentType(triple.target)} ist in der Ansicht ${viewpointName} nicht vorgesehen`
            : `Verbindung ist in der Ansicht ${viewpointName} nicht vorgesehen`,
          action: "Entferne die Verbindung aus diesem Diagramm oder ordne dem Diagramm eine Ansicht zu, die sie erlaubt."
        };
      }
      case "VIEWPOINT_COMPONENT_DENIED": {
        const typeId = state.components.find((component) => component.id === item.affectedEntityId)?.componentTypeId;
        return {
          ...base,
          element: element(item.affectedEntityId),
          key: `${item.code}|${typeId ?? item.affectedEntityId}`,
          title: `Komponententyp ${componentType(typeId)} ist in der Ansicht ${viewpointName} nicht vorgesehen`,
          action: "Entferne die Komponente aus diesem Diagramm oder ordne dem Diagramm eine Ansicht zu, die diesen Typ erlaubt."
        };
      }
      case "VIEWPOINT_COMPONENT_HIDDEN":
      case "VIEWPOINT_LAYER_HIDDEN": {
        const typeId = state.components.find((component) => component.id === item.affectedEntityId)?.componentTypeId;
        return {
          ...base,
          element: element(item.affectedEntityId),
          key: `${item.code}|${typeId ?? item.affectedEntityId}`,
          title: item.code === "VIEWPOINT_LAYER_HIDDEN"
            ? `Typ ${componentType(typeId)} liegt außerhalb der sichtbaren Ebenen der Ansicht ${viewpointName}`
            : `Typ ${componentType(typeId)} wird in der Ansicht ${viewpointName} ausgeblendet`,
          action: "Die Komponente bleibt gespeichert, ist mit diesem Ansichtsfilter aber nicht zu sehen. Wähle „Alle Inhalte“, um sie anzuzeigen."
        };
      }
      case "CONNECTION_ENDPOINTS_HIDDEN":
        return {
          ...base,
          element: element(item.affectedEntityId),
          key: item.code,
          title: "Verbindung, deren Start oder Ziel nicht im Diagramm liegt",
          action: "Füge die fehlende Komponente wieder in das Diagramm ein oder entferne die Verbindung aus dem Diagramm."
        };
      case "SELF_CONNECTION":
        return {
          ...base,
          element: element(item.affectedEntityId),
          key: item.code,
          title: "Verbindung führt von einer Komponente zu sich selbst",
          action: "Entferne die Verbindung oder lege sie zwischen zwei verschiedenen Komponenten neu an."
        };
      case "CONNECTION_TYPE_MISSING":
        return {
          ...base,
          element: element(item.affectedEntityId),
          key: item.code,
          title: "Verbindungstyp gibt es nicht mehr",
          action: "Wähle im Detail-Panel der Verbindung einen vorhandenen Verbindungstyp."
        };
      case "SOURCE_MISSING":
      case "TARGET_MISSING":
        return {
          ...base,
          element: element(item.affectedEntityId),
          key: item.code,
          title: item.code === "SOURCE_MISSING" ? "Startkomponente der Verbindung gibt es nicht mehr" : "Zielkomponente der Verbindung gibt es nicht mehr",
          action: "Entferne die Verbindung und lege sie bei Bedarf zwischen vorhandenen Komponenten neu an."
        };
      case "COMPONENT_TYPE_MISSING":
        return {
          ...base,
          element: element(item.affectedEntityId),
          key: item.code,
          title: "Komponententyp gibt es nicht mehr",
          action: "Wähle im Detail-Panel der Komponente einen vorhandenen Typ."
        };
      case "DIAGRAM_COMPONENT_MISSING":
      case "DIAGRAM_CONNECTION_MISSING":
        return {
          ...base,
          key: item.code,
          title: item.code === "DIAGRAM_COMPONENT_MISSING"
            ? "Diagramm verweist auf eine gelöschte Komponente"
            : "Diagramm verweist auf eine gelöschte Verbindung",
          action: "Der Eintrag wird nicht gezeichnet. Lade die Seite neu; bleibt die Meldung bestehen, wende dich an einen Admin."
        };
      case "DIAGRAM_COMPONENT_DUPLICATE":
      case "DIAGRAM_CONNECTION_DUPLICATE":
        return {
          ...base,
          key: item.code,
          title: item.code === "DIAGRAM_COMPONENT_DUPLICATE"
            ? "Eine Komponente ist doppelt im Diagramm eingetragen"
            : "Eine Verbindung ist doppelt im Diagramm eingetragen",
          action: "Lade die Seite neu; bleibt die Meldung bestehen, wende dich an einen Admin."
        };
      case "METAMODEL_MISMATCH":
        return {
          ...base,
          key: item.code,
          title: "Diagramm wurde mit einem anderen Metamodell erstellt",
          action: "Regeln und Typen passen deshalb womöglich nicht. Ein Admin kann das Metamodell im Bereich „Metamodel“ prüfen."
        };
      case "VIEWPOINT_MISSING":
        return {
          ...base,
          key: item.code,
          title: "Die zugeordnete Ansicht gibt es nicht mehr",
          action: "Ordne dem Diagramm im Detail-Panel eine vorhandene Ansicht zu."
        };
      default:
        return {
          ...base,
          element: element(item.affectedEntityId),
          key: `${item.code}|${item.ruleId ?? ""}`,
          title: item.severity === "error" ? "Das Diagramm verletzt eine Regel" : "Hinweis zur Modellierung",
          action: "Prüfe die betroffenen Elemente im Detail-Panel."
        };
    }
  }

  function group(items: ValidationMessage[]): ExplainedIssue[] {
    const byKey = new Map<string, ExplainedIssue>();
    for (const item of items) {
      const { element: affected, ...explained } = explain(item);
      const existing = byKey.get(explained.key);
      if (existing) {
        existing.count += 1;
        if (affected && !existing.elements.some((known) => known.id === affected.id)) existing.elements.push(affected);
        if (!existing.codes.includes(item.code)) existing.codes.push(item.code);
      } else {
        byKey.set(explained.key, { ...explained, elements: affected ? [affected] : [], count: 1, codes: [item.code] });
      }
    }
    return [...byKey.values()];
  }

  return { errors: group(result.errors), warnings: group(result.warnings) };
}
