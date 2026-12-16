/**
 * Folders in the navigation tree: free, nested folders below „Komponenten“, „Verbindungen“, „Diagramme“ and „Kataloge“.
 * The tree is one versioned document per company. Every change replaces it as a whole and needs the
 * current version (optimistic lock) – so an undo can never overwrite somebody else's change.
 */

export const FOLDER_SECTIONS = ["components", "connections", "diagrams", "catalogs"] as const;
export type FolderSection = (typeof FOLDER_SECTIONS)[number];

export interface Folder {
  id: string;
  section: FolderSection;
  name: string;
  /** Parent folder of the same section; null = directly below the section. */
  parentId: string | null;
}

export interface FolderTree {
  version: number;
  folders: Folder[];
  /** `${section}:${itemId}` → folder id. Elements without an entry lie directly below the section. */
  placements: Record<string, string>;
}

export const MAX_FOLDERS = 500;
export const MAX_FOLDER_DEPTH = 8;
export const MAX_FOLDER_NAME = 80;
const ID_PATTERN = /^[A-Za-z0-9_:.-]{1,120}$/;

export function emptyFolderTree(version = 1): FolderTree {
  return { version, folders: [], placements: {} };
}

export function placementKey(section: FolderSection, itemId: string): string {
  return `${section}:${itemId}`;
}

function isSection(value: unknown): value is FolderSection {
  return typeof value === "string" && (FOLDER_SECTIONS as readonly string[]).includes(value);
}

/** Reads a stored tree; anything malformed is ignored instead of breaking the navigation. */
export function storedFolderTree(raw: unknown, version: number): FolderTree {
  const parsed = parseFolderTree(raw, null);
  return "tree" in parsed ? { ...parsed.tree, version } : emptyFolderTree(version);
}

export type ExistingItems = Record<FolderSection, ReadonlySet<string>>;

/**
 * Validates a folder tree sent by the client. Folders must be well-formed (unique ids, names, parents of
 * the same section, no cycles, limited depth, no two sibling folders with the same name). Placements
 * must point to a folder of the same section; placements of elements that no longer exist are dropped.
 */
export function parseFolderTree(body: unknown, existing: ExistingItems | null): { tree: Omit<FolderTree, "version"> } | { error: string } {
  if (!body || typeof body !== "object") return { error: "Ordnerstruktur fehlt." };
  const { folders: rawFolders, placements: rawPlacements } = body as Record<string, unknown>;
  if (!Array.isArray(rawFolders)) return { error: "„folders“ muss eine Liste sein." };
  if (rawFolders.length > MAX_FOLDERS) return { error: `Höchstens ${MAX_FOLDERS} Ordner sind möglich.` };

  const folders: Folder[] = [];
  const byId = new Map<string, Folder>();
  for (const raw of rawFolders) {
    if (!raw || typeof raw !== "object") return { error: "Ungültiger Ordner." };
    const { id, section, name, parentId } = raw as Record<string, unknown>;
    if (typeof id !== "string" || !ID_PATTERN.test(id)) return { error: "Ungültige Ordner-ID." };
    if (byId.has(id)) return { error: "Eine Ordner-ID kommt doppelt vor." };
    if (!isSection(section)) return { error: "Ungültiger Bereich für einen Ordner." };
    if (typeof name !== "string" || !name.trim()) return { error: "Bitte einen Ordnernamen eingeben." };
    if (name.trim().length > MAX_FOLDER_NAME) return { error: `Ordnernamen dürfen höchstens ${MAX_FOLDER_NAME} Zeichen lang sein.` };
    if (parentId !== null && parentId !== undefined && typeof parentId !== "string") return { error: "Ungültiger übergeordneter Ordner." };
    const folder: Folder = { id, section, name: name.trim(), parentId: typeof parentId === "string" ? parentId : null };
    folders.push(folder);
    byId.set(id, folder);
  }

  const siblingNames = new Set<string>();
  for (const folder of folders) {
    if (folder.parentId !== null) {
      const parent = byId.get(folder.parentId);
      if (!parent) return { error: `Der übergeordnete Ordner von „${folder.name}“ existiert nicht.` };
      if (parent.section !== folder.section) return { error: `„${folder.name}“ kann nicht in einem Ordner eines anderen Bereichs liegen.` };
    }
    // Walk up: detects cycles (a folder inside itself) and limits the depth.
    let depth = 1;
    let current = folder;
    const seen = new Set([folder.id]);
    while (current.parentId !== null) {
      const parent = byId.get(current.parentId)!;
      if (seen.has(parent.id)) return { error: `„${folder.name}“ kann nicht in sich selbst liegen.` };
      seen.add(parent.id);
      depth += 1;
      if (depth > MAX_FOLDER_DEPTH) return { error: `Ordner können höchstens ${MAX_FOLDER_DEPTH} Ebenen tief verschachtelt werden.` };
      current = parent;
    }
    const siblingKey = `${folder.section}|${folder.parentId ?? ""}|${folder.name.toLocaleLowerCase("de")}`;
    if (siblingNames.has(siblingKey)) return { error: `Es gibt bereits einen Ordner „${folder.name}“ an dieser Stelle.` };
    siblingNames.add(siblingKey);
  }

  if (rawPlacements !== undefined && (!rawPlacements || typeof rawPlacements !== "object" || Array.isArray(rawPlacements))) {
    return { error: "„placements“ muss ein Objekt sein." };
  }
  // Map statt Zuweisung in ein Objekt: Schlüssel aus der Anfrage können so nie in den Prototyp schreiben.
  const placements = new Map<string, string>();
  for (const [key, folderId] of Object.entries((rawPlacements ?? {}) as Record<string, unknown>)) {
    const separator = key.indexOf(":");
    const section = key.slice(0, separator);
    const itemId = key.slice(separator + 1);
    if (separator < 1 || !isSection(section) || !ID_PATTERN.test(itemId)) return { error: "Ungültige Zuordnung eines Elements." };
    if (typeof folderId !== "string") return { error: "Ungültige Zuordnung eines Elements." };
    const folder = byId.get(folderId);
    if (!folder) return { error: "Ein Element ist einem Ordner zugeordnet, den es nicht gibt." };
    if (folder.section !== section) return { error: `Ein Element kann nicht im Ordner „${folder.name}“ eines anderen Bereichs liegen.` };
    if (existing && !existing[section].has(itemId)) continue;
    placements.set(placementKey(section, itemId), folderId);
  }

  return { tree: { folders, placements: Object.fromEntries(placements) } };
}
