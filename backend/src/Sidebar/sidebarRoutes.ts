import { Router, type NextFunction, type Request, type Response } from "express";
import { can, canRemove, deniedOwnText, deniedText, roleLabel, type Action, type Resource } from "../auth/policy.js";
import { AuthHttpError } from "../auth/authErrors.js";
import { assertCan } from "../auth/access.js";
import { currentPrincipal } from "../tenant.js";
import type { Catalog, ComponentShape, ComponentType, ConnectionRule, ConnectionType, SidebarState } from "./sidebarTypes.js";
import { catalogColumnKeys } from "../catalog/catalogModel.js";
import { parseFolderTree } from "./folderTree.js";
import { connectionsInvalidAfterTypeChange, diagramsRejectingTypeChange, validateConnectionInstance, validateDiagram } from "./metamodelRules.js";
import { checkElementName } from "./nameRules.js";
import { rejectInvalidInput } from "./inputLimits.js";
import { lockedComponentFields, lockedConnectionFields, managedPropertiesByType } from "../integrations/ownership.js";
import { integrationKindOf } from "../integrations/mapping.js";
import { INTEGRATION_KINDS, type IntegrationKind } from "../integrations/provider.js";
import { PROVIDERS } from "../integrations/providers.js";
import { readIntegration } from "../integrations/integrationStore.js";
import { readStoredSettings } from "../integrations/settings.js";
import { OptimisticLockError, ResourceNotFoundError } from "../persistence/databaseSidebarRepository.js";
import {
  duplicateAuditEvent,
  duplicateComponentWarnings,
  duplicateWarnings,
  findDuplicateComponents,
  findDuplicatesByName,
  type DuplicateWarningCode
} from "./componentDuplicates.js";
import {
  addComponent,
  addComponentToDiagram,
  addComponentType,
  addConnection,
  addConnectionToDiagram,
  addConnectionRule,
  addConnectionType,
  addDiagram,
  addViewpoint,
  deleteComponent,
  deleteComponentType,
  deleteConnection,
  deleteConnectionRule,
  deleteConnectionType,
  deleteDiagram,
  deleteViewpoint,
  exportMetamodelDefinition,
  getComponents,
  getComponentTypes,
  getConnections,
  getConnectionRules,
  getConnectionTypes,
  getDiagrams,
  getDiagramWithContents,
  getViewpoints,
  importMetamodelDefinition,
  readDefaultMetamodelDefinition,
  readSidebarState,
  updateComponent,
  updateComponentType,
  updateConnection,
  updateConnectionRule,
  updateConnectionType,
  updateDiagram,
  updateViewpoint,
  addCatalog,
  updateCatalog,
  deleteCatalog,
  readFolderTree,
  updateFolderTree,
  wasCreatedByCurrentUser,
  createdByCurrentUser
} from "./sidebarStore.js";

const router = Router();
router.use(rejectInvalidInput);

/**
 * #152: Feinprüfung je Komponenten- bzw. Verbindungstyp (die Route hat nur grob geprüft).
 * Den Typnamen für die Meldung lädt sie erst, wenn das Recht fehlt.
 */
async function requireTypedRight(resource: "component" | "connection", action: Action, typeId: string | undefined): Promise<void> {
  if (typeId === undefined) return;
  const principal = currentPrincipal();
  if (!principal || can(principal.grants, resource, action, typeId)) return;
  const state = await readSidebarState();
  const types: Array<{ id: string; name: string }> = resource === "component" ? state.componentTypes : state.connectionTypes;
  assertCan(resource, action, typeId, types.find((type) => type.id === typeId)?.name);
}

/**
 * #152: Löschen mit „Löschen“-Recht oder – mit „Eigene löschen“ – nur selbst angelegte Elemente.
 * Wem ein Element gehört, steht im Audit-Protokoll.
 */
async function requireRemoveRight(resource: "component" | "connection" | "diagram" | "catalog", entityId: string, typeId?: string): Promise<void> {
  const principal = currentPrincipal();
  if (!principal) return;
  if (can(principal.grants, resource as Resource, "delete", typeId)) return;
  const own = can(principal.grants, resource, "deleteOwn", typeId) && await wasCreatedByCurrentUser(resource, entityId);
  if (canRemove(principal.grants, resource, typeId, own)) return;
  let typeName: string | undefined;
  if (typeId && (resource === "component" || resource === "connection")) {
    const state = await readSidebarState();
    const types: Array<{ id: string; name: string }> = resource === "component" ? state.componentTypes : state.connectionTypes;
    typeName = types.find((type) => type.id === typeId)?.name;
  }
  const roleName = roleLabel(principal.role, principal.roleName);
  throw new AuthHttpError(403, can(principal.grants, resource, "deleteOwn", typeId)
    ? deniedOwnText(roleName, resource, typeName)
    : deniedText(roleName, resource, "delete", typeName));
}

const MAX_EXTERNAL_ID_LENGTH = 200;

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** Wo eine CMDB-Anbindung einen Typ verwendet, z. B. „ServiceNow (cmdb_ci_server, cmdb_ci_db_instance)“. */
async function integrationReferences(kind: "component" | "connection", typeId: string): Promise<string[]> {
  const references: string[] = [];
  for (const integration of INTEGRATION_KINDS) {
    const stored = await readIntegration(integration);
    if (!stored) continue;
    const settings = readStoredSettings(stored.settings);
    const names = kind === "component"
      ? settings.classMappings.filter((mapping) => mapping.componentTypeId === typeId).map((mapping) => mapping.className)
      : settings.relationMappings.filter((mapping) => mapping.connectionTypeId === typeId).map((mapping) => mapping.relationType);
    if (names.length > 0) references.push(`${PROVIDERS[integration].label} (${names.join(", ")})`);
  }
  return references;
}

/**
 * LG-01/SN-03: Ein Typ, den noch Elemente oder eine CMDB-Zuordnung verwenden, wird nicht gelöscht – sonst verschwänden
 * Komponenten, Verbindungen und Regeln still, und der Abgleich zeigte ins Leere. Antwort 409 mit den Fundstellen.
 */
async function typeInUse(kind: "component" | "connection", typeId: string, typeName: string) {
  const state = await readSidebarState();
  const elements = kind === "component"
    ? state.components.filter((item) => item.componentTypeId === typeId).length
    : state.connections.filter((item) => item.connectionTypeId === typeId).length;
  const integrations = await integrationReferences(kind, typeId);
  if (elements === 0 && integrations.length === 0) return null;
  const parts = [
    ...(elements > 0 ? [kind === "component" ? plural(elements, "Komponente", "Komponenten") : plural(elements, "Verbindung", "Verbindungen")] : []),
    ...integrations.map((item) => `Zuordnung in ${item}`)
  ];
  const steps = [
    ...(elements > 0 ? [kind === "component" ? "die Komponenten löschen oder einem anderen Typ zuweisen" : "die Verbindungen löschen oder ändern"] : []),
    ...(integrations.length > 0 ? ["die Zuordnung unter „CMDB Integration“ ändern"] : [])
  ];
  return {
    error: `„${typeName}“ wird noch verwendet: ${parts.join(", ")}. Bitte zuerst ${steps.join(" und ")}.`,
    code: "TYPE_IN_USE",
    usage: { elements, integrations }
  };
}

/** REQ-02 for metamodel types: warn and audit (REQ-23 event in the same write), but never block. */
function checkTypeNameDuplicates(
  code: DuplicateWarningCode,
  entityType: "component-type" | "connection-type",
  existing: Array<{ id: string; name: string }>,
  candidateName: string,
  excludeId?: string
) {
  const duplicates = findDuplicatesByName(existing, candidateName, excludeId);
  return {
    warnings: duplicateWarnings(code, duplicates),
    event: (verb: "created" | "updated", item: { id: string; name: string }, acknowledged: boolean) =>
      duplicateAuditEvent(entityType, verb, item, duplicates, acknowledged)
  };
}

/** Name and type of a component after applying a PATCH body; null when neither changes. */
function changedComponentIdentity(
  existing: { name: string; componentTypeId: string },
  patch: Record<string, unknown>
): { name: string; componentTypeId: string } | null {
  const name = typeof patch.name === "string" ? patch.name : existing.name;
  const componentTypeId = typeof patch.componentTypeId === "string" ? patch.componentTypeId : existing.componentTypeId;
  return name !== existing.name || componentTypeId !== existing.componentTypeId ? { name, componentTypeId } : null;
}

class PreconditionError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function expectedVersion(header: string | undefined): number {
  if (header === undefined) throw new PreconditionError(428, "If-Match mit der aktuellen Objektversion ist erforderlich.");
  const normalized = header.trim().replace(/^W\//, "").replace(/^"|"$/g, "");
  const value = Number(normalized);
  if (!/^\d+$/.test(normalized) || !Number.isSafeInteger(value) || value < 1) {
    throw new PreconditionError(400, "If-Match muss eine positive ganzzahlige Objektversion enthalten.");
  }
  return value;
}

/** Empty/null clears the external id; anything else must be a short string. */
function parseExternalId(value: unknown): { value?: string; error?: string } {
  if (value === undefined || value === null || value === "") return {};
  if (typeof value !== "string") return { error: "Die Externe ID muss ein Text sein." };
  const trimmed = value.trim();
  if (trimmed.length > MAX_EXTERNAL_ID_LENGTH) return { error: `Die Externe ID darf höchstens ${MAX_EXTERNAL_ID_LENGTH} Zeichen lang sein.` };
  return { value: trimmed || undefined };
}

const MAX_CATALOG_NAME = 120;

const stringList = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every((item) => typeof item === "string") ? [...new Set(value as string[])] : null;

/** Validates a catalog payload against the model; unknown ids and keys are rejected, never silently dropped. */
function parseCatalog(body: Record<string, unknown>, state: SidebarState, existing?: Catalog): { value?: Omit<Catalog, "id">; error?: string } {
  const merged = { ...(existing ?? {}), ...body } as Record<string, unknown>;
  const name = typeof merged.name === "string" ? merged.name.trim() : "";
  if (!name) return { error: "Der Name des Katalogs ist erforderlich." };
  if (name.length > MAX_CATALOG_NAME) return { error: `Der Name darf höchstens ${MAX_CATALOG_NAME} Zeichen lang sein.` };
  const kind = merged.kind === "relations" ? "relations" : merged.kind === "elements" || merged.kind === undefined ? "elements" : null;
  if (!kind) return { error: "Die Art des Katalogs muss „elements“ oder „relations“ sein." };
  if (merged.description !== undefined && typeof merged.description !== "string") return { error: "Die Beschreibung muss ein Text sein." };
  const lists = {
    componentTypeIds: stringList(merged.componentTypeIds ?? []),
    connectionTypeIds: stringList(merged.connectionTypeIds ?? []),
    propertyKeys: stringList(merged.propertyKeys ?? []),
    columns: stringList(merged.columns ?? [])
  };
  if (Object.values(lists).some((list) => list === null)) return { error: "Auswahllisten müssen aus Texten bestehen." };
  const componentTypeIds = kind === "elements" ? lists.componentTypeIds! : [];
  const connectionTypeIds = kind === "relations" ? lists.connectionTypeIds! : [];
  const propertyKeys = kind === "elements" ? lists.propertyKeys! : [];
  const columns = lists.columns!;
  const knownComponentTypes = new Set(state.componentTypes.map((type) => type.id));
  const knownConnectionTypes = new Set(state.connectionTypes.map((type) => type.id));
  if (componentTypeIds.some((id) => !knownComponentTypes.has(id))) return { error: "Mindestens ein ausgewählter Elementtyp existiert nicht." };
  if (connectionTypeIds.some((id) => !knownConnectionTypes.has(id))) return { error: "Mindestens ein ausgewählter Verbindungstyp existiert nicht." };
  const allowedColumns = new Set(catalogColumnKeys(kind));
  if (columns.some((key) => !allowedColumns.has(key))) return { error: "Mindestens eine ausgewählte Spalte ist ungültig." };
  if (propertyKeys.length > 200 || propertyKeys.some((key) => key.length > 200)) return { error: "Zu viele oder zu lange Eigenschaftsnamen." };
  return { value: { name, description: (merged.description as string | undefined) ?? "", kind, componentTypeIds, connectionTypeIds, propertyKeys, columns } };
}

// ── Ordner im Navigationsbaum ────────────────────────────────────────────────

// #152: Was die angemeldete Person selbst angelegt hat (für „Eigene löschen“).
router.get("/mine", async (_req, res, next) => {
  try {
    res.json({ ids: await createdByCurrentUser() });
  } catch (err) {
    next(err);
  }
});

router.get("/folders", async (_req, res, next) => {
  try {
    res.json(await readFolderTree());
  } catch (err) {
    next(err);
  }
});

router.put("/folders", async (req, res, next) => {
  try {
    const version = expectedVersion(req.header("if-match"));
    const state = await readSidebarState();
    const parsed = parseFolderTree(req.body, {
      components: new Set(state.components.map((item) => item.id)),
      connections: new Set(state.connections.map((item) => item.id)),
      diagrams: new Set(state.diagrams.map((item) => item.id)),
      catalogs: new Set(state.catalogs.map((item) => item.id))
    });
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    res.json(await updateFolderTree(parsed.tree, version));
  } catch (err) {
    next(err);
  }
});

// ── Catalogs (REQ-31) ────────────────────────────────────────────────────────

router.get("/catalogs", async (_req, res, next) => {
  try {
    res.json((await readSidebarState()).catalogs);
  } catch (err) {
    next(err);
  }
});

router.post("/catalogs", async (req, res, next) => {
  try {
    const parsed = parseCatalog((req.body ?? {}) as Record<string, unknown>, await readSidebarState());
    if (!parsed.value) return res.status(400).json({ error: parsed.error });
    res.status(201).json(await addCatalog({ id: crypto.randomUUID(), ...parsed.value }));
  } catch (err) {
    next(err);
  }
});

router.patch("/catalogs/:id", async (req, res, next) => {
  try {
    const state = await readSidebarState();
    const existing = state.catalogs.find((item) => item.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Katalog nicht gefunden." });
    const parsed = parseCatalog((req.body ?? {}) as Record<string, unknown>, state, existing);
    if (!parsed.value) return res.status(400).json({ error: parsed.error });
    res.json(await updateCatalog(req.params.id, parsed.value));
  } catch (err) {
    next(err);
  }
});

router.delete("/catalogs/:id", async (req, res, next) => {
  try {
    await requireRemoveRight("catalog", req.params.id);
    if (!(await deleteCatalog(req.params.id))) return res.status(404).json({ error: "Katalog nicht gefunden." });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

// ── Full sidebar state ───────────────────────────────────────────────────────

router.get("/", async (_req, res, next) => {
  try {
    res.json(await readSidebarState());
  } catch (err) {
    next(err);
  }
});

// ── Component Types ──────────────────────────────────────────────────────────

router.get("/metamodel/export", async (_req, res, next) => {
  try {
    res.json(await exportMetamodelDefinition());
  } catch (err) {
    next(err);
  }
});

router.get("/metamodel/default", async (_req, res, next) => {
  try {
    res.json(await readDefaultMetamodelDefinition());
  } catch (err) {
    next(err);
  }
});

router.post("/metamodel/import", async (req, res, next) => {
  try {
    const result = await importMetamodelDefinition(req.body);
    if (!result.success) return res.status(400).json(result);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.get("/component-types", async (_req, res, next) => {
  try {
    res.json(await getComponentTypes());
  } catch (err) {
    next(err);
  }
});

router.post("/component-types", async (req, res, next) => {
  try {
    const { name, color, icon, description, customPropertyKeys, shape, category, layer, isRequiredInViewpoint, allowedInViewpointIds, acknowledgeDuplicate } = req.body as {
      acknowledgeDuplicate?: boolean;
      name?: string;
      color?: string;
      icon?: string;
      description?: string;
      customPropertyKeys?: string[];
      shape?: string;
      category?: string;
      layer?: string;
      isRequiredInViewpoint?: boolean;
      allowedInViewpointIds?: string[];
    };
    if (!name?.trim()) return res.status(400).json({ error: "Bitte einen Namen eingeben.", field: "name" });
    const check = checkTypeNameDuplicates("DUPLICATE_COMPONENT_TYPE", "component-type", await getComponentTypes(), name);
    const id = crypto.randomUUID();
    const ct = await addComponentType({
      id,
      name: name.trim(),
      color: color ?? "#475569",
      icon: icon ?? "box",
      description: description ?? "",
      customPropertyKeys: customPropertyKeys ?? [],
      shape: (shape as ComponentShape) ?? "box",
      category: category?.trim() || "Standard",
      layer: layer?.trim() || category?.trim() || "Business",
      isRequiredInViewpoint: Boolean(isRequiredInViewpoint),
      allowedInViewpointIds: allowedInViewpointIds ?? []
    }, check.event("created", { id, name: name.trim() }, acknowledgeDuplicate === true));
    res.status(201).json({ ...ct, warnings: check.warnings });
  } catch (err) {
    next(err);
  }
});

router.patch("/component-types/:id", async (req, res, next) => {
  try {
    const { acknowledgeDuplicate, ...patch } = req.body as Partial<ComponentType> & { acknowledgeDuplicate?: boolean };
    const types = await getComponentTypes();
    const existing = types.find((type) => type.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Component type not found." });
    const renamed = typeof patch.name === "string" && patch.name !== existing.name;
    const check = checkTypeNameDuplicates("DUPLICATE_COMPONENT_TYPE", "component-type", renamed ? types : [], patch.name ?? "", existing.id);
    const updated = await updateComponentType(req.params.id, patch,
      check.event("updated", { id: existing.id, name: patch.name ?? existing.name }, acknowledgeDuplicate === true));
    if (!updated) return res.status(404).json({ error: "Component type not found." });
    res.json({ ...updated, warnings: check.warnings });
  } catch (err) {
    next(err);
  }
});

router.delete("/component-types/:id", async (req, res, next) => {
  try {
    const existing = (await getComponentTypes()).find((type) => type.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Diesen Komponenten-Typ gibt es nicht." });
    const inUse = await typeInUse("component", existing.id, existing.name);
    if (inUse) return res.status(409).json(inUse);
    const deleted = await deleteComponentType(req.params.id);
    if (!deleted) return res.status(404).json({ error: "Component type not found." });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

// ── Connection Types ─────────────────────────────────────────────────────────

router.get("/connection-types", async (_req, res, next) => {
  try {
    res.json(await getConnectionTypes());
  } catch (err) {
    next(err);
  }
});

router.post("/connection-types", async (req, res, next) => {
  try {
    const {
      name,
      color,
      lineStyle,
      allowedSourceTypeIds,
      allowedTargetTypeIds,
      description,
      category,
      requiredForSourceTypes,
      requiredForTargetTypes,
      directionDescription,
      acknowledgeDuplicate
    } = req.body as {
      acknowledgeDuplicate?: boolean;
      name?: string;
      color?: string;
      lineStyle?: string;
      allowedSourceTypeIds?: string[];
      allowedTargetTypeIds?: string[];
      description?: string;
      category?: string;
      requiredForSourceTypes?: string[];
      requiredForTargetTypes?: string[];
      directionDescription?: string;
    };
    if (!name?.trim()) return res.status(400).json({ error: "Bitte einen Namen eingeben.", field: "name" });
    const check = checkTypeNameDuplicates("DUPLICATE_CONNECTION_TYPE", "connection-type", await getConnectionTypes(), name);
    const id = crypto.randomUUID();
    const ct = await addConnectionType({
      id,
      name: name.trim(),
      color: color ?? "#475569",
      lineStyle: (lineStyle as "solid" | "dashed" | "dotted") ?? "solid",
      allowedSourceTypeIds: allowedSourceTypeIds ?? [],
      allowedTargetTypeIds: allowedTargetTypeIds ?? [],
      description: description ?? "",
      category: category?.trim() || "Standard",
      requiredForSourceTypes: requiredForSourceTypes ?? [],
      requiredForTargetTypes: requiredForTargetTypes ?? [],
      directionDescription: directionDescription ?? ""
    }, check.event("created", { id, name: name.trim() }, acknowledgeDuplicate === true));
    res.status(201).json({ ...ct, warnings: check.warnings });
  } catch (err) {
    next(err);
  }
});

router.patch("/connection-types/:id", async (req, res, next) => {
  try {
    const { acknowledgeDuplicate, ...patch } = req.body as Partial<ConnectionType> & { acknowledgeDuplicate?: boolean };
    const types = await getConnectionTypes();
    const existing = types.find((type) => type.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Connection type not found." });
    const renamed = typeof patch.name === "string" && patch.name !== existing.name;
    const check = checkTypeNameDuplicates("DUPLICATE_CONNECTION_TYPE", "connection-type", renamed ? types : [], patch.name ?? "", existing.id);
    const updated = await updateConnectionType(req.params.id, patch,
      check.event("updated", { id: existing.id, name: patch.name ?? existing.name }, acknowledgeDuplicate === true));
    if (!updated) return res.status(404).json({ error: "Connection type not found." });
    res.json({ ...updated, warnings: check.warnings });
  } catch (err) {
    next(err);
  }
});

router.delete("/connection-types/:id", async (req, res, next) => {
  try {
    const existing = (await getConnectionTypes()).find((type) => type.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Diesen Verbindungs-Typ gibt es nicht." });
    const inUse = await typeInUse("connection", existing.id, existing.name);
    if (inUse) return res.status(409).json(inUse);
    const deleted = await deleteConnectionType(req.params.id);
    if (!deleted) return res.status(404).json({ error: "Connection type not found." });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

// ── Connection Rules ─────────────────────────────────────────────────────────

/** LG-06/LG-07: Regeln nur zwischen bestehenden Typen, ohne Widerspruch und ohne Doppelung. */
function connectionRuleProblem(
  state: SidebarState,
  rule: Partial<Pick<ConnectionRule, "sourceComponentTypeId" | "connectionTypeId" | "targetComponentTypeId" | "allowed" | "required" | "minOccurrences" | "maxOccurrences">>,
  excludeId?: string
): { status: number; error: string; code: string } | null {
  const bad = (error: string, code = "INVALID_CONNECTION_RULE") => ({ status: 400, error, code });
  if (typeof rule.sourceComponentTypeId !== "string" || !state.componentTypes.some((type) => type.id === rule.sourceComponentTypeId)) return bad("Bitte einen bestehenden Quell-Komponententyp wählen.");
  if (typeof rule.targetComponentTypeId !== "string" || !state.componentTypes.some((type) => type.id === rule.targetComponentTypeId)) return bad("Bitte einen bestehenden Ziel-Komponententyp wählen.");
  if (typeof rule.connectionTypeId !== "string" || !state.connectionTypes.some((type) => type.id === rule.connectionTypeId)) return bad("Bitte einen bestehenden Verbindungstyp wählen.");
  if (rule.allowed !== undefined && typeof rule.allowed !== "boolean") return bad("„Erlaubt“ muss ja oder nein sein.");
  if (rule.required !== undefined && typeof rule.required !== "boolean") return bad("„Pflicht“ muss ja oder nein sein.");
  if (rule.allowed === false && rule.required === true) return bad("Eine Verbindung kann nicht zugleich verboten und Pflicht sein.");
  for (const value of [rule.minOccurrences, rule.maxOccurrences]) {
    if (value !== undefined && value !== null && (!Number.isInteger(value) || (value as number) < 0)) return bad("Mindest- und Höchstanzahl müssen ganze Zahlen ab 0 sein.");
  }
  if (typeof rule.minOccurrences === "number" && typeof rule.maxOccurrences === "number" && rule.minOccurrences > rule.maxOccurrences) {
    return bad("Die Mindestanzahl darf nicht größer als die Höchstanzahl sein.");
  }
  const duplicate = state.connectionRules.some((other) => other.id !== excludeId && other.sourceComponentTypeId === rule.sourceComponentTypeId
    && other.connectionTypeId === rule.connectionTypeId && other.targetComponentTypeId === rule.targetComponentTypeId);
  if (duplicate) return { status: 409, error: "Für diese Kombination aus Quelle, Verbindungstyp und Ziel gibt es bereits eine Regel.", code: "DUPLICATE_CONNECTION_RULE" };
  return null;
}

router.get("/connection-rules", async (_req, res, next) => {
  try {
    res.json(await getConnectionRules());
  } catch (err) {
    next(err);
  }
});

router.post("/connection-rules", async (req, res, next) => {
  try {
    const { sourceComponentTypeId, connectionTypeId, targetComponentTypeId, allowed, required, severity, description, rationale, viewpointIds, minOccurrences, maxOccurrences } = req.body as {
      sourceComponentTypeId?: string;
      connectionTypeId?: string;
      targetComponentTypeId?: string;
      allowed?: boolean;
      required?: boolean;
      severity?: "error" | "warning";
      description?: string;
      rationale?: string;
      viewpointIds?: string[];
      minOccurrences?: number;
      maxOccurrences?: number;
    };
    const problem = connectionRuleProblem(await readSidebarState(), { sourceComponentTypeId, connectionTypeId, targetComponentTypeId, allowed: allowed ?? true, required: required ?? false, minOccurrences, maxOccurrences });
    if (problem) return res.status(problem.status).json({ error: problem.error, code: problem.code });
    const rule = await addConnectionRule({
      id: crypto.randomUUID(),
      sourceComponentTypeId: sourceComponentTypeId!,
      connectionTypeId: connectionTypeId!,
      targetComponentTypeId: targetComponentTypeId!,
      allowed: allowed ?? true,
      required: required ?? false,
      severity: severity ?? "error",
      description: description ?? "",
      rationale: rationale ?? "",
      viewpointIds: viewpointIds ?? [],
      minOccurrences,
      maxOccurrences
    });
    res.status(201).json(rule);
  } catch (err) {
    next(err);
  }
});

router.patch("/connection-rules/:id", async (req, res, next) => {
  try {
    const state = await readSidebarState();
    const existing = state.connectionRules.find((rule) => rule.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Diese Connection Rule gibt es nicht." });
    const problem = connectionRuleProblem(state, { ...existing, ...(req.body as Partial<ConnectionRule>) }, existing.id);
    if (problem) return res.status(problem.status).json({ error: problem.error, code: problem.code });
    const updated = await updateConnectionRule(req.params.id, req.body);
    if (!updated) return res.status(404).json({ error: "Connection rule not found." });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.delete("/connection-rules/:id", async (req, res, next) => {
  try {
    const deleted = await deleteConnectionRule(req.params.id);
    if (!deleted) return res.status(404).json({ error: "Connection rule not found." });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

router.get("/viewpoints", async (_req, res, next) => {
  try {
    res.json(await getViewpoints());
  } catch (err) {
    next(err);
  }
});

router.post("/viewpoints", async (req, res, next) => {
  try {
    const {
      name,
      description,
      stakeholderRole,
      allowedComponentTypeIds,
      allowedConnectionTypeIds,
      requiredComponentTypeIds,
      requiredConnectionTypeIds,
      maxVisibleLayers,
      purpose
    } = req.body as {
      name?: string;
      description?: string;
      stakeholderRole?: string;
      allowedComponentTypeIds?: string[];
      allowedConnectionTypeIds?: string[];
      requiredComponentTypeIds?: string[];
      requiredConnectionTypeIds?: string[];
      maxVisibleLayers?: number;
      purpose?: string;
    };
    if (!name?.trim()) return res.status(400).json({ error: "Bitte einen Namen eingeben.", field: "name" });
    const viewpoint = await addViewpoint({
      id: crypto.randomUUID(),
      name: name.trim(),
      description: description ?? "",
      stakeholderRole: stakeholderRole ?? "",
      allowedComponentTypeIds: allowedComponentTypeIds ?? [],
      allowedConnectionTypeIds: allowedConnectionTypeIds ?? [],
      requiredComponentTypeIds: requiredComponentTypeIds ?? [],
      requiredConnectionTypeIds: requiredConnectionTypeIds ?? [],
      maxVisibleLayers,
      purpose: purpose ?? ""
    });
    res.status(201).json(viewpoint);
  } catch (err) {
    next(err);
  }
});

router.patch("/viewpoints/:id", async (req, res, next) => {
  try {
    const updated = await updateViewpoint(req.params.id, req.body);
    if (!updated) return res.status(404).json({ error: "Viewpoint not found." });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.delete("/viewpoints/:id", async (req, res, next) => {
  try {
    const deleted = await deleteViewpoint(req.params.id);
    if (!deleted) return res.status(404).json({ error: "Viewpoint not found." });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

router.get("/components", async (_req, res, next) => {
  try {
    res.json(await getComponents());
  } catch (err) {
    next(err);
  }
});

router.post("/components", async (req, res, next) => {
  try {
    const { name, componentTypeId, properties, description, externalId, acknowledgeDuplicate, acknowledgePlaceholder } = req.body as {
      name?: string;
      componentTypeId?: string;
      properties?: Record<string, string>;
      description?: string;
      externalId?: unknown;
      acknowledgeDuplicate?: boolean;
      acknowledgePlaceholder?: boolean;
    };
    const checkedName = checkElementName(name, { acknowledgePlaceholder });
    if ("error" in checkedName) return res.status(400).json(checkedName);
    if (!componentTypeId) return res.status(400).json({ error: "Bitte einen Komponenten-Typ wählen.", field: "componentTypeId" });
    // LG-03/SEC-03: nur Typen des eigenen Mandanten – sonst entstünde ein unsichtbares Element.
    if (!(await getComponentTypes()).some((type) => type.id === componentTypeId)) {
      return res.status(400).json({ error: "Diesen Komponenten-Typ gibt es im aktiven Metamodell nicht.", code: "COMPONENT_TYPE_MISSING", field: "componentTypeId" });
    }
    await requireTypedRight("component", "create", componentTypeId);
    const external = parseExternalId(externalId);
    if (external.error) return res.status(400).json({ error: external.error });
    const components = await getComponents();
    if (external.value && components.some((item) => item.externalId === external.value)) {
      return res.status(409).json({ error: "Diese Externe ID wird bereits von einer anderen Komponente verwendet." });
    }
    const duplicates = findDuplicateComponents(components, { name: checkedName.name, componentTypeId });
    const id = crypto.randomUUID();
    const comp = await addComponent({
      id,
      version: 1,
      name: checkedName.name,
      componentTypeId,
      properties: properties ?? {},
      description: description ?? "",
      ...(external.value ? { externalId: external.value } : {})
    }, duplicateAuditEvent("component", "created", { id, name: checkedName.name }, duplicates, acknowledgeDuplicate === true));
    res.status(201).json({ ...comp, warnings: duplicateComponentWarnings(duplicates) });
  } catch (err) {
    next(err);
  }
});

const SOURCE_LABELS: Record<IntegrationKind, string> = { servicenow: "ServiceNow", "jira-assets": "Jira Assets", rest: "der angebundenen CMDB" };
function sourceKindOf(externalId: string | undefined): IntegrationKind | undefined {
  const kind = integrationKindOf(externalId);
  return (INTEGRATION_KINDS as readonly string[]).includes(kind ?? "") ? kind as IntegrationKind : undefined;
}

function managedError(label: string, fields: string[], kind: IntegrationKind) {
  return {
    error: `„${label}“ wird in ${SOURCE_LABELS[kind]} gepflegt. ${fields.join(", ")} ${fields.length === 1 ? "kann" : "können"} nur dort geändert werden.`,
    code: "MANAGED_BY_SOURCE_SYSTEM",
    source: kind,
    fields
  };
}

router.patch("/components/:id", async (req, res, next) => {
  try {
    const version = expectedVersion(req.header("if-match"));
    // Both confirmation flags only steer the checks and are never stored on the component.
    const { acknowledgeDuplicate, acknowledgePlaceholder, ...patch } = { ...req.body } as Record<string, unknown>;
    const components = await getComponents();
    const existing = components.find((item) => item.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Component not found." });
    // #152: Bearbeiten-Recht am bisherigen Typ – und bei einem Typwechsel auch am neuen.
    await requireTypedRight("component", "update", existing.componentTypeId);
    if (typeof patch.componentTypeId === "string" && patch.componentTypeId !== existing.componentTypeId) {
      await requireTypedRight("component", "update", patch.componentTypeId);
    }
    // #157: Was aus einem Quellsystem kommt, wird dort gepflegt – sonst überschreibt der nächste Abgleich die Änderung.
    const sourceKind = sourceKindOf(existing.externalId);
    if (sourceKind) {
      const managed = await managedPropertiesByType(await readSidebarState(), sourceKind);
      const locked = managed ? lockedComponentFields(existing, patch, managed) : [];
      if (locked.length > 0) return res.status(409).json(managedError(existing.name, locked, sourceKind));
    }
    // #108: the server checks the name too, so no client can store an empty name or an unconfirmed placeholder.
    if ("name" in patch) {
      const checkedName = checkElementName(patch.name, { previousName: existing.name, acknowledgePlaceholder: acknowledgePlaceholder === true });
      if ("error" in checkedName) return res.status(400).json(checkedName);
      patch.name = checkedName.name;
    }
    // #111: a type change must keep every existing connection of the component valid.
    if ("componentTypeId" in patch && patch.componentTypeId !== existing.componentTypeId) {
      const state = await readSidebarState();
      const nextType = typeof patch.componentTypeId === "string"
        ? state.componentTypes.find((type) => type.id === patch.componentTypeId)
        : undefined;
      if (!nextType) {
        return res.status(400).json({ error: "Diesen Komponenten-Typ gibt es im aktiven Metamodell nicht.", code: "COMPONENT_TYPE_MISSING", field: "componentTypeId" });
      }
      const rejectingDiagrams = diagramsRejectingTypeChange(state, existing.id, nextType.id);
      if (rejectingDiagrams.length > 0) {
        return res.status(400).json({
          error: `Der Typ kann nicht auf „${nextType.name}“ geändert werden: Im Viewpoint dieser Diagramme ist er nicht erlaubt: ${rejectingDiagrams.join("; ")}. Bitte die Komponente zuerst aus diesen Diagrammen entfernen.`,
          code: "TYPE_CHANGE_VIEWPOINT_DENIED",
          field: "componentTypeId"
        });
      }
      const invalidConnections = connectionsInvalidAfterTypeChange(state, existing.id, nextType.id);
      if (invalidConnections.length > 0) {
        const list = invalidConnections.map((item) => item.label).join("; ");
        const lead = invalidConnections.length === 1
          ? "Diese Verbindung wäre laut Metamodell nicht mehr erlaubt"
          : `Diese ${invalidConnections.length} Verbindungen wären laut Metamodell nicht mehr erlaubt`;
        return res.status(400).json({
          error: `Der Typ kann nicht auf „${nextType.name}“ geändert werden. ${lead}: ${list}. Bitte zuerst entfernen oder ändern.`,
          code: "TYPE_CHANGE_INVALID_CONNECTIONS",
          field: "componentTypeId",
          invalidConnections
        });
      }
    }
    if ("externalId" in patch) {
      const external = parseExternalId(patch.externalId);
      if (external.error) return res.status(400).json({ error: external.error });
      if (external.value && components.some((item) => item.externalId === external.value && item.id !== req.params.id)) {
        return res.status(409).json({ error: "Diese Externe ID wird bereits von einer anderen Komponente verwendet." });
      }
      patch.externalId = external.value;
    }
    const identity = changedComponentIdentity(existing, patch);
    const duplicates = identity ? findDuplicateComponents(components, identity, existing.id) : [];
    const event = identity
      ? duplicateAuditEvent("component", "updated", { id: existing.id, name: identity.name }, duplicates, acknowledgeDuplicate === true)
      : undefined;
    const updated = await updateComponent(req.params.id, patch, version, event);
    if (!updated) return res.status(404).json({ error: "Component not found." });
    res.json({ ...updated, warnings: duplicateComponentWarnings(duplicates) });
  } catch (err) {
    next(err);
  }
});

router.delete("/components/:id", async (req, res, next) => {
  try {
    const target = (await getComponents()).find((item) => item.id === req.params.id);
    if (target) await requireRemoveRight("component", target.id, target.componentTypeId);
    const deleted = await deleteComponent(req.params.id, expectedVersion(req.header("if-match")));
    if (!deleted) return res.status(404).json({ error: "Component not found." });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

// ── Connections ──────────────────────────────────────────────────────────────

/** LG-05: dieselbe Beziehung (Quelle, Typ, Ziel) gibt es nur einmal – Duplikate lägen im Diagramm deckungsgleich übereinander. */
function duplicateConnection(state: SidebarState, candidate: { id: string; sourceComponentId: string; targetComponentId: string; connectionTypeId: string }) {
  const other = state.connections.find((item) => item.id !== candidate.id && item.sourceComponentId === candidate.sourceComponentId
    && item.targetComponentId === candidate.targetComponentId && item.connectionTypeId === candidate.connectionTypeId);
  if (!other) return null;
  const name = (id: string) => state.components.find((item) => item.id === id)?.name ?? "?";
  const type = state.connectionTypes.find((item) => item.id === candidate.connectionTypeId)?.name ?? "";
  return {
    error: `Die Verbindung „${name(candidate.sourceComponentId)} → ${name(candidate.targetComponentId)}“ (${type}) gibt es bereits.`,
    code: "DUPLICATE_CONNECTION",
    existingId: other.id
  };
}

router.get("/connections", async (_req, res, next) => {
  try {
    res.json(await getConnections());
  } catch (err) {
    next(err);
  }
});

router.post("/connections", async (req, res, next) => {
  try {
    const { name, connectionTypeId, sourceComponentId, targetComponentId, description, properties, externalId } = req.body as {
      name?: string;
      connectionTypeId?: string;
      sourceComponentId?: string;
      targetComponentId?: string;
      description?: string;
      properties?: Record<string, string>;
      externalId?: unknown;
    };
    if (!connectionTypeId) return res.status(400).json({ error: "connectionTypeId is required." });
    if (!sourceComponentId) return res.status(400).json({ error: "sourceComponentId is required." });
    if (!targetComponentId) return res.status(400).json({ error: "targetComponentId is required." });
    await requireTypedRight("connection", "create", connectionTypeId);
    const external = parseExternalId(externalId);
    if (external.error) return res.status(400).json({ error: external.error });
    const candidate = {
      id: crypto.randomUUID(),
      version: 1,
      name: name ?? "",
      connectionTypeId,
      sourceComponentId,
      targetComponentId,
      description: description ?? "",
      properties: properties ?? {},
      ...(external.value ? { externalId: external.value } : {})
    };
    const state = await readSidebarState();
    if (external.value && state.connections.some((item) => item.externalId === external.value)) {
      return res.status(409).json({ error: "Diese Externe ID wird bereits von einer anderen Verbindung verwendet." });
    }
    const validation = validateConnectionInstance(candidate, state);
    if (!validation.valid) return res.status(400).json({ error: validation.errors[0]?.message ?? "Connection is not valid.", ...validation });
    const duplicate = duplicateConnection(state, candidate);
    if (duplicate) return res.status(409).json(duplicate);
    const conn = await addConnection(candidate);
    res.status(201).json(conn);
  } catch (err) {
    next(err);
  }
});

router.patch("/connections/:id", async (req, res, next) => {
  try {
    const version = expectedVersion(req.header("if-match"));
    const state = await readSidebarState();
    const existing = state.connections.find((connection) => connection.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Connection not found." });
    const patch = { ...req.body } as Record<string, unknown>;
    // #152: Bearbeiten-Recht am bisherigen Verbindungstyp – und bei einem Typwechsel auch am neuen.
    await requireTypedRight("connection", "update", existing.connectionTypeId);
    if (typeof patch.connectionTypeId === "string" && patch.connectionTypeId !== existing.connectionTypeId) {
      await requireTypedRight("connection", "update", patch.connectionTypeId);
    }
    const connectionSource = sourceKindOf(existing.externalId);
    if (connectionSource && await managedPropertiesByType(state, connectionSource)) {
      const locked = lockedConnectionFields(existing, patch);
      if (locked.length > 0) return res.status(409).json(managedError(existing.name || "Verbindung", locked, connectionSource));
    }
    if ("externalId" in patch) {
      const external = parseExternalId(patch.externalId);
      if (external.error) return res.status(400).json({ error: external.error });
      if (external.value && state.connections.some((item) => item.externalId === external.value && item.id !== req.params.id)) {
        return res.status(409).json({ error: "Diese Externe ID wird bereits von einer anderen Verbindung verwendet." });
      }
      patch.externalId = external.value;
    }
    const candidate = { ...existing, ...patch, id: req.params.id };
    const validation = validateConnectionInstance(candidate, state);
    if (!validation.valid) return res.status(400).json({ error: validation.errors[0]?.message ?? "Connection is not valid.", ...validation });
    const duplicate = duplicateConnection(state, candidate);
    if (duplicate) return res.status(409).json(duplicate);
    const updated = await updateConnection(req.params.id, patch, version);
    if (!updated) return res.status(404).json({ error: "Connection not found." });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.delete("/connections/:id", async (req, res, next) => {
  try {
    const target = (await getConnections()).find((item) => item.id === req.params.id);
    if (target) await requireRemoveRight("connection", target.id, target.connectionTypeId);
    const deleted = await deleteConnection(req.params.id, expectedVersion(req.header("if-match")));
    if (!deleted) return res.status(404).json({ error: "Connection not found." });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

// ── Diagrams ─────────────────────────────────────────────────────────────────

router.get("/diagrams", async (_req, res, next) => {
  try {
    res.json(await getDiagrams());
  } catch (err) {
    next(err);
  }
});

router.post("/diagrams", async (req, res, next) => {
  try {
    const { name, description, viewpointId, acknowledgePlaceholder } = req.body as { name?: string; description?: string; viewpointId?: string; acknowledgePlaceholder?: boolean };
    const checkedName = checkElementName(name, { acknowledgePlaceholder });
    if ("error" in checkedName) return res.status(400).json(checkedName);
    const state = await readSidebarState();
    const diagram = await addDiagram({
      id: crypto.randomUUID(),
      version: 1,
      name: checkedName.name,
      description: description ?? "",
      componentIds: [],
      connectionIds: [],
      positions: {},
      metamodelId: state.metamodel.id,
      viewpointId
    });
    res.status(201).json(diagram);
  } catch (err) {
    next(err);
  }
});

router.post("/diagrams/:id/components", async (req, res, next) => {
  try {
    const version = expectedVersion(req.header("if-match"));
    const { name, componentTypeId, properties, description, externalId, position, acknowledgeDuplicate, acknowledgePlaceholder } = req.body as {
      name?: string;
      componentTypeId?: string;
      properties?: Record<string, string>;
      description?: string;
      externalId?: unknown;
      position?: { x?: unknown; y?: unknown };
      acknowledgeDuplicate?: boolean;
      acknowledgePlaceholder?: boolean;
    };
    const checkedName = checkElementName(name, { acknowledgePlaceholder });
    if ("error" in checkedName) return res.status(400).json(checkedName);
    if (!componentTypeId) return res.status(400).json({ error: "componentTypeId is required." });
    if (!position || typeof position.x !== "number" || !Number.isFinite(position.x)
      || typeof position.y !== "number" || !Number.isFinite(position.y)) {
      return res.status(400).json({ error: "position with finite x and y is required." });
    }
    const state = await readSidebarState();
    const diagram = state.diagrams.find((item) => item.id === req.params.id);
    if (!diagram) return res.status(404).json({ error: "Diagram not found." });
    if (!state.componentTypes.some((item) => item.id === componentTypeId)) {
      return res.status(400).json({ error: "componentTypeId is not part of the active metamodel." });
    }
    // #152: Komponente dieses Typs anlegen und das Diagramm bearbeiten.
    await requireTypedRight("component", "create", componentTypeId);
    assertCan("diagram", "update");
    const external = parseExternalId(externalId);
    if (external.error) return res.status(400).json({ error: external.error });
    if (external.value && state.components.some((item) => item.externalId === external.value)) {
      return res.status(409).json({ error: "Diese Externe ID wird bereits von einer anderen Komponente verwendet." });
    }
    const duplicates = findDuplicateComponents(state.components, { name: checkedName.name, componentTypeId });
    const id = crypto.randomUUID();
    const result = await addComponentToDiagram({
      id,
      version: 1,
      name: checkedName.name,
      componentTypeId,
      properties: properties ?? {},
      description: description ?? "",
      ...(external.value ? { externalId: external.value } : {})
    }, diagram.id, { x: position.x, y: position.y }, version,
    duplicateAuditEvent("component", "created", { id, name: checkedName.name }, duplicates, acknowledgeDuplicate === true));
    res.status(201).json({ ...result, warnings: duplicateComponentWarnings(duplicates) });
  } catch (err) {
    next(err);
  }
});

router.post("/diagrams/:id/connections", async (req, res, next) => {
  try {
    const { name, connectionTypeId, sourceComponentId, targetComponentId, description, properties } = req.body as {
      name?: string;
      connectionTypeId?: string;
      sourceComponentId?: string;
      targetComponentId?: string;
      description?: string;
      properties?: Record<string, string>;
    };
    if (!connectionTypeId) return res.status(400).json({ error: "connectionTypeId is required." });
    if (!sourceComponentId) return res.status(400).json({ error: "sourceComponentId is required." });
    if (!targetComponentId) return res.status(400).json({ error: "targetComponentId is required." });

    const state = await readSidebarState();
    const diagram = state.diagrams.find((item) => item.id === req.params.id);
    if (!diagram) return res.status(404).json({ error: "Diagram not found." });
    if (!diagram.componentIds.includes(sourceComponentId) || !diagram.componentIds.includes(targetComponentId)) {
      return res.status(400).json({ error: "Connection source and target must both be visible in the diagram." });
    }

    const existing = state.connections.find((connection) =>
      connection.connectionTypeId === connectionTypeId &&
      connection.sourceComponentId === sourceComponentId &&
      connection.targetComponentId === targetComponentId
    );
    // #152: Eine vorhandene Verbindung nur ins Diagramm holen braucht kein Anlegen-Recht – eine neue schon.
    if (!existing) await requireTypedRight("connection", "create", connectionTypeId);
    const candidate = existing ?? {
      id: crypto.randomUUID(),
      version: 1,
      name: name ?? "",
      connectionTypeId,
      sourceComponentId,
      targetComponentId,
      description: description ?? "",
      properties: properties ?? {}
    };
    const validation = validateConnectionInstance(candidate, state, diagram);
    if (!validation.valid) return res.status(400).json({ error: validation.errors[0]?.message ?? "Connection is not valid.", ...validation });

    const result = await addConnectionToDiagram(candidate, diagram.id);
    res.status(existing ? 200 : 201).json({ ...result, created: !existing });
  } catch (err) {
    next(err);
  }
});

router.get("/diagrams/:id", async (req, res, next) => {
  try {
    const aggregate = await getDiagramWithContents(req.params.id);
    if (!aggregate) return res.status(404).json({ error: "Diagram not found." });
    res.json(aggregate);
  } catch (err) {
    next(err);
  }
});

router.get("/diagrams/:id/validate", async (req, res, next) => {
  try {
    const state = await readSidebarState();
    const diagram = state.diagrams.find((item) => item.id === req.params.id);
    if (!diagram) return res.status(404).json({ error: "Diagram not found." });
    res.json(validateDiagram(diagram, state));
  } catch (err) {
    next(err);
  }
});

router.patch("/diagrams/:id", async (req, res, next) => {
  try {
    const version = expectedVersion(req.header("if-match"));
    const state = await readSidebarState();
    const existing = state.diagrams.find((diagram) => diagram.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Diagram not found." });
    // The confirmation flag only steers the name check and is never stored on the diagram.
    const { acknowledgePlaceholder, ...patch } = { ...req.body } as Record<string, unknown>;
    // #113: renaming a diagram follows the same name rule as creating one.
    if ("name" in patch) {
      const checkedName = checkElementName(patch.name, { previousName: existing.name, acknowledgePlaceholder: acknowledgePlaceholder === true });
      if ("error" in checkedName) return res.status(400).json(checkedName);
      patch.name = checkedName.name;
    }
    const candidate = { ...existing, ...patch, id: req.params.id };
    const validation = validateDiagram(candidate, state, { includeRequiredRules: false });
    if (!validation.valid) return res.status(400).json({ error: validation.errors[0]?.message ?? "Diagram is not valid.", ...validation });
    const updated = await updateDiagram(req.params.id, patch, version);
    if (!updated) return res.status(404).json({ error: "Diagram not found." });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.delete("/diagrams/:id", async (req, res, next) => {
  try {
    await requireRemoveRight("diagram", req.params.id);
    const deleted = await deleteDiagram(req.params.id, expectedVersion(req.header("if-match")));
    if (!deleted) return res.status(404).json({ error: "Diagram not found." });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof PreconditionError) {
    res.status(error.status).json({ error: error.message, code: error.status === 428 ? "PRECONDITION_REQUIRED" : "PRECONDITION_INVALID" });
    return;
  }
  if (error instanceof ResourceNotFoundError) {
    res.status(404).json({ error: error.message, code: "RESOURCE_NOT_FOUND" });
    return;
  }
  if (error instanceof OptimisticLockError) {
    res.status(409).json({
      error: "Das Objekt wurde zwischenzeitlich geändert. Neu laden oder bewusst gegen den aktuellen Stand überschreiben.",
      code: "OPTIMISTIC_LOCK_CONFLICT",
      current: error.current
    });
    return;
  }
  next(error);
});

export default router;
