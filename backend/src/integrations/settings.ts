import type { SidebarState } from "../Sidebar/sidebarTypes.js";
import { AUTH_MODES, IntegrationInputError, type AuthMode, type ClassMapping, type FieldMapping, type IntegrationProvider, type IntegrationSettings, type RelationMapping } from "./provider.js";

/** Einstellungen einer Schnittstelle (#157) prüfen und lesen – gleich für alle Quellsysteme, Regeln je System. */
export const MAX_ITEMS_LIMIT = 5000;
export const MAX_RELATIONS_LIMIT = 10000;
const MAX_MAPPINGS = 50;
/** Spaltennamen des Imports – eine gleichnamige Eigenschaft würde mit ihnen verwechselt. */
const IMPORT_COLUMNS = new Set(["id", "externeid", "externalid", "extid", "name", "bezeichnung", "beschreibung", "description", "typ", "type", "elementtyp", "komponententyp"]);

/** Prüft die Einstellungen aus einer Anfrage gegen das aktuelle Metamodell. */
export function parseSettings(input: unknown, state: Pick<SidebarState, "componentTypes" | "connectionTypes">, provider: Pick<IntegrationProvider, "rules" | "authModes" | "parseSource">): IntegrationSettings {
  const { rules } = provider;
  if (!input || typeof input !== "object") throw new IntegrationInputError("Die Zuordnung fehlt.");
  const raw = input as Record<string, unknown>;
  const componentTypeIds = new Set(state.componentTypes.filter((type) => !type.isAbstract).map((type) => type.id));
  const connectionTypeIds = new Set(state.connectionTypes.map((type) => type.id));

  const list = (value: unknown, label: string): Record<string, unknown>[] => {
    if (!Array.isArray(value)) throw new IntegrationInputError(`${label} muss eine Liste sein.`);
    if (value.length > MAX_MAPPINGS) throw new IntegrationInputError(`Höchstens ${MAX_MAPPINGS} Einträge bei ${label}.`);
    return value.map((item) => (item && typeof item === "object" ? item as Record<string, unknown> : {}));
  };
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

  const classMappings: ClassMapping[] = [];
  for (const item of list(raw.classMappings, rules.classLabel)) {
    const className = rules.lowercaseClassNames ? text(item.className).toLowerCase() : text(item.className);
    const componentTypeId = text(item.componentTypeId);
    if (!rules.className.test(className)) throw new IntegrationInputError(`„${className || "(leer)"}“ ist kein gültiger Name (${rules.classLabel}, z. B. ${rules.classExample}).`);
    if (!componentTypeIds.has(componentTypeId)) throw new IntegrationInputError(`Für „${className}“ ist kein gültiger Komponententyp gewählt.`);
    if (classMappings.some((other) => other.className === className)) throw new IntegrationInputError(`„${className}“ ist doppelt eingetragen.`);
    classMappings.push({ className, componentTypeId });
  }
  if (classMappings.length === 0) throw new IntegrationInputError(`Mindestens eine Zuordnung bei ${rules.classLabel} angeben.`);

  const relationMappings: RelationMapping[] = [];
  for (const item of list(raw.relationMappings, rules.relationLabel)) {
    const relationType = text(item.relationType);
    const connectionTypeId = text(item.connectionTypeId);
    if (!rules.relationType.test(relationType)) throw new IntegrationInputError(`„${relationType || "(leer)"}“ ist kein gültiger Eintrag (${rules.relationLabel}, z. B. „${rules.relationExample}“).`);
    if (!connectionTypeIds.has(connectionTypeId)) throw new IntegrationInputError(`Für „${relationType}“ ist kein gültiger Verbindungstyp gewählt.`);
    if (relationMappings.some((other) => other.relationType === relationType)) throw new IntegrationInputError(`„${relationType}“ ist doppelt eingetragen.`);
    relationMappings.push({ relationType, connectionTypeId });
  }

  // Eigenschaften müssen bei mindestens einem zugeordneten Komponententyp existieren.
  const mappedTypes = new Set(classMappings.map((mapping) => mapping.componentTypeId));
  const propertyKeys = new Set(state.componentTypes.filter((type) => mappedTypes.has(type.id)).flatMap((type) => type.customPropertyKeys ?? []));
  const fieldMappings: FieldMapping[] = [];
  for (const item of raw.fieldMappings === undefined ? [] : list(raw.fieldMappings, "Felder")) {
    const field = rules.lowercaseFields ? text(item.field).toLowerCase() : text(item.field);
    const property = text(item.property);
    if (!rules.field.test(field)) throw new IntegrationInputError(`„${field || "(leer)"}“ ist kein gültiger Feldname (z. B. ${rules.fieldExample}).`);
    if (rules.reservedFields.has(rules.lowercaseFields ? field : field.toLowerCase())) {
      throw new IntegrationInputError(`Das Feld „${field}“ wird ohnehin übernommen (Name, Beschreibung, Klasse).`);
    }
    if (IMPORT_COLUMNS.has(property.toLowerCase().replace(/[^a-z]/g, ""))) {
      throw new IntegrationInputError(`Die Eigenschaft „${property}“ heißt wie eine Standardspalte (Name, Typ, Beschreibung …) und kann nicht zugeordnet werden.`);
    }
    if (!propertyKeys.has(property)) {
      throw new IntegrationInputError(`Die Eigenschaft „${property || "(leer)"}“ gibt es bei keinem der zugeordneten Komponententypen.`);
    }
    if (fieldMappings.some((other) => other.property === property)) throw new IntegrationInputError(`Die Eigenschaft „${property}“ ist doppelt zugeordnet.`);
    fieldMappings.push({ field, property });
  }

  const filter = text(raw.filter);
  if (filter.length > 500 || /[\r\n]/.test(filter)) throw new IntegrationInputError("Der Filter ist zu lang oder enthält Zeilenumbrüche.");
  const maxItems = raw.maxItems === undefined ? 1000 : Number(raw.maxItems);
  if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > MAX_ITEMS_LIMIT) {
    throw new IntegrationInputError(`Die Obergrenze muss zwischen 1 und ${MAX_ITEMS_LIMIT} liegen.`);
  }
  const authMode = raw.authMode === undefined ? provider.authModes[0] : raw.authMode;
  if (!provider.authModes.includes(authMode as AuthMode)) {
    throw new IntegrationInputError(authMode === "oauth" ? "Diese Schnittstelle unterstützt kein OAuth." : "Unbekannte Anmeldeart.");
  }
  if (raw.autoSync !== undefined && typeof raw.autoSync !== "boolean") throw new IntegrationInputError("autoSync muss wahr oder falsch sein.");
  const source = provider.parseSource ? provider.parseSource(raw.source) : undefined;
  return { authMode: authMode as AuthMode, autoSync: raw.autoSync === true, classMappings, relationMappings, fieldMappings, filter, maxItems, ...(source ? { source } : {}) };
}

/** Gespeicherte Einstellungen lesen (tolerant: unbekannte Typen bleiben stehen und fallen in der Vorschau auf). */
export function readStoredSettings(value: unknown): IntegrationSettings {
  const raw = (value && typeof value === "object" ? value : {}) as Partial<IntegrationSettings>;
  return {
    authMode: AUTH_MODES.includes(raw.authMode as AuthMode) ? raw.authMode as AuthMode : "basic",
    autoSync: raw.autoSync === true,
    classMappings: Array.isArray(raw.classMappings) ? raw.classMappings : [],
    relationMappings: Array.isArray(raw.relationMappings) ? raw.relationMappings : [],
    fieldMappings: Array.isArray(raw.fieldMappings) ? raw.fieldMappings : [],
    filter: typeof raw.filter === "string" ? raw.filter : "",
    maxItems: typeof raw.maxItems === "number" ? raw.maxItems : 1000,
    ...(raw.source && typeof raw.source === "object" ? { source: raw.source } : {})
  };
}
