/** DataTransfer-MIME-Type für Drag & Drop von Komponenten auf die Diagrammfläche. */
export const COMPONENT_DRAG_MIME = "application/x-vibe-component";

/** DataTransfer-MIME-Type für Drag & Drop von Komponenten-Typen (erstellt neue Instanz). */
export const COMPONENT_TYPE_DRAG_MIME = "application/x-vibe-component-type";

/** Darstellungsform einer Komponente im Diagramm (BPMN-angelehnt). */
export type ComponentShape =
  | "box"
  | "process"
  | "event"
  | "event-start"
  | "event-end"
  | "gateway"
  | "gateway-xor"
  | "gateway-and"
  | "gateway-or"
  | "datastore"
  | "pool";

export const COMPONENT_SHAPES: { value: ComponentShape; label: string }[] = [
  { value: "box", label: "Standard (Rechteck)" },
  { value: "process", label: "Prozess / Aufgabe (abgerundet)" },
  { value: "event-start", label: "Start-Ereignis (dünner Kreis)" },
  { value: "event", label: "Zwischenereignis (Doppelkreis)" },
  { value: "event-end", label: "End-Ereignis (dicker Kreis)" },
  { value: "gateway", label: "Gateway (Raute)" },
  { value: "gateway-xor", label: "XOR-Gateway (Raute mit ✕)" },
  { value: "gateway-and", label: "AND-Gateway (Raute mit +)" },
  { value: "gateway-or", label: "OR-Gateway (Raute mit ○)" },
  { value: "datastore", label: "Datenspeicher (Zylinder)" },
  { value: "pool", label: "Pool / Container (groß, skalierbar)" }
];

/** Fallback-Kategorie für Typen ohne eigene Kategorie. */
export const DEFAULT_TYPE_CATEGORY = "Standard";

export interface ComponentType {
  id: string;
  name: string;
  color: string;
  icon: string;
  description: string;
  customPropertyKeys: string[];
  /** Form im Diagramm; ältere Daten ohne Feld werden als "box" gerendert. */
  shape?: ComponentShape;
  /** Gruppierung in der Sidebar (z. B. "Standard", "BPMN"). */
  category?: string;
  layer?: string;
  isRequiredInViewpoint?: boolean;
  allowedInViewpointIds?: string[];
  isAbstract?: boolean;
  isStakeholderRelevant?: boolean;
}

export interface ConnectionType {
  id: string;
  name: string;
  color: string;
  lineStyle: "solid" | "dashed" | "dotted";
  allowedSourceTypeIds: string[];
  allowedTargetTypeIds: string[];
  description: string;
  category?: string;
  requiredForSourceTypes?: string[];
  requiredForTargetTypes?: string[];
  directionDescription?: string;
  semanticCategory?: string;
}

export type ValidationSeverity = "error" | "warning";
export type ValidationMessageScope = "metamodel" | "viewpoint" | "diagram" | "required-rule";
export type ValidationRuleType = "connection-rule" | "viewpoint-rule" | "validation-rule";

export interface ConnectionRule {
  id: string;
  sourceComponentTypeId: string;
  connectionTypeId: string;
  targetComponentTypeId: string;
  allowed: boolean;
  required: boolean;
  severity: ValidationSeverity;
  description: string;
  rationale: string;
  viewpointIds?: string[];
  minOccurrences?: number;
  maxOccurrences?: number;
}

export interface Metamodel {
  id: string;
  name: string;
  description: string;
  version: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ViewpointRule {
  id: string;
  viewpointId: string;
  allowedComponentTypeIds: string[];
  allowedConnectionTypeIds: string[];
  allowedConnectionRuleIds: string[];
  requiredComponentTypeIds: string[];
  requiredConnectionTypeIds: string[];
  requiredConnectionRuleIds: string[];
  description?: string;
  editableComponentTypeIds?: string[];
  visibleComponentTypeIds?: string[];
  severity?: ValidationSeverity;
}

export interface ValidationRule {
  id: string;
  name: string;
  description: string;
  scope: "metamodel" | "viewpoint";
  viewpointId?: string;
  sourceComponentTypeId?: string;
  requiredConnectionTypeId?: string;
  targetComponentTypeId?: string;
  direction: "outgoing" | "incoming";
  minOccurrences: number;
  severity: ValidationSeverity;
  message: string;
  active: boolean;
}

export interface ComponentInstance {
  id: string;
  version?: number;
  /** Optional identifier from a source system (REQ-35); unique per company. */
  externalId?: string;
  name: string;
  componentTypeId: string;
  properties: Record<string, string>;
  description: string;
}

export interface ConnectionInstance {
  id: string;
  version?: number;
  /** Optional identifier from a source system (REQ-35); unique per company. */
  externalId?: string;
  name: string;
  connectionTypeId: string;
  sourceComponentId: string;
  targetComponentId: string;
  description: string;
  /** Frei definierbare Key/Value-Eigenschaften (optional, ältere Daten haben das Feld nicht). */
  properties?: Record<string, string>;
}

export interface DiagramPosition {
  x: number;
  y: number;
  /** Optionale Größe – wird z. B. beim Skalieren von Pools gespeichert. */
  width?: number;
  height?: number;
}

export interface Diagram {
  id: string;
  version?: number;
  name: string;
  description: string;
  componentIds: string[];
  connectionIds: string[];
  positions: Record<string, DiagramPosition>;
  metamodelId?: string;
  viewpointId?: string;
}

export type CatalogKind = "elements" | "relations";

/** User defined catalog (REQ-31): a saved selection of types, properties and columns. */
export interface Catalog {
  id: string;
  name: string;
  description: string;
  kind: CatalogKind;
  /** elements: included component types. Empty = all concrete types. */
  componentTypeIds: string[];
  /** relations: included connection types. Empty = all. */
  connectionTypeIds: string[];
  /** elements: property columns to show (explicit, empty = none). */
  propertyKeys: string[];
  /** Optional standard columns, see catalogModel (ELEMENT_COLUMNS / RELATION_COLUMNS). */
  columns: string[];
}

export interface Viewpoint {
  id: string;
  name: string;
  description: string;
  stakeholderRole: string;
  allowedComponentTypeIds: string[];
  allowedConnectionTypeIds: string[];
  requiredComponentTypeIds: string[];
  requiredConnectionTypeIds: string[];
  requiredConnectionRuleIds?: string[];
  maxVisibleLayers?: number;
  visibleLayerIds?: string[];
  purpose: string;
}

export interface ValidationMessage {
  id: string;
  severity: ValidationSeverity;
  code: string;
  message: string;
  affectedEntityId?: string;
  ruleId?: string;
  scope?: ValidationMessageScope;
  ruleType?: ValidationRuleType;
}

export interface MetamodelDefinition {
  metamodel: Metamodel;
  componentTypes: ComponentType[];
  connectionTypes: ConnectionType[];
  connectionRules: ConnectionRule[];
  viewpoints: Viewpoint[];
  viewpointRules: ViewpointRule[];
  validationRules: ValidationRule[];
}

export interface MetamodelImportIssue {
  code: string;
  message: string;
  path?: string;
}

export interface MetamodelImportResult {
  success: boolean;
  errors: MetamodelImportIssue[];
  warnings: MetamodelImportIssue[];
  importedCounts: {
    componentTypes: number;
    connectionTypes: number;
    connectionRules: number;
    viewpoints: number;
    viewpointRules: number;
    validationRules: number;
  };
}

/** Bereich des Navigationsbaums, in dem eigene Ordner angelegt werden können. */
export type FolderSection = "components" | "connections" | "diagrams" | "catalogs";

export interface TreeFolder {
  id: string;
  section: FolderSection;
  name: string;
  /** Übergeordneter Ordner desselben Bereichs; null = direkt unter dem Bereich. */
  parentId: string | null;
}

/** Eigene Ordner im Navigationsbaum – eine versionierte Struktur pro Firma (eigener Endpunkt, nicht Teil des Modell-Exports). */
export interface FolderTree {
  version: number;
  folders: TreeFolder[];
  /** `${section}:${itemId}` → Ordner-ID; Elemente ohne Eintrag liegen direkt unter dem Bereich. */
  placements: Record<string, string>;
}

export interface SidebarState {
  dataRevision?: number;
  metamodel: Metamodel;
  componentTypes: ComponentType[];
  connectionTypes: ConnectionType[];
  connectionRules: ConnectionRule[];
  viewpointRules: ViewpointRule[];
  validationRules: ValidationRule[];
  components: ComponentInstance[];
  connections: ConnectionInstance[];
  diagrams: Diagram[];
  viewpoints: Viewpoint[];
  catalogs: Catalog[];
  /** Eigene Ordner im Navigationsbaum (wird separat geladen). */
  folderTree?: FolderTree;
  /** #152: IDs der Elemente, die die angemeldete Person angelegt hat (wird separat geladen). */
  ownedIds?: string[];
}
