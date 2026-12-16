import { promises as fs } from "node:fs";
import type { FolderTree } from "./folderTree.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ComponentInstance,
  ComponentType,
  ConnectionInstance,
  ConnectionRule,
  ConnectionType,
  Catalog,
  Diagram,
  DiagramPosition,
  MetamodelDefinition,
  MetamodelImportResult,
  Metamodel,
  SidebarState,
  ValidationRule,
  ViewpointRule,
  Viewpoint
} from "./sidebarTypes.js";
import {
  applyMetamodelDefinition,
  extractMetamodelDefinition,
  validateMetamodelDefinition
} from "./metamodelConfig.js";
import { OptimisticLockError, databaseSidebarRepository } from "../persistence/databaseSidebarRepository.js";
import {
  addConnectionToDiagramState,
  assertValidConnectionEndpoints,
  diagramWithContents
} from "../persistence/stateOperations.js";
import { cloneSidebarStateForCompany } from "../persistence/tenantState.js";
import { currentPrincipal, requireCompanyId } from "../tenant.js";
import type { AuditActorInput, AuditEntryInput, AuditPage, AuditQuery } from "../audit/auditTypes.js";
import { diffSidebarStates } from "../audit/auditDiff.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, "../data");
const sidebarFile = path.join(dataDir, "sidebar.json");
const defaultMetamodelFile = path.join(dataDir, "default-metamodel.json");
const defaultMetamodelSourceFile = path.resolve(__dirname, "../../src/data/default-metamodel.json");

const DEFAULT_METAMODEL: Metamodel = {
  id: "mm-sme-eam",
  name: "SME EAM Metamodel",
  description: "Configurable metamodel for a lightweight SME Enterprise Architecture Management prototype.",
  version: "0.2.0",
  isActive: true,
  createdAt: "2026-06-12T00:00:00.000Z",
  updatedAt: "2026-06-12T00:00:00.000Z"
};

const EAM_COMPONENT_TYPES: ComponentType[] = [
  {
    id: "ct-stakeholder",
    name: "Stakeholder",
    color: "#0891b2",
    icon: "user",
    description: "Person or role with an interest in the architecture.",
    customPropertyKeys: ["role", "department"],
    shape: "box",
    category: "EAM",
    layer: "Business",
    isStakeholderRelevant: true
  },
  {
    id: "ct-goal",
    name: "Goal / Objective",
    color: "#16a34a",
    icon: "target",
    description: "Business goal or measurable objective.",
    customPropertyKeys: ["metric", "targetDate"],
    shape: "box",
    category: "EAM",
    layer: "Motivation",
    isStakeholderRelevant: true
  },
  {
    id: "ct-capability",
    name: "Business Capability",
    color: "#0f766e",
    icon: "capability",
    description: "Stable business ability that the organization needs.",
    customPropertyKeys: ["owner", "criticality"],
    shape: "box",
    category: "EAM",
    layer: "Business",
    isStakeholderRelevant: true
  },
  {
    id: "ct-data-object",
    name: "Data Object",
    color: "#7c3aed",
    icon: "data",
    description: "Relevant business or application data object.",
    customPropertyKeys: ["dataOwner", "classification"],
    shape: "datastore",
    category: "EAM",
    layer: "Data"
  },
  {
    id: "ct-technology-node",
    name: "Technology Node",
    color: "#475569",
    icon: "server",
    description: "Infrastructure or runtime node used by applications.",
    customPropertyKeys: ["platform", "environment"],
    shape: "box",
    category: "EAM",
    layer: "Technology"
  },
  {
    id: "ct-org-unit",
    name: "Organizational Unit",
    color: "#c2410c",
    icon: "org",
    description: "Team, department or organizational unit.",
    customPropertyKeys: ["manager"],
    shape: "pool",
    category: "EAM",
    layer: "Business"
  }
];

const EAM_CONNECTION_TYPES: ConnectionType[] = [
  {
    id: "conn-realizes",
    name: "realizes",
    color: "#0f766e",
    lineStyle: "solid",
    allowedSourceTypeIds: ["ct-proc"],
    allowedTargetTypeIds: ["ct-capability"],
    description: "A business process realizes a business capability.",
    category: "EAM",
    directionDescription: "Process to capability"
  },
  {
    id: "conn-serves",
    name: "serves",
    color: "#2563eb",
    lineStyle: "solid",
    allowedSourceTypeIds: ["ct-app"],
    allowedTargetTypeIds: ["ct-proc", "ct-capability"],
    description: "An application serves a process or capability.",
    category: "EAM",
    requiredForSourceTypes: ["ct-app"],
    directionDescription: "Application to business need"
  },
  {
    id: "conn-uses",
    name: "uses",
    color: "#7c3aed",
    lineStyle: "solid",
    allowedSourceTypeIds: ["ct-app"],
    allowedTargetTypeIds: ["ct-data-object"],
    description: "An application uses a data object.",
    category: "EAM",
    directionDescription: "Application to data"
  },
  {
    id: "conn-depends-on",
    name: "depends_on",
    color: "#dc2626",
    lineStyle: "dashed",
    allowedSourceTypeIds: ["ct-app", "ct-data-object", "ct-technology-node"],
    allowedTargetTypeIds: ["ct-app", "ct-technology-node"],
    description: "A component depends on another application or technology node.",
    category: "EAM",
    directionDescription: "Dependent to provider"
  },
  {
    id: "conn-owns",
    name: "owns",
    color: "#c2410c",
    lineStyle: "solid",
    allowedSourceTypeIds: ["ct-stakeholder", "ct-org-unit"],
    allowedTargetTypeIds: ["ct-app", "ct-data-object", "ct-capability"],
    description: "A stakeholder or organizational unit owns an architecture object.",
    category: "EAM",
    directionDescription: "Owner to owned object"
  },
  {
    id: "conn-responsible-for",
    name: "responsible_for",
    color: "#ea580c",
    lineStyle: "solid",
    allowedSourceTypeIds: ["ct-stakeholder", "ct-org-unit"],
    allowedTargetTypeIds: ["ct-app", "ct-proc", "ct-capability"],
    description: "A stakeholder is responsible for an element.",
    category: "EAM",
    directionDescription: "Responsible role to object"
  },
  {
    id: "conn-interested-in",
    name: "interested_in",
    color: "#0891b2",
    lineStyle: "dotted",
    allowedSourceTypeIds: ["ct-stakeholder"],
    allowedTargetTypeIds: ["ct-capability", "ct-goal", "ct-app"],
    description: "A stakeholder is interested in an architecture object.",
    category: "EAM",
    directionDescription: "Stakeholder to interest"
  },
  {
    id: "conn-supports",
    name: "supports",
    color: "#16a34a",
    lineStyle: "solid",
    allowedSourceTypeIds: ["ct-goal", "ct-app"],
    allowedTargetTypeIds: ["ct-capability", "ct-goal"],
    description: "A goal or application supports another goal or capability.",
    category: "EAM",
    directionDescription: "Supporter to supported object"
  },
  {
    id: "conn-reports-to",
    name: "reports_to",
    color: "#64748b",
    lineStyle: "dashed",
    allowedSourceTypeIds: ["ct-stakeholder", "ct-org-unit"],
    allowedTargetTypeIds: ["ct-stakeholder", "ct-org-unit"],
    description: "A reporting relationship between stakeholders or units.",
    category: "EAM",
    directionDescription: "Reporter to accountable role"
  }
];

const EAM_CONNECTION_RULES: ConnectionRule[] = [
  {
    id: "rule-process-realizes-capability",
    sourceComponentTypeId: "ct-proc",
    connectionTypeId: "conn-realizes",
    targetComponentTypeId: "ct-capability",
    allowed: true,
    required: false,
    severity: "error",
    description: "Business Process realizes Business Capability.",
    rationale: "Capabilities are operationalized through business processes.",
    viewpointIds: ["vp-business-owner", "vp-full-architecture"]
  },
  {
    id: "rule-application-serves-process",
    sourceComponentTypeId: "ct-app",
    connectionTypeId: "conn-serves",
    targetComponentTypeId: "ct-proc",
    allowed: true,
    required: true,
    severity: "error",
    description: "Application serves Business Process.",
    rationale: "Applications should be traceable to the business processes they support.",
    viewpointIds: ["vp-business-owner", "vp-full-architecture"],
    minOccurrences: 1
  },
  {
    id: "rule-application-serves-capability",
    sourceComponentTypeId: "ct-app",
    connectionTypeId: "conn-serves",
    targetComponentTypeId: "ct-capability",
    allowed: true,
    required: false,
    severity: "warning",
    description: "Application serves Business Capability.",
    rationale: "A direct application-to-capability relation is useful in management summaries but less precise than process-level mapping.",
    viewpointIds: ["vp-management", "vp-full-architecture"]
  },
  {
    id: "rule-application-uses-data-object",
    sourceComponentTypeId: "ct-app",
    connectionTypeId: "conn-uses",
    targetComponentTypeId: "ct-data-object",
    allowed: true,
    required: true,
    severity: "error",
    description: "Application uses Data Object.",
    rationale: "Application ownership and data dependencies should be visible for SME governance.",
    viewpointIds: ["vp-application-owner", "vp-it-operations", "vp-full-architecture"],
    minOccurrences: 1
  },
  {
    id: "rule-application-depends-technology",
    sourceComponentTypeId: "ct-app",
    connectionTypeId: "conn-depends-on",
    targetComponentTypeId: "ct-technology-node",
    allowed: true,
    required: false,
    severity: "error",
    description: "Application depends_on Technology Node.",
    rationale: "Operational dependencies connect applications to their runtime or infrastructure.",
    viewpointIds: ["vp-application-owner", "vp-it-operations", "vp-full-architecture"]
  },
  {
    id: "rule-application-depends-application",
    sourceComponentTypeId: "ct-app",
    connectionTypeId: "conn-depends-on",
    targetComponentTypeId: "ct-app",
    allowed: true,
    required: false,
    severity: "error",
    description: "Application depends_on Application.",
    rationale: "Application-to-application dependencies are important for impact analysis.",
    viewpointIds: ["vp-application-owner", "vp-full-architecture"]
  },
  {
    id: "rule-data-depends-technology",
    sourceComponentTypeId: "ct-data-object",
    connectionTypeId: "conn-depends-on",
    targetComponentTypeId: "ct-technology-node",
    allowed: true,
    required: false,
    severity: "error",
    description: "Data Object depends_on Technology Node.",
    rationale: "Data objects may depend on storage or platform technology.",
    viewpointIds: ["vp-it-operations", "vp-full-architecture"]
  },
  {
    id: "rule-technology-depends-technology",
    sourceComponentTypeId: "ct-technology-node",
    connectionTypeId: "conn-depends-on",
    targetComponentTypeId: "ct-technology-node",
    allowed: true,
    required: false,
    severity: "error",
    description: "Technology Node depends_on Technology Node.",
    rationale: "Technology dependencies support operations-focused impact analysis.",
    viewpointIds: ["vp-it-operations", "vp-full-architecture"]
  },
  {
    id: "rule-stakeholder-responsible-application",
    sourceComponentTypeId: "ct-stakeholder",
    connectionTypeId: "conn-responsible-for",
    targetComponentTypeId: "ct-app",
    allowed: true,
    required: false,
    severity: "error",
    description: "Stakeholder responsible_for Application.",
    rationale: "Stakeholders are model elements so responsibility is visible in diagrams.",
    viewpointIds: ["vp-business-owner", "vp-application-owner", "vp-full-architecture"]
  },
  {
    id: "rule-stakeholder-responsible-capability",
    sourceComponentTypeId: "ct-stakeholder",
    connectionTypeId: "conn-responsible-for",
    targetComponentTypeId: "ct-capability",
    allowed: true,
    required: false,
    severity: "error",
    description: "Stakeholder responsible_for Business Capability.",
    rationale: "Capability accountability helps SMEs assign ownership.",
    viewpointIds: ["vp-business-owner", "vp-full-architecture"]
  },
  {
    id: "rule-stakeholder-interested-goal",
    sourceComponentTypeId: "ct-stakeholder",
    connectionTypeId: "conn-interested-in",
    targetComponentTypeId: "ct-goal",
    allowed: true,
    required: false,
    severity: "warning",
    description: "Stakeholder interested_in Goal / Objective.",
    rationale: "Stakeholder interests explain why a goal matters.",
    viewpointIds: ["vp-management", "vp-full-architecture"]
  },
  {
    id: "rule-stakeholder-interested-capability",
    sourceComponentTypeId: "ct-stakeholder",
    connectionTypeId: "conn-interested-in",
    targetComponentTypeId: "ct-capability",
    allowed: true,
    required: false,
    severity: "warning",
    description: "Stakeholder interested_in Business Capability.",
    rationale: "Management and business views benefit from explicit stakeholder interest.",
    viewpointIds: ["vp-management", "vp-full-architecture"]
  },
  {
    id: "rule-org-owns-application",
    sourceComponentTypeId: "ct-org-unit",
    connectionTypeId: "conn-owns",
    targetComponentTypeId: "ct-app",
    allowed: true,
    required: false,
    severity: "error",
    description: "Organizational Unit owns Application.",
    rationale: "Application ownership should be assigned to a real organizational unit.",
    viewpointIds: ["vp-application-owner", "vp-full-architecture"]
  },
  {
    id: "rule-org-owns-process",
    sourceComponentTypeId: "ct-org-unit",
    connectionTypeId: "conn-owns",
    targetComponentTypeId: "ct-proc",
    allowed: true,
    required: false,
    severity: "error",
    description: "Organizational Unit owns Business Process.",
    rationale: "Process ownership helps SMEs keep responsibility explicit.",
    viewpointIds: ["vp-business-owner", "vp-full-architecture"]
  },
  {
    id: "rule-goal-supports-capability",
    sourceComponentTypeId: "ct-goal",
    connectionTypeId: "conn-supports",
    targetComponentTypeId: "ct-capability",
    allowed: true,
    required: false,
    severity: "warning",
    description: "Goal / Objective supports Business Capability.",
    rationale: "Goals explain the business intent behind capabilities.",
    viewpointIds: ["vp-management", "vp-full-architecture"]
  }
];

const BPMN_SEQUENCE_PAIRS: Array<[string, string]> = [
  ["ct-event-start", "ct-task"],
  ["ct-task", "ct-task"],
  ["ct-task", "ct-event"],
  ["ct-event", "ct-task"],
  ["ct-task", "ct-gw-xor"],
  ["ct-task", "ct-gw-and"],
  ["ct-task", "ct-gw-or"],
  ["ct-gw-xor", "ct-task"],
  ["ct-gw-and", "ct-task"],
  ["ct-gw-or", "ct-task"],
  ["ct-task", "ct-event-end"]
];

const BPMN_CONNECTION_RULES: ConnectionRule[] = BPMN_SEQUENCE_PAIRS.map(([sourceComponentTypeId, targetComponentTypeId]) => ({
  id: `rule-bpmn-sequence-${sourceComponentTypeId.replace("ct-", "")}-${targetComponentTypeId.replace("ct-", "")}`,
  sourceComponentTypeId,
  connectionTypeId: "conn-seq",
  targetComponentTypeId,
  allowed: true,
  required: false,
  severity: "error",
  description: `Simplified BPMN sequence flow from ${sourceComponentTypeId} to ${targetComponentTypeId}.`,
  rationale: "The BPMN demo supports a deliberately limited set of common sequence-flow transitions.",
  viewpointIds: ["vp-bpmn-demo"]
}));

const DEFAULT_CONNECTION_RULES: ConnectionRule[] = [
  ...EAM_CONNECTION_RULES,
  ...BPMN_CONNECTION_RULES
];

const EAM_VIEWPOINTS: Viewpoint[] = [
  {
    id: "vp-management",
    name: "Management View",
    description: "Executive overview of business-critical architecture elements.",
    stakeholderRole: "Management",
    purpose: "Schnelle Übersicht über geschäftskritische Architekturteile.",
    allowedComponentTypeIds: ["ct-stakeholder", "ct-goal", "ct-capability", "ct-app"],
    allowedConnectionTypeIds: ["conn-interested-in", "conn-supports", "conn-serves"],
    requiredComponentTypeIds: ["ct-capability"],
    requiredConnectionTypeIds: [],
    maxVisibleLayers: 2
  },
  {
    id: "vp-business-owner",
    name: "Business Owner View",
    description: "Business processes, capabilities and supporting applications.",
    stakeholderRole: "Business Owner",
    purpose: "Geschäftsprozesse, Capabilities und unterstützende Anwendungen verstehen.",
    allowedComponentTypeIds: ["ct-capability", "ct-proc", "ct-app", "ct-stakeholder"],
    allowedConnectionTypeIds: ["conn-realizes", "conn-serves", "conn-responsible-for"],
    requiredComponentTypeIds: ["ct-capability"],
    requiredConnectionTypeIds: ["conn-serves"],
    maxVisibleLayers: 2
  },
  {
    id: "vp-application-owner",
    name: "Application Owner View",
    description: "Application, data and technology dependencies.",
    stakeholderRole: "Application Owner",
    purpose: "Anwendungsabhaengigkeiten und Datenabhaengigkeiten verstehen.",
    allowedComponentTypeIds: ["ct-app", "ct-data-object", "ct-technology-node", "ct-stakeholder"],
    allowedConnectionTypeIds: ["conn-uses", "conn-depends-on", "conn-owns", "conn-responsible-for"],
    requiredComponentTypeIds: ["ct-app"],
    requiredConnectionTypeIds: ["conn-uses"],
    maxVisibleLayers: 3
  },
  {
    id: "vp-it-operations",
    name: "IT Operations View",
    description: "Operational dependencies between applications, data and technology.",
    stakeholderRole: "IT Operations",
    purpose: "Technische Betriebsabhaengigkeiten analysieren.",
    allowedComponentTypeIds: ["ct-app", "ct-technology-node", "ct-data-object"],
    allowedConnectionTypeIds: ["conn-depends-on", "conn-uses"],
    requiredComponentTypeIds: ["ct-technology-node"],
    requiredConnectionTypeIds: ["conn-depends-on"],
    maxVisibleLayers: 3
  },
  {
    id: "vp-full-architecture",
    name: "Full Architecture View",
    description: "Complete architecture view for architects.",
    stakeholderRole: "Architect",
    purpose: "Vollständige Sicht für Architekt:innen.",
    allowedComponentTypeIds: ["ct-stakeholder", "ct-goal", "ct-capability", "ct-proc", "ct-app", "ct-data-object", "ct-technology-node", "ct-org-unit"],
    allowedConnectionTypeIds: EAM_CONNECTION_TYPES.map((type) => type.id),
    requiredComponentTypeIds: [],
    requiredConnectionTypeIds: []
  },
  {
    id: "vp-bpmn-demo",
    name: "BPMN Demo View (vereinfacht)",
    description: "Simplified process-flow view for demonstrating BPMN-inspired modelling without claiming full BPMN conformance.",
    stakeholderRole: "Process Designer",
    purpose: "Einen vereinfachten End-to-End-Prozess mit Ereignissen, Aufgaben und Gateways demonstrieren.",
    allowedComponentTypeIds: ["ct-pool", "ct-task", "ct-event-start", "ct-event", "ct-event-end", "ct-gw-xor", "ct-gw-and", "ct-gw-or"],
    allowedConnectionTypeIds: ["conn-seq"],
    requiredComponentTypeIds: ["ct-event-start", "ct-task", "ct-event-end"],
    requiredConnectionTypeIds: ["conn-seq"]
  }
];

function connectionRuleIdsForViewpoint(
  viewpointId: string,
  connectionRules: ConnectionRule[] = DEFAULT_CONNECTION_RULES
): string[] {
  return connectionRules
    .filter((rule) => !rule.viewpointIds || rule.viewpointIds.length === 0 || rule.viewpointIds.includes(viewpointId))
    .map((rule) => rule.id);
}

function derivedViewpointRuleId(viewpointId: string): string {
  const separator = viewpointId.lastIndexOf(":");
  return separator === -1
    ? `vpr-${viewpointId}`
    : `${viewpointId.slice(0, separator + 1)}vpr-${viewpointId.slice(separator + 1)}`;
}

function viewpointRuleFromViewpoint(
  viewpoint: Viewpoint,
  connectionRules: ConnectionRule[] = DEFAULT_CONNECTION_RULES
): ViewpointRule {
  return {
    id: derivedViewpointRuleId(viewpoint.id),
    viewpointId: viewpoint.id,
    allowedComponentTypeIds: viewpoint.allowedComponentTypeIds,
    allowedConnectionTypeIds: viewpoint.allowedConnectionTypeIds,
    allowedConnectionRuleIds: connectionRuleIdsForViewpoint(viewpoint.id, connectionRules),
    requiredComponentTypeIds: viewpoint.requiredComponentTypeIds,
    requiredConnectionTypeIds: viewpoint.requiredConnectionTypeIds,
    requiredConnectionRuleIds: viewpoint.requiredConnectionRuleIds ?? [],
    description: `${viewpoint.name} rule set derived from the stakeholder viewpoint definition.`,
    visibleComponentTypeIds: viewpoint.allowedComponentTypeIds,
    severity: "error"
  };
}

const EAM_VIEWPOINT_RULES: ViewpointRule[] = EAM_VIEWPOINTS.map((viewpoint) => viewpointRuleFromViewpoint(viewpoint));

const EAM_VALIDATION_RULES: ValidationRule[] = [
  {
    id: "vr-application-has-responsible-stakeholder",
    name: "Application has responsible stakeholder",
    description: "Every application should have an accountable stakeholder modelled explicitly.",
    scope: "metamodel",
    sourceComponentTypeId: "ct-app",
    requiredConnectionTypeId: "conn-responsible-for",
    targetComponentTypeId: "ct-stakeholder",
    direction: "incoming",
    minOccurrences: 1,
    severity: "warning",
    message: "Application should have at least one responsible Stakeholder.",
    active: true
  },
  {
    id: "vr-capability-realized-by-process",
    name: "Business Capability is realized",
    description: "Every business capability should be realized by at least one business process.",
    scope: "metamodel",
    sourceComponentTypeId: "ct-capability",
    requiredConnectionTypeId: "conn-realizes",
    targetComponentTypeId: "ct-proc",
    direction: "incoming",
    minOccurrences: 1,
    severity: "warning",
    message: "Business Capability should be realized by at least one Business Process.",
    active: true
  },
  {
    id: "vr-application-serves-process",
    name: "Application serves process",
    description: "Every application should be traceable to at least one supported business process.",
    scope: "metamodel",
    sourceComponentTypeId: "ct-app",
    requiredConnectionTypeId: "conn-serves",
    targetComponentTypeId: "ct-proc",
    direction: "outgoing",
    minOccurrences: 1,
    severity: "warning",
    message: "Application should serve at least one Business Process.",
    active: true
  },
  {
    id: "vr-application-has-technology-dependency",
    name: "Application has technology dependency",
    description: "MVP approximation for data-or-technology dependency quality checks.",
    scope: "metamodel",
    sourceComponentTypeId: "ct-app",
    requiredConnectionTypeId: "conn-depends-on",
    targetComponentTypeId: "ct-technology-node",
    direction: "outgoing",
    minOccurrences: 1,
    severity: "warning",
    message: "Application should depend on at least one Technology Node.",
    active: true
  }
];

const EAM_COMPONENTS: ComponentInstance[] = [
  { id: "comp-head-sales", name: "Head of Sales", componentTypeId: "ct-stakeholder", properties: { role: "Head of Sales" }, description: "Sales leadership stakeholder." },
  { id: "comp-reduce-order-effort", name: "Reduce manual order effort", componentTypeId: "ct-goal", properties: { metric: "Manual effort" }, description: "Goal to reduce manual effort in order handling." },
  { id: "comp-order-management", name: "Order Management", componentTypeId: "ct-capability", properties: { criticality: "high" }, description: "Capability for handling customer orders." },
  { id: "comp-order-to-cash", name: "Order to Cash", componentTypeId: "ct-proc", properties: { owner: "Sales Operations" }, description: "Business process from order entry to payment." },
  { id: "comp-erp-system", name: "ERP System", componentTypeId: "ct-app", properties: { owner: "IT Applications" }, description: "Core ERP application." },
  { id: "comp-invoice-data", name: "Invoice Data", componentTypeId: "ct-data-object", properties: { dataOwner: "Finance" }, description: "Invoice-related data object." },
  { id: "comp-db-cluster", name: "Database Cluster", componentTypeId: "ct-technology-node", properties: { platform: "PostgreSQL" }, description: "Database cluster for ERP data." }
];

const EAM_CONNECTIONS: ConnectionInstance[] = [
  { id: "cx-process-realizes-capability", name: "", connectionTypeId: "conn-realizes", sourceComponentId: "comp-order-to-cash", targetComponentId: "comp-order-management", description: "" },
  { id: "cx-app-serves-process", name: "", connectionTypeId: "conn-serves", sourceComponentId: "comp-erp-system", targetComponentId: "comp-order-to-cash", description: "" },
  { id: "cx-app-uses-data", name: "", connectionTypeId: "conn-uses", sourceComponentId: "comp-erp-system", targetComponentId: "comp-invoice-data", description: "" },
  { id: "cx-app-depends-tech", name: "", connectionTypeId: "conn-depends-on", sourceComponentId: "comp-erp-system", targetComponentId: "comp-db-cluster", description: "" },
  { id: "cx-stakeholder-interested-capability", name: "", connectionTypeId: "conn-interested-in", sourceComponentId: "comp-head-sales", targetComponentId: "comp-order-management", description: "" },
  { id: "cx-stakeholder-responsible-app", name: "", connectionTypeId: "conn-responsible-for", sourceComponentId: "comp-head-sales", targetComponentId: "comp-erp-system", description: "" },
  { id: "cx-goal-supports-capability", name: "", connectionTypeId: "conn-supports", sourceComponentId: "comp-reduce-order-effort", targetComponentId: "comp-order-management", description: "" }
];

const BPMN_COMPONENTS: ComponentInstance[] = [
  { id: "comp-bpmn-order-pool", name: "Order Processing", componentTypeId: "ct-pool", properties: { verantwortlich: "Sales Operations" }, description: "Demo pool for a simplified order approval flow." },
  { id: "comp-bpmn-order-start", name: "Order received", componentTypeId: "ct-event-start", properties: { ausloeser: "Customer order" }, description: "Starts the demo process." },
  { id: "comp-bpmn-capture-order", name: "Capture order", componentTypeId: "ct-task", properties: { rolle: "Sales" }, description: "Capture the incoming customer order." },
  { id: "comp-bpmn-check-limit", name: "Check credit limit", componentTypeId: "ct-task", properties: { rolle: "Finance" }, description: "Check whether automatic approval is possible." },
  { id: "comp-bpmn-approval-gateway", name: "Automatic approval?", componentTypeId: "ct-gw-xor", properties: { bedingung: "Credit limit sufficient" }, description: "Exclusive decision in the simplified demo flow." },
  { id: "comp-bpmn-auto-approve", name: "Approve automatically", componentTypeId: "ct-task", properties: { rolle: "System" }, description: "Automatic approval path." },
  { id: "comp-bpmn-manual-review", name: "Review manually", componentTypeId: "ct-task", properties: { rolle: "Sales Manager" }, description: "Manual review path." },
  { id: "comp-bpmn-order-end", name: "Order approved", componentTypeId: "ct-event-end", properties: { ergebnis: "Approved order" }, description: "Ends the demo process." }
];

const BPMN_CONNECTIONS: ConnectionInstance[] = [
  { id: "cx-bpmn-start-capture", name: "", connectionTypeId: "conn-seq", sourceComponentId: "comp-bpmn-order-start", targetComponentId: "comp-bpmn-capture-order", description: "" },
  { id: "cx-bpmn-capture-check", name: "", connectionTypeId: "conn-seq", sourceComponentId: "comp-bpmn-capture-order", targetComponentId: "comp-bpmn-check-limit", description: "" },
  { id: "cx-bpmn-check-gateway", name: "", connectionTypeId: "conn-seq", sourceComponentId: "comp-bpmn-check-limit", targetComponentId: "comp-bpmn-approval-gateway", description: "" },
  { id: "cx-bpmn-gateway-auto", name: "Credit sufficient", connectionTypeId: "conn-seq", sourceComponentId: "comp-bpmn-approval-gateway", targetComponentId: "comp-bpmn-auto-approve", description: "" },
  { id: "cx-bpmn-gateway-manual", name: "Manual review", connectionTypeId: "conn-seq", sourceComponentId: "comp-bpmn-approval-gateway", targetComponentId: "comp-bpmn-manual-review", description: "" },
  { id: "cx-bpmn-auto-end", name: "", connectionTypeId: "conn-seq", sourceComponentId: "comp-bpmn-auto-approve", targetComponentId: "comp-bpmn-order-end", description: "" },
  { id: "cx-bpmn-manual-end", name: "", connectionTypeId: "conn-seq", sourceComponentId: "comp-bpmn-manual-review", targetComponentId: "comp-bpmn-order-end", description: "" }
];

const STARTER_COMPONENTS: ComponentInstance[] = [...EAM_COMPONENTS, ...BPMN_COMPONENTS];
const STARTER_CONNECTIONS: ConnectionInstance[] = [...EAM_CONNECTIONS, ...BPMN_CONNECTIONS];

const STARTER_DIAGRAMS: Diagram[] = [
  {
    id: "diagram-eam-overview-demo",
    name: "Demo – EAM Gesamtarchitektur",
    description: "End-to-End EAM example connecting stakeholder, goal, capability, process, application, data and technology.",
    componentIds: EAM_COMPONENTS.map((component) => component.id),
    connectionIds: EAM_CONNECTIONS.map((connection) => connection.id),
    metamodelId: DEFAULT_METAMODEL.id,
    viewpointId: "vp-full-architecture",
    positions: {
      "comp-head-sales": { x: -420, y: -120 },
      "comp-reduce-order-effort": { x: -420, y: 60 },
      "comp-order-management": { x: -120, y: -20 },
      "comp-order-to-cash": { x: 160, y: -20 },
      "comp-erp-system": { x: 440, y: -20 },
      "comp-invoice-data": { x: 720, y: -120 },
      "comp-db-cluster": { x: 720, y: 80 }
    }
  },
  {
    id: "diagram-eam-business-demo",
    name: "Demo – EAM Business & Capability",
    description: "Business-oriented variant showing responsibility, process realization and application support.",
    componentIds: ["comp-head-sales", "comp-order-management", "comp-order-to-cash", "comp-erp-system"],
    connectionIds: ["cx-process-realizes-capability", "cx-app-serves-process", "cx-stakeholder-responsible-app"],
    metamodelId: DEFAULT_METAMODEL.id,
    viewpointId: "vp-business-owner",
    positions: {
      "comp-head-sales": { x: -300, y: -120 },
      "comp-order-management": { x: -40, y: -120 },
      "comp-order-to-cash": { x: 220, y: -120 },
      "comp-erp-system": { x: 480, y: -120 }
    }
  },
  {
    id: "diagram-eam-application-data-demo",
    name: "Demo – Application, Data & Technology",
    description: "Application-owner variant showing ownership, data usage and infrastructure dependency.",
    componentIds: ["comp-head-sales", "comp-erp-system", "comp-invoice-data", "comp-db-cluster"],
    connectionIds: ["cx-stakeholder-responsible-app", "cx-app-uses-data", "cx-app-depends-tech"],
    metamodelId: DEFAULT_METAMODEL.id,
    viewpointId: "vp-application-owner",
    positions: {
      "comp-head-sales": { x: -260, y: -100 },
      "comp-erp-system": { x: 20, y: -100 },
      "comp-invoice-data": { x: 320, y: -190 },
      "comp-db-cluster": { x: 320, y: 20 }
    }
  },
  {
    id: "diagram-bpmn-order-approval-demo",
    name: "Demo – BPMN Bestellfreigabe (vereinfacht)",
    description: "Editable BPMN-inspired example with start/end events, tasks and an XOR gateway. It is deliberately not a complete BPMN 2.0 implementation.",
    componentIds: BPMN_COMPONENTS.map((component) => component.id),
    connectionIds: BPMN_CONNECTIONS.map((connection) => connection.id),
    metamodelId: DEFAULT_METAMODEL.id,
    viewpointId: "vp-bpmn-demo",
    positions: {
      "comp-bpmn-order-pool": { x: -80, y: -100, width: 1240, height: 500 },
      "comp-bpmn-order-start": { x: 20, y: 110 },
      "comp-bpmn-capture-order": { x: 150, y: 95 },
      "comp-bpmn-check-limit": { x: 370, y: 95 },
      "comp-bpmn-approval-gateway": { x: 590, y: 110 },
      "comp-bpmn-auto-approve": { x: 760, y: 20 },
      "comp-bpmn-manual-review": { x: 760, y: 210 },
      "comp-bpmn-order-end": { x: 1040, y: 110 }
    }
  }
];

const ELEMENT_DETAIL_COLUMNS = ["externalId", "description", "outgoing", "incoming", "diagrams"];

const STARTER_CATALOGS: Catalog[] = [
  {
    id: "catalog-all-elements", name: "Alle Elemente", kind: "elements",
    description: "Alle Elemente des Modells mit Typ und Ebene.",
    componentTypeIds: [], connectionTypeIds: [], propertyKeys: [], columns: ["type", "layer", "externalId", "description"]
  },
  {
    id: "catalog-applications", name: "Anwendungslandschaft", kind: "elements",
    description: "Anwendungen mit Version, Verantwortlichem und Nutzung in Diagrammen.",
    componentTypeIds: ["ct-app"], connectionTypeIds: [], propertyKeys: ["version", "owner"], columns: ELEMENT_DETAIL_COLUMNS
  },
  {
    id: "catalog-infrastructure", name: "Infrastruktur", kind: "elements",
    description: "Server, Datenbanken und Technologieknoten.",
    componentTypeIds: ["ct-server", "ct-db", "ct-technology-node"], connectionTypeIds: [],
    propertyKeys: ["os", "cpu", "ram", "engine", "version", "platform", "environment"], columns: ["type", "externalId", "description", "incoming"]
  },
  {
    id: "catalog-business", name: "Geschäftsarchitektur", kind: "elements",
    description: "Fähigkeiten, Organisationseinheiten, Stakeholder und Ziele.",
    componentTypeIds: ["ct-capability", "ct-org-unit", "ct-stakeholder", "ct-goal"], connectionTypeIds: [],
    propertyKeys: ["owner", "criticality", "manager", "role", "department", "metric", "targetDate"], columns: ["type", "layer", "description", "outgoing", "incoming"]
  },
  {
    id: "catalog-data", name: "Datenobjekte", kind: "elements",
    description: "Datenobjekte mit Eigentümer und Klassifizierung.",
    componentTypeIds: ["ct-data-object"], connectionTypeIds: [], propertyKeys: ["dataOwner", "classification"], columns: ["externalId", "description", "incoming", "diagrams"]
  },
  {
    id: "catalog-processes", name: "Prozesse (BPMN)", kind: "elements",
    description: "Prozesse, Aufgaben und Services.",
    componentTypeIds: ["ct-proc", "ct-task", "ct-svc"], connectionTypeIds: [], propertyKeys: ["owner", "sla", "verantwortlich"], columns: ["type", "description", "diagrams"]
  },
  {
    id: "catalog-all-relations", name: "Alle Verbindungen", kind: "relations",
    description: "Alle Verbindungen des Modells.",
    componentTypeIds: [], connectionTypeIds: [], propertyKeys: [], columns: ["type", "name", "externalId", "description"]
  },
  {
    id: "catalog-dependencies", name: "Abhängigkeiten", kind: "relations",
    description: "Nutzungs-, Abhängigkeits- und Bereitstellungsbeziehungen.",
    componentTypeIds: [], connectionTypeIds: ["conn-depends-on", "conn-uses", "conn-serves"], propertyKeys: [], columns: ["type", "description"]
  }
];

const defaultState: SidebarState = {
  dataRevision: 0,
  metamodel: DEFAULT_METAMODEL,
  componentTypes: [
    ...EAM_COMPONENT_TYPES,
    {
      id: "ct-app",
      name: "Application",
      color: "#2563eb",
      icon: "app",
      description: "A software application component.",
      customPropertyKeys: ["version", "owner"],
      category: "EAM",
      layer: "Application"
    },
    {
      id: "ct-server",
      name: "Server",
      color: "#475569",
      icon: "server",
      description: "A physical or virtual server.",
      customPropertyKeys: ["os", "cpu", "ram"]
    },
    {
      id: "ct-db",
      name: "Database",
      color: "#7c3aed",
      icon: "db",
      description: "A database system.",
      customPropertyKeys: ["engine", "version"],
      shape: "datastore"
    },
    {
      id: "ct-proc",
      name: "Business Process",
      color: "#0f766e",
      icon: "proc",
      description: "A business process.",
      customPropertyKeys: ["owner", "sla"],
      shape: "process",
      category: "EAM",
      layer: "Business"
    },
    {
      id: "ct-svc",
      name: "Service",
      color: "#c2410c",
      icon: "svc",
      description: "An external or internal service.",
      customPropertyKeys: ["endpoint", "owner"]
    },
    {
      id: "ct-pool",
      name: "Pool",
      color: "#0e7490",
      icon: "box",
      description: "BPMN-Pool / Container für Verantwortungsbereiche.",
      customPropertyKeys: ["verantwortlich"],
      shape: "pool",
      category: "BPMN"
    },
    {
      id: "ct-task",
      name: "Aufgabe",
      color: "#2563eb",
      icon: "box",
      description: "BPMN-Aufgabe / Task.",
      customPropertyKeys: ["rolle"],
      shape: "process",
      category: "BPMN"
    },
    {
      id: "ct-event-start",
      name: "Start-Ereignis",
      color: "#16a34a",
      icon: "box",
      description: "BPMN-Start-Ereignis (dünner Kreis).",
      customPropertyKeys: ["ausloeser"],
      shape: "event-start",
      category: "BPMN"
    },
    {
      id: "ct-event",
      name: "Zwischenereignis",
      color: "#ca8a04",
      icon: "box",
      description: "BPMN-Zwischenereignis (Doppelkreis).",
      customPropertyKeys: ["ereignisart"],
      shape: "event",
      category: "BPMN"
    },
    {
      id: "ct-event-end",
      name: "End-Ereignis",
      color: "#dc2626",
      icon: "box",
      description: "BPMN-End-Ereignis (dicker Kreis).",
      customPropertyKeys: ["ergebnis"],
      shape: "event-end",
      category: "BPMN"
    },
    {
      id: "ct-gw-xor",
      name: "XOR-Gateway",
      color: "#9333ea",
      icon: "box",
      description: "Exklusives Gateway – genau ein Pfad wird gewählt.",
      customPropertyKeys: ["bedingung"],
      shape: "gateway-xor",
      category: "BPMN"
    },
    {
      id: "ct-gw-and",
      name: "AND-Gateway",
      color: "#9333ea",
      icon: "box",
      description: "Paralleles Gateway – alle Pfade werden ausgeführt.",
      customPropertyKeys: [],
      shape: "gateway-and",
      category: "BPMN"
    },
    {
      id: "ct-gw-or",
      name: "OR-Gateway",
      color: "#9333ea",
      icon: "box",
      description: "Inklusives Gateway – ein oder mehrere Pfade.",
      customPropertyKeys: ["bedingung"],
      shape: "gateway-or",
      category: "BPMN"
    }
  ],
  connectionTypes: [
    ...EAM_CONNECTION_TYPES,
    {
      id: "conn-runs",
      name: "runs on",
      color: "#475569",
      lineStyle: "solid",
      allowedSourceTypeIds: ["ct-app"],
      allowedTargetTypeIds: ["ct-server"],
      description: "An application runs on a server."
    },
    {
      id: "conn-dep",
      name: "depends on",
      color: "#dc2626",
      lineStyle: "dashed",
      allowedSourceTypeIds: [],
      allowedTargetTypeIds: [],
      description: "A component depends on another component."
    },
    {
      id: "conn-comm",
      name: "communicates with",
      color: "#2563eb",
      lineStyle: "dotted",
      allowedSourceTypeIds: [],
      allowedTargetTypeIds: [],
      description: "Two components communicate with each other."
    },
    {
      id: "conn-seq",
      name: "Sequenzfluss",
      color: "#172033",
      lineStyle: "solid",
      allowedSourceTypeIds: ["ct-event-start", "ct-task", "ct-event", "ct-gw-xor", "ct-gw-and", "ct-gw-or"],
      allowedTargetTypeIds: ["ct-event-end", "ct-task", "ct-event", "ct-gw-xor", "ct-gw-and", "ct-gw-or"],
      description: "BPMN-Sequenzfluss: Reihenfolge im Prozess. Start hat keinen Eingang, Ende keinen Ausgang, keine Pools.",
      category: "BPMN"
    },
    {
      id: "conn-msg",
      name: "Nachrichtenfluss",
      color: "#0e7490",
      lineStyle: "dashed",
      allowedSourceTypeIds: ["ct-pool", "ct-task", "ct-event-start", "ct-event", "ct-event-end"],
      allowedTargetTypeIds: ["ct-pool", "ct-task", "ct-event-start", "ct-event", "ct-event-end"],
      description: "BPMN-Nachrichtenfluss: Kommunikation zwischen Pools/Teilnehmern.",
      category: "BPMN"
    },
    {
      id: "conn-assoc",
      name: "Assoziation",
      color: "#94a3b8",
      lineStyle: "dotted",
      allowedSourceTypeIds: [],
      allowedTargetTypeIds: [],
      description: "BPMN-Assoziation: verknüpft Artefakte/Daten mit Flusselementen.",
      category: "BPMN"
    }
  ],
  connectionRules: DEFAULT_CONNECTION_RULES,
  viewpointRules: EAM_VIEWPOINT_RULES,
  validationRules: EAM_VALIDATION_RULES,
  components: STARTER_COMPONENTS,
  connections: STARTER_CONNECTIONS,
  diagrams: STARTER_DIAGRAMS,
  viewpoints: EAM_VIEWPOINTS,
  catalogs: STARTER_CATALOGS
};

function upsertById<T extends { id: string }>(items: T[], seeds: T[]): T[] {
  const existingIds = new Set(items.map((item) => item.id));
  return [...items, ...seeds.filter((seed) => !existingIds.has(seed.id))];
}

function localId(id: string): string {
  return id.slice(id.lastIndexOf(":") + 1);
}

function isLegacyConnectionRule(rule: ConnectionRule): boolean {
  return localId(rule.id).startsWith("legacy-rule-");
}

function withoutLegacyConnectionRuleRefs(rule: ViewpointRule): ViewpointRule {
  return {
    ...rule,
    allowedConnectionRuleIds: rule.allowedConnectionRuleIds.filter((id) => !localId(id).startsWith("legacy-rule-")),
    requiredConnectionRuleIds: rule.requiredConnectionRuleIds.filter((id) => !localId(id).startsWith("legacy-rule-"))
  };
}

function normalizeSidebarState(raw: Partial<SidebarState>, seeds: SidebarState = defaultState): SidebarState {
  const metamodel = { ...seeds.metamodel, ...(raw.metamodel ?? {}), updatedAt: raw.metamodel?.updatedAt ?? seeds.metamodel.updatedAt };
  const componentTypes = upsertById(raw.componentTypes ?? [], seeds.componentTypes).map((type) => {
    if (localId(type.id) === "ct-app") return { ...type, category: type.category ?? "EAM", layer: type.layer ?? "Application" };
    if (localId(type.id) === "ct-proc") return { ...type, category: type.category ?? "EAM", layer: type.layer ?? "Business", shape: type.shape ?? "process" };
    if (localId(type.id) === "ct-server") return { ...type, layer: type.layer ?? "Technology" };
    if (localId(type.id) === "ct-db") return { ...type, layer: type.layer ?? "Data" };
    return { ...type, layer: type.layer ?? type.category ?? "Business" };
  });

  const connectionTypes = upsertById(raw.connectionTypes ?? [], seeds.connectionTypes).map((type) => {
    if (localId(type.id) === "conn-dep") {
      return {
        ...type,
        name: type.name === "depends on" ? "depends_on" : type.name,
        directionDescription: type.directionDescription ?? "Dependent to provider"
      };
    }
    return {
      ...type,
      requiredForSourceTypes: type.requiredForSourceTypes ?? [],
      requiredForTargetTypes: type.requiredForTargetTypes ?? []
    };
  });

  const components = upsertById(raw.components ?? [], seeds.components).map((item) => ({ ...item, version: item.version ?? 1 }));
  const connections = upsertById(raw.connections ?? [], seeds.connections).map((item) => ({ ...item, version: item.version ?? 1 }));
  const viewpoints = upsertById(raw.viewpoints ?? [], seeds.viewpoints);
  const persistedConnectionRules = (raw.connectionRules ?? []).filter((rule) => !isLegacyConnectionRule(rule));
  const connectionRules = upsertById(persistedConnectionRules, seeds.connectionRules);
  const derivedViewpointRules = viewpoints.map((viewpoint) => ({
    ...viewpointRuleFromViewpoint(viewpoint, connectionRules),
    allowedConnectionRuleIds: connectionRules
      .filter((rule) => !rule.viewpointIds || rule.viewpointIds.length === 0 || rule.viewpointIds.includes(viewpoint.id))
      .map((rule) => rule.id)
  }));
  const persistedViewpointRules = (raw.viewpointRules ?? []).map(withoutLegacyConnectionRuleRefs);
  const viewpointRules = upsertById(upsertById(persistedViewpointRules, seeds.viewpointRules), derivedViewpointRules);
  const validationRules = upsertById(raw.validationRules ?? [], seeds.validationRules);
  const diagrams = upsertById((raw.diagrams ?? []).map((diagram) => ({
    ...diagram,
    version: diagram.version ?? 1,
    metamodelId: diagram.metamodelId ?? metamodel.id
  })), seeds.diagrams.map((diagram) => ({ ...diagram, metamodelId: metamodel.id })))
    .map((diagram) => ({ ...diagram, version: diagram.version ?? 1 }));

  return {
    dataRevision: raw.dataRevision ?? seeds.dataRevision ?? 0,
    metamodel,
    componentTypes,
    connectionTypes,
    connectionRules,
    viewpointRules,
    validationRules,
    components,
    connections,
    viewpoints,
    diagrams,
    // Seeds only apply while the company has never stored catalogs; deleted starter catalogs stay deleted.
    catalogs: raw.catalogs ?? seeds.catalogs
  };
}

export function buildInitialSidebarStateForCompany(companyId: string, includeExamples = true): SidebarState {
  const source = includeExamples
    ? defaultState
    : { ...defaultState, components: [], connections: [], diagrams: [] };
  return cloneSidebarStateForCompany(source, companyId);
}

export function normalizeSidebarStateForCompany(raw: Partial<SidebarState>, companyId: string): SidebarState {
  return normalizeSidebarState(raw, buildInitialSidebarStateForCompany(companyId));
}

export async function readSidebarState(): Promise<SidebarState> {
  const companyId = requireCompanyId();
  const persisted = await databaseSidebarRepository().read(companyId);
  if (persisted) {
    // Only companies that have never stored catalogs receive that one compatibility backfill.
    // Other persisted states, especially intentional REQ-33 replacements, are returned exactly;
    // a GET must neither resurrect starter entities nor become a competing whole-state write.
    return structuredClone(persisted.catalogs === undefined
      ? normalizeSidebarStateForCompany(persisted, companyId)
      : persisted as SidebarState);
  }

  const initial = buildInitialSidebarStateForCompany(companyId);
  try {
    const stored = await databaseSidebarRepository().write(initial, companyId, {
      actor: { type: "system", label: "Systeminitialisierung" },
      beforeState: null,
      event: {
        action: "system.initialize",
        entityType: "model",
        entityId: companyId,
        summary: "Initiales Unternehmensmodell gespeichert."
      }
    });
    return structuredClone(stored);
  } catch (error) {
    // Beim ersten Laden einer neuen Firma legen parallele Anfragen (Modell, Integrationen …) gleichzeitig das
    // Startmodell an. Wer verliert, liest einfach das gespeicherte – ein GET soll dafür keinen Konflikt melden.
    if (!(error instanceof OptimisticLockError)) throw error;
    const winner = await databaseSidebarRepository().read(companyId);
    if (!winner) throw error;
    return structuredClone(winner.catalogs === undefined ? normalizeSidebarStateForCompany(winner, companyId) : winner as SidebarState);
  }
}

// Read-only seed source for db:seed and db:migrate-json; runtime data lives in PostgreSQL only.
export async function readLegacySidebarState(): Promise<SidebarState> {
  let raw: Partial<SidebarState>;
  try {
    raw = JSON.parse(await fs.readFile(sidebarFile, "utf-8")) as Partial<SidebarState>;
  } catch {
    raw = {};
  }
  return normalizeSidebarState(raw);
}

async function readJsonFile(filePath: string): Promise<unknown> {
  const raw = await fs.readFile(filePath, "utf-8");
  return JSON.parse(raw) as unknown;
}

export async function exportMetamodelDefinition(): Promise<MetamodelDefinition> {
  const state = await readSidebarState();
  return extractMetamodelDefinition(state);
}

export async function readDefaultMetamodelDefinition(): Promise<MetamodelDefinition> {
  let raw: unknown;
  try {
    raw = await readJsonFile(defaultMetamodelFile);
  } catch {
    raw = await readJsonFile(defaultMetamodelSourceFile);
  }
  const validation = validateMetamodelDefinition(raw);
  if (!validation.success || !validation.definition) {
    const first = validation.errors[0]?.message ?? "Default metamodel JSON is invalid.";
    throw new Error(first);
  }
  return validation.definition;
}

export async function importMetamodelDefinition(input: unknown): Promise<MetamodelImportResult> {
  const validation = validateMetamodelDefinition(input);
  if (!validation.success || !validation.definition) {
    return validation;
  }
  const state = await readSidebarState();
  const importedComponentTypeIds = new Set(validation.definition.componentTypes.map((item) => item.id));
  const importedConnectionTypeIds = new Set(validation.definition.connectionTypes.map((item) => item.id));
  const incompatibleComponents = state.components.filter((item) => !importedComponentTypeIds.has(item.componentTypeId));
  const incompatibleConnections = state.connections.filter((item) => !importedConnectionTypeIds.has(item.connectionTypeId));
  if (incompatibleComponents.length > 0 || incompatibleConnections.length > 0) {
    return {
      success: false,
      errors: [{
        code: "IMPORT_WOULD_ORPHAN_INSTANCES",
        message: `Import rejected because it would orphan ${incompatibleComponents.length} component instance(s) and ${incompatibleConnections.length} connection instance(s).`,
        path: "metamodel"
      }],
      warnings: validation.warnings,
      importedCounts: validation.importedCounts
    };
  }
  await writeSidebarState(applyMetamodelDefinition(state, validation.definition));
  return {
    success: true,
    errors: [],
    warnings: validation.warnings,
    importedCounts: validation.importedCounts
  };
}

function authenticatedAuditActor(): AuditActorInput {
  const principal = currentPrincipal();
  if (principal?.systemActor) return { type: "system", label: principal.systemActor };
  return principal ? { type: "user", userId: principal.userId } : { type: "system", label: "System" };
}

export async function writeSidebarState(state: SidebarState, event?: AuditEntryInput): Promise<SidebarState> {
  const companyId = requireCompanyId();
  const repository = databaseSidebarRepository();
  const persisted = await repository.read(companyId);
  const beforeState = persisted
    ? persisted.catalogs === undefined
      ? normalizeSidebarStateForCompany(persisted, companyId)
      : persisted as SidebarState
    : null;
  if (beforeState && !event && diffSidebarStates(beforeState, state).length === 0) {
    return structuredClone(beforeState);
  }
  const stored = await repository.write(structuredClone(state), companyId, {
    actor: authenticatedAuditActor(),
    beforeState: beforeState ? structuredClone(beforeState) : null,
    event
  });
  return structuredClone(stored);
}

// ── Audit log ────────────────────────────────────────────────────────────────

export async function listAuditLog(query: AuditQuery): Promise<AuditPage> {
  const companyId = requireCompanyId();
  return databaseSidebarRepository().listAudit(companyId, query);
}

// ── Component Types ──────────────────────────────────────────────────────────

export async function getComponentTypes(): Promise<ComponentType[]> {
  return (await readSidebarState()).componentTypes;
}

export async function addComponentType(ct: ComponentType, event?: AuditEntryInput): Promise<ComponentType> {
  const state = await readSidebarState();
  state.componentTypes.push(ct);
  await writeSidebarState(state, event);
  return ct;
}

export async function updateComponentType(id: string, patch: Partial<ComponentType>, event?: AuditEntryInput): Promise<ComponentType | null> {
  const state = await readSidebarState();
  const idx = state.componentTypes.findIndex((c) => c.id === id);
  if (idx === -1) return null;
  state.componentTypes[idx] = { ...state.componentTypes[idx], ...patch, id };
  await writeSidebarState(state, event);
  return state.componentTypes[idx];
}

export async function deleteComponentType(id: string): Promise<boolean> {
  const state = await readSidebarState();
  const before = state.componentTypes.length;
  state.componentTypes = state.componentTypes.filter((c) => c.id !== id);
  state.connectionTypes = state.connectionTypes.map((connectionType) => ({
    ...connectionType,
    allowedSourceTypeIds: connectionType.allowedSourceTypeIds.filter((typeId) => typeId !== id),
    allowedTargetTypeIds: connectionType.allowedTargetTypeIds.filter((typeId) => typeId !== id),
    requiredForSourceTypes: connectionType.requiredForSourceTypes?.filter((typeId) => typeId !== id),
    requiredForTargetTypes: connectionType.requiredForTargetTypes?.filter((typeId) => typeId !== id)
  }));
  state.connectionRules = state.connectionRules.filter(
    (rule) => rule.sourceComponentTypeId !== id && rule.targetComponentTypeId !== id
  );
  state.viewpointRules = state.viewpointRules.map((rule) => ({
    ...rule,
    allowedComponentTypeIds: rule.allowedComponentTypeIds.filter((typeId) => typeId !== id),
    requiredComponentTypeIds: rule.requiredComponentTypeIds.filter((typeId) => typeId !== id),
    editableComponentTypeIds: rule.editableComponentTypeIds?.filter((typeId) => typeId !== id),
    visibleComponentTypeIds: rule.visibleComponentTypeIds?.filter((typeId) => typeId !== id)
  }));
  state.validationRules = state.validationRules.filter(
    (rule) => rule.sourceComponentTypeId !== id && rule.targetComponentTypeId !== id
  );
  state.viewpoints = state.viewpoints.map((viewpoint) => ({
    ...viewpoint,
    allowedComponentTypeIds: viewpoint.allowedComponentTypeIds.filter((typeId) => typeId !== id),
    requiredComponentTypeIds: viewpoint.requiredComponentTypeIds.filter((typeId) => typeId !== id)
  }));
  if (state.componentTypes.length === before) return false;
  await writeSidebarState(state);
  return true;
}

// ── Connection Types ─────────────────────────────────────────────────────────

export async function getConnectionTypes(): Promise<ConnectionType[]> {
  return (await readSidebarState()).connectionTypes;
}

export async function addConnectionType(ct: ConnectionType, event?: AuditEntryInput): Promise<ConnectionType> {
  const state = await readSidebarState();
  state.connectionTypes.push(ct);
  await writeSidebarState(state, event);
  return ct;
}

export async function updateConnectionType(id: string, patch: Partial<ConnectionType>, event?: AuditEntryInput): Promise<ConnectionType | null> {
  const state = await readSidebarState();
  const idx = state.connectionTypes.findIndex((c) => c.id === id);
  if (idx === -1) return null;
  state.connectionTypes[idx] = { ...state.connectionTypes[idx], ...patch, id };
  await writeSidebarState(state, event);
  return state.connectionTypes[idx];
}

export async function deleteConnectionType(id: string): Promise<boolean> {
  const state = await readSidebarState();
  const before = state.connectionTypes.length;
  state.connectionTypes = state.connectionTypes.filter((c) => c.id !== id);
  state.connectionRules = state.connectionRules.filter((rule) => rule.connectionTypeId !== id);
  state.viewpointRules = state.viewpointRules.map((rule) => ({
    ...rule,
    allowedConnectionTypeIds: rule.allowedConnectionTypeIds.filter((connectionTypeId) => connectionTypeId !== id),
    requiredConnectionTypeIds: rule.requiredConnectionTypeIds.filter((connectionTypeId) => connectionTypeId !== id)
  }));
  state.validationRules = state.validationRules.filter((rule) => rule.requiredConnectionTypeId !== id);
  state.viewpoints = state.viewpoints.map((viewpoint) => ({
    ...viewpoint,
    allowedConnectionTypeIds: viewpoint.allowedConnectionTypeIds.filter((connectionTypeId) => connectionTypeId !== id),
    requiredConnectionTypeIds: viewpoint.requiredConnectionTypeIds.filter((connectionTypeId) => connectionTypeId !== id)
  }));
  if (state.connectionTypes.length === before) return false;
  await writeSidebarState(state);
  return true;
}

// Connection Rules

export async function getConnectionRules(): Promise<ConnectionRule[]> {
  return (await readSidebarState()).connectionRules;
}

export async function addConnectionRule(rule: ConnectionRule): Promise<ConnectionRule> {
  const state = await readSidebarState();
  state.connectionRules.push(rule);
  await writeSidebarState(state);
  return rule;
}

export async function updateConnectionRule(id: string, patch: Partial<ConnectionRule>): Promise<ConnectionRule | null> {
  const state = await readSidebarState();
  const idx = state.connectionRules.findIndex((rule) => rule.id === id);
  if (idx === -1) return null;
  state.connectionRules[idx] = { ...state.connectionRules[idx], ...patch, id };
  await writeSidebarState(state);
  return state.connectionRules[idx];
}

export async function deleteConnectionRule(id: string): Promise<boolean> {
  const state = await readSidebarState();
  const before = state.connectionRules.length;
  state.connectionRules = state.connectionRules.filter((rule) => rule.id !== id);
  state.viewpointRules = state.viewpointRules.map((rule) => ({
    ...rule,
    allowedConnectionRuleIds: rule.allowedConnectionRuleIds.filter((ruleId) => ruleId !== id),
    requiredConnectionRuleIds: rule.requiredConnectionRuleIds.filter((ruleId) => ruleId !== id)
  }));
  state.viewpoints = state.viewpoints.map((viewpoint) => ({
    ...viewpoint,
    requiredConnectionRuleIds: viewpoint.requiredConnectionRuleIds?.filter((ruleId) => ruleId !== id)
  }));
  if (state.connectionRules.length === before) return false;
  await writeSidebarState(state);
  return true;
}

// Viewpoints

export async function getViewpoints(): Promise<Viewpoint[]> {
  return (await readSidebarState()).viewpoints;
}

export async function addViewpoint(viewpoint: Viewpoint): Promise<Viewpoint> {
  const state = await readSidebarState();
  state.viewpoints.push(viewpoint);
  await writeSidebarState(state);
  return viewpoint;
}

export async function updateViewpoint(id: string, patch: Partial<Viewpoint>): Promise<Viewpoint | null> {
  const state = await readSidebarState();
  const idx = state.viewpoints.findIndex((viewpoint) => viewpoint.id === id);
  if (idx === -1) return null;
  state.viewpoints[idx] = { ...state.viewpoints[idx], ...patch, id };
  await writeSidebarState(state);
  return state.viewpoints[idx];
}

export async function deleteViewpoint(id: string): Promise<boolean> {
  const state = await readSidebarState();
  const before = state.viewpoints.length;
  state.viewpoints = state.viewpoints.filter((viewpoint) => viewpoint.id !== id);
  state.viewpointRules = state.viewpointRules.filter((rule) => rule.viewpointId !== id);
  state.validationRules = state.validationRules.filter((rule) => rule.viewpointId !== id);
  state.componentTypes = state.componentTypes.map((type) => ({
    ...type,
    allowedInViewpointIds: type.allowedInViewpointIds?.filter((viewpointId) => viewpointId !== id)
  }));
  state.diagrams = state.diagrams.map((diagram) => (
    diagram.viewpointId === id ? { ...diagram, viewpointId: undefined } : diagram
  ));
  if (state.viewpoints.length === before) return false;
  await writeSidebarState(state);
  return true;
}

// ── Components ───────────────────────────────────────────────────────────────

export async function getComponents(): Promise<ComponentInstance[]> {
  return (await readSidebarState()).components;
}

export async function addComponent(comp: ComponentInstance, event?: AuditEntryInput): Promise<ComponentInstance> {
  const state = await readSidebarState();
  comp = { ...comp, version: 1 };
  state.components.push(comp);
  await writeSidebarState(state, event);
  return comp;
}

export async function addComponentToDiagram(
  comp: ComponentInstance,
  diagramId: string,
  position: DiagramPosition,
  expectedDiagramVersion: number,
  event?: AuditEntryInput
): Promise<{ component: ComponentInstance; diagram: Diagram }> {
  return databaseSidebarRepository().createComponentInDiagram(
    requireCompanyId(),
    { ...comp, version: 1 },
    diagramId,
    position,
    expectedDiagramVersion,
    authenticatedAuditActor(),
    event
  );
}

export async function updateComponent(
  id: string,
  patch: Partial<ComponentInstance>,
  expectedVersion: number,
  event?: AuditEntryInput
): Promise<ComponentInstance | null> {
  const state = await readSidebarState();
  const idx = state.components.findIndex((c) => c.id === id);
  if (idx === -1) return null;
  const value = { ...state.components[idx], ...patch, id, version: state.components[idx].version };
  return databaseSidebarRepository().updateComponent(requireCompanyId(), value, expectedVersion, authenticatedAuditActor(), event);
}

export async function deleteComponent(id: string, expectedVersion: number): Promise<boolean> {
  await databaseSidebarRepository().deleteComponent(requireCompanyId(), id, expectedVersion, authenticatedAuditActor());
  return true;
}

// ── Connections ──────────────────────────────────────────────────────────────

export async function getConnections(): Promise<ConnectionInstance[]> {
  return (await readSidebarState()).connections;
}

export async function addConnection(conn: ConnectionInstance): Promise<ConnectionInstance> {
  const state = await readSidebarState();
  assertValidConnectionEndpoints(state, conn);
  conn = { ...conn, version: 1 };
  state.connections.push(conn);
  await writeSidebarState(state);
  return conn;
}

export async function addConnectionToDiagram(
  conn: ConnectionInstance,
  diagramId: string
): Promise<{ connection: ConnectionInstance; diagram: Diagram }> {
  const state = await readSidebarState();
  const next = addConnectionToDiagramState(state, conn, diagramId);
  const stored = await writeSidebarState(next);
  return {
    connection: stored.connections.find((connection) => connection.id === conn.id)!,
    diagram: stored.diagrams.find((diagram) => diagram.id === diagramId)!
  };
}

export async function updateConnection(id: string, patch: Partial<ConnectionInstance>, expectedVersion: number): Promise<ConnectionInstance | null> {
  const state = await readSidebarState();
  const idx = state.connections.findIndex((c) => c.id === id);
  if (idx === -1) return null;
  const value = { ...state.connections[idx], ...patch, id, version: state.connections[idx].version };
  return databaseSidebarRepository().updateConnection(requireCompanyId(), value, expectedVersion, authenticatedAuditActor());
}

export async function deleteConnection(id: string, expectedVersion: number): Promise<boolean> {
  await databaseSidebarRepository().deleteConnection(requireCompanyId(), id, expectedVersion, authenticatedAuditActor());
  return true;
}

// ── Diagrams ─────────────────────────────────────────────────────────────────

export async function getDiagrams(): Promise<Diagram[]> {
  return (await readSidebarState()).diagrams;
}

export async function getDiagramWithContents(id: string): Promise<{
  diagram: Diagram;
  components: ComponentInstance[];
  connections: ConnectionInstance[];
} | null> {
  return diagramWithContents(await readSidebarState(), id);
}

export async function addDiagram(diagram: Diagram): Promise<Diagram> {
  const state = await readSidebarState();
  diagram = { ...diagram, version: 1 };
  state.diagrams.push(diagram);
  await writeSidebarState(state);
  return diagram;
}

export async function updateDiagram(id: string, patch: Partial<Diagram>, expectedVersion: number): Promise<Diagram | null> {
  const state = await readSidebarState();
  const idx = state.diagrams.findIndex((d) => d.id === id);
  if (idx === -1) return null;
  const value = { ...state.diagrams[idx], ...patch, id, version: state.diagrams[idx].version };
  return databaseSidebarRepository().updateDiagram(requireCompanyId(), value, expectedVersion, authenticatedAuditActor());
}

/** #152: Hat die angemeldete Person das Element angelegt? */
export async function wasCreatedByCurrentUser(entityType: "component" | "connection" | "diagram" | "catalog", entityId: string): Promise<boolean> {
  const principal = currentPrincipal();
  if (!principal) return false;
  return databaseSidebarRepository().wasCreatedBy(requireCompanyId(), principal.userId, entityType, entityId);
}

/** #152: IDs der Elemente, die die angemeldete Person angelegt hat (für „Eigene löschen“ in der Oberfläche). */
export async function createdByCurrentUser(): Promise<string[]> {
  const principal = currentPrincipal();
  if (!principal) return [];
  return databaseSidebarRepository().createdIdsBy(requireCompanyId(), principal.userId);
}

export async function readFolderTree(): Promise<FolderTree> {
  return databaseSidebarRepository().readFolderTree(requireCompanyId());
}

export async function updateFolderTree(tree: Omit<FolderTree, "version">, expectedVersion: number): Promise<FolderTree> {
  return databaseSidebarRepository().updateFolderTree(requireCompanyId(), tree, expectedVersion, authenticatedAuditActor());
}

export async function addCatalog(catalog: Catalog): Promise<Catalog> {
  const state = await readSidebarState();
  state.catalogs.push(catalog);
  await writeSidebarState(state);
  return catalog;
}

export async function updateCatalog(id: string, patch: Partial<Catalog>): Promise<Catalog | null> {
  const state = await readSidebarState();
  const idx = state.catalogs.findIndex((item) => item.id === id);
  if (idx === -1) return null;
  state.catalogs[idx] = { ...state.catalogs[idx], ...patch, id };
  await writeSidebarState(state);
  return state.catalogs[idx];
}

export async function deleteCatalog(id: string): Promise<boolean> {
  const state = await readSidebarState();
  const before = state.catalogs.length;
  state.catalogs = state.catalogs.filter((item) => item.id !== id);
  if (state.catalogs.length === before) return false;
  await writeSidebarState(state);
  return true;
}

export async function deleteDiagram(id: string, expectedVersion: number): Promise<boolean> {
  await databaseSidebarRepository().deleteDiagram(requireCompanyId(), id, expectedVersion, authenticatedAuditActor());
  return true;
}
