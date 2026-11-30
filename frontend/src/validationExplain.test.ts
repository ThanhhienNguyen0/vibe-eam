import { describe, expect, it } from "vitest";
import { validateDiagram, type ValidationResult } from "./Sidebar/metamodelRules";
import type { ComponentType, ConnectionRule, ConnectionType, Diagram, SidebarState, ValidationRule, Viewpoint } from "./Sidebar/sidebarTypes";
import { explainValidation } from "./validationExplain";

const componentType = (id: string, name: string): ComponentType => ({ id, name, color: "#000", icon: "box", description: "", customPropertyKeys: [] });
const connectionType = (id: string, name: string): ConnectionType => ({
  id, name, color: "#000", lineStyle: "solid", allowedSourceTypeIds: [], allowedTargetTypeIds: [], description: ""
});
const connectionRule = (id: string, source: string, type: string, target: string, extra: Partial<ConnectionRule> = {}): ConnectionRule => ({
  id, sourceComponentTypeId: source, connectionTypeId: type, targetComponentTypeId: target,
  allowed: true, required: false, severity: "error", description: `${source} ${type} ${target}.`, rationale: "", ...extra
});

const viewpoint: Viewpoint = {
  id: "vp-full",
  name: "Gesamtsicht",
  description: "",
  stakeholderRole: "",
  allowedComponentTypeIds: [],
  allowedConnectionTypeIds: [],
  requiredComponentTypeIds: ["ct-db"],
  requiredConnectionTypeIds: [],
  requiredConnectionRuleIds: ["rule-app-serves-process"],
  purpose: ""
};

const stakeholderRule: ValidationRule = {
  id: "vr-app-stakeholder",
  name: "Application has responsible stakeholder",
  description: "",
  scope: "metamodel",
  sourceComponentTypeId: "ct-app",
  requiredConnectionTypeId: "conn-responsible",
  targetComponentTypeId: "ct-stakeholder",
  direction: "incoming",
  minOccurrences: 1,
  severity: "warning",
  message: "Application should have at least one responsible Stakeholder.",
  active: true
};

function state(overrides: Partial<SidebarState> = {}): SidebarState {
  return {
    metamodel: { id: "mm", name: "Standard", description: "", version: "1", isActive: true, createdAt: "", updatedAt: "" },
    componentTypes: [
      componentType("ct-app", "Application"),
      componentType("ct-process", "Business Process"),
      componentType("ct-stakeholder", "Stakeholder"),
      componentType("ct-db", "Database")
    ],
    connectionTypes: [connectionType("conn-serves", "serves"), connectionType("conn-responsible", "responsible_for")],
    connectionRules: [
      connectionRule("rule-app-serves-process", "ct-app", "conn-serves", "ct-process"),
      connectionRule("rule-stakeholder-responsible-app", "ct-stakeholder", "conn-responsible", "ct-app")
    ],
    viewpointRules: [],
    validationRules: [stakeholderRule],
    components: [
      { id: "erp", name: "ERP System", componentTypeId: "ct-app", properties: {}, description: "" },
      { id: "crm", name: "CRM", componentTypeId: "ct-app", properties: {}, description: "" },
      { id: "o2c", name: "Order to Cash", componentTypeId: "ct-process", properties: {}, description: "" }
    ],
    connections: [],
    diagrams: [],
    viewpoints: [viewpoint],
    catalogs: [],
    ...overrides
  };
}

const diagram: Diagram = {
  id: "d1",
  name: "Landschaft",
  description: "",
  componentIds: ["erp", "crm", "o2c"],
  connectionIds: [],
  positions: {},
  viewpointId: "vp-full"
};

function explain(model = state(), shown = diagram) {
  return explainValidation(validateDiagram(shown, model), model, shown);
}

const allText = (result: ReturnType<typeof explain>) =>
  [...result.errors, ...result.warnings].map((issue) => [issue.title, issue.action, ...issue.elements.map((element) => element.label)].join(" ")).join("\n");

describe("explainValidation (#130)", () => {
  it("says in German what is missing and what to do", () => {
    const result = explain();
    const missingConnection = result.errors.find((issue) => issue.codes.includes("REQUIRED_CONNECTION_RULE_MISSING"));
    expect(missingConnection?.title).toBe("Pflichtverbindung fehlt: „Application“ „serves“ „Business Process“");
    expect(missingConnection?.action).toBe("Ziehe eine Verbindung vom Typ „serves“ von einer Komponente vom Typ „Application“ zu einer vom Typ „Business Process“.");

    const missingComponent = result.errors.find((issue) => issue.codes.includes("REQUIRED_COMPONENT_MISSING"));
    expect(missingComponent?.title).toBe("Pflichtkomponente fehlt: Die Ansicht „Gesamtsicht“ verlangt eine Komponente vom Typ „Database“");
    expect(missingComponent?.action).toContain("über die Palette");
  });

  it("keeps errors and warnings apart", () => {
    const result = explain();
    expect(result.errors.every((issue) => issue.severity === "error")).toBe(true);
    expect(result.warnings.every((issue) => issue.severity === "warning")).toBe(true);
    expect(result.warnings.map((issue) => issue.codes)).toEqual([["VALIDATION_RULE_MIN_OCCURRENCES"]]);
  });

  it("never shows internal IDs or English engine texts", () => {
    const text = allText(explain());
    for (const id of ["vp-full", "ct-app", "conn-serves", "rule-app-serves-process", "vr-app-stakeholder", "erp", "o2c", "d1"]) {
      expect(text).not.toMatch(new RegExp(`(^|[^\\w-])${id}([^\\w-]|$)`));
    }
    expect(text).not.toMatch(/requires|should|may not|does not exist/);
  });

  it("groups the same finding on several elements into one entry", () => {
    const warning = explain().warnings[0];
    expect(warning.title).toBe("„Application“ ohne eingehende Verbindung „responsible_for“ von „Stakeholder“");
    expect(warning.action).toBe("Ziehe eine Verbindung vom Typ „responsible_for“ von einer Komponente vom Typ „Stakeholder“ zur betroffenen Komponente.");
    expect(warning.count).toBe(2);
    expect(warning.elements.map((element) => element.label)).toEqual(["„ERP System“", "„CRM“"]);
    expect(warning.elements.every((element) => element.kind === "component")).toBe(true);
  });

  it("names a connection that the metamodel does not allow by its ends", () => {
    const model = state({
      connections: [{ id: "c1", name: "", connectionTypeId: "conn-serves", sourceComponentId: "o2c", targetComponentId: "erp", description: "" }]
    });
    const result = explain(model, { ...diagram, viewpointId: undefined, connectionIds: ["c1"] });
    const denied = result.errors.find((issue) => issue.codes.includes("CONNECTION_RULE_MISSING"));
    expect(denied?.title).toBe("Verbindung laut Metamodell nicht erlaubt: „Business Process“ „serves“ „Application“");
    expect(denied?.elements).toEqual([{ id: "c1", kind: "connection", label: "„serves“: Order to Cash → ERP System" }]);
  });

  it("disappears once the problem is fixed", () => {
    const model = state({
      components: [...state().components, { id: "db", name: "Kunden-DB", componentTypeId: "ct-db", properties: {}, description: "" }],
      connections: [{ id: "c1", name: "", connectionTypeId: "conn-serves", sourceComponentId: "erp", targetComponentId: "o2c", description: "" }]
    });
    const result = explain(model, { ...diagram, componentIds: [...diagram.componentIds, "db"], connectionIds: ["c1"] });
    expect(result.errors).toEqual([]);
  });

  it("explains findings that come from the server without the local rule data", () => {
    const server: ValidationResult = {
      valid: false,
      errors: [{ id: "x", severity: "error", code: "SOMETHING_NEW", message: "Internal text 'id-123'.", affectedEntityId: "erp", ruleId: "id-123" }],
      warnings: [],
      missingRequiredComponentTypeIds: [],
      missingRequiredConnectionTypeIds: [],
      missingRequiredConnectionRuleIds: []
    };
    const [issue] = explainValidation(server, state(), diagram).errors;
    expect(issue.title).toBe("Das Diagramm verletzt eine Regel");
    expect(issue.elements.map((element) => element.label)).toEqual(["„ERP System“"]);
    expect(`${issue.title} ${issue.action}`).not.toContain("id-123");
  });
});
