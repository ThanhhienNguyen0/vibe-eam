import type { FolderSection, FolderTree, TreeFolder } from "./sidebarTypes";

/** Reine Operationen auf der Ordnerstruktur des Navigationsbaums. Jede gibt eine neue Struktur zurück. */

export type FolderContent = Pick<FolderTree, "folders" | "placements">;

export const EMPTY_FOLDER_TREE: FolderTree = { version: 1, folders: [], placements: {} };
export const MAX_FOLDER_DEPTH = 8;

export const placementKey = (section: FolderSection, itemId: string) => `${section}:${itemId}`;

export function folderOf(tree: FolderContent, section: FolderSection, itemId: string): string | null {
  return tree.placements[placementKey(section, itemId)] ?? null;
}

export function childFolders(tree: FolderContent, section: FolderSection, parentId: string | null): TreeFolder[] {
  return tree.folders
    .filter((folder) => folder.section === section && folder.parentId === parentId)
    .sort((a, b) => a.name.localeCompare(b.name, "de", { sensitivity: "base", numeric: true }));
}

/** Ids of the folder and all folders below it. */
export function folderWithDescendants(tree: FolderContent, folderId: string): Set<string> {
  const ids = new Set([folderId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const folder of tree.folders) {
      if (folder.parentId && ids.has(folder.parentId) && !ids.has(folder.id)) {
        ids.add(folder.id);
        grew = true;
      }
    }
  }
  return ids;
}

function depthOf(tree: FolderContent, folderId: string | null): number {
  let depth = 0;
  let current = folderId;
  while (current) {
    depth += 1;
    current = tree.folders.find((folder) => folder.id === current)?.parentId ?? null;
  }
  return depth;
}

/** Height of the subtree starting at a folder (1 = no subfolders). */
function subtreeHeight(tree: FolderContent, folderId: string): number {
  const children = tree.folders.filter((folder) => folder.parentId === folderId);
  return 1 + Math.max(0, ...children.map((child) => subtreeHeight(tree, child.id)));
}

/** Number of existing elements in the folder and its subfolders. */
export function countItemsIn(tree: FolderContent, section: FolderSection, folderId: string, existingIds: ReadonlySet<string>): number {
  const ids = folderWithDescendants(tree, folderId);
  return Object.entries(tree.placements).filter(([key, target]) => {
    if (!ids.has(target) || !key.startsWith(`${section}:`)) return false;
    return existingIds.has(key.slice(section.length + 1));
  }).length;
}

export function nameTaken(tree: FolderContent, section: FolderSection, parentId: string | null, name: string, exceptId?: string): boolean {
  const wanted = name.trim().toLocaleLowerCase("de");
  return tree.folders.some((folder) =>
    folder.id !== exceptId && folder.section === section && folder.parentId === parentId && folder.name.toLocaleLowerCase("de") === wanted
  );
}

export function folderNameError(tree: FolderContent, section: FolderSection, parentId: string | null, name: string, exceptId?: string): string | null {
  if (!name.trim()) return "Bitte einen Ordnernamen eingeben.";
  if (name.trim().length > 80) return "Höchstens 80 Zeichen.";
  if (nameTaken(tree, section, parentId, name, exceptId)) return `Es gibt hier schon einen Ordner „${name.trim()}“.`;
  return null;
}

export function addFolder(tree: FolderContent, folder: TreeFolder): FolderContent | null {
  if (folderNameError(tree, folder.section, folder.parentId, folder.name)) return null;
  if (depthOf(tree, folder.parentId) + 1 > MAX_FOLDER_DEPTH) return null;
  return { ...tree, folders: [...tree.folders, { ...folder, name: folder.name.trim() }] };
}

export function renameFolder(tree: FolderContent, folderId: string, name: string): FolderContent | null {
  const folder = tree.folders.find((item) => item.id === folderId);
  if (!folder || folderNameError(tree, folder.section, folder.parentId, name, folderId)) return null;
  if (folder.name === name.trim()) return null;
  return { ...tree, folders: tree.folders.map((item) => (item.id === folderId ? { ...item, name: name.trim() } : item)) };
}

/** Moves an element into a folder (or to the section itself with `null`). Null if nothing changes. */
export function placeItem(tree: FolderContent, section: FolderSection, itemId: string, folderId: string | null): FolderContent | null {
  const key = placementKey(section, itemId);
  if ((tree.placements[key] ?? null) === folderId) return null;
  if (folderId !== null && !tree.folders.some((folder) => folder.id === folderId && folder.section === section)) return null;
  const placements = { ...tree.placements };
  if (folderId === null) delete placements[key];
  else placements[key] = folderId;
  return { ...tree, placements };
}

/** Moves a folder below another folder of the same section (or to the top with `null`). Null if not possible. */
export function moveFolder(tree: FolderContent, folderId: string, parentId: string | null): FolderContent | null {
  const folder = tree.folders.find((item) => item.id === folderId);
  if (!folder || folder.parentId === parentId) return null;
  if (parentId !== null) {
    const parent = tree.folders.find((item) => item.id === parentId);
    if (!parent || parent.section !== folder.section) return null;
    // Not into itself or one of its own subfolders.
    if (folderWithDescendants(tree, folderId).has(parentId)) return null;
  }
  if (depthOf(tree, parentId) + subtreeHeight(tree, folderId) > MAX_FOLDER_DEPTH) return null;
  if (nameTaken(tree, folder.section, parentId, folder.name, folderId)) return null;
  return { ...tree, folders: tree.folders.map((item) => (item.id === folderId ? { ...item, parentId } : item)) };
}

/**
 * Deletes a folder. Its elements and subfolders move one level up, so nothing disappears from the tree.
 * Subfolders whose name already exists one level up get a suffix.
 */
export function deleteFolder(tree: FolderContent, folderId: string): FolderContent | null {
  const folder = tree.folders.find((item) => item.id === folderId);
  if (!folder) return null;
  let rest = tree.folders.filter((item) => item.id !== folderId);
  for (const child of rest.filter((item) => item.parentId === folderId)) {
    let name = child.name;
    for (let n = 2; nameTaken({ folders: rest, placements: {} }, child.section, folder.parentId, name, child.id); n += 1) name = `${child.name} (${n})`;
    rest = rest.map((item) => (item.id === child.id ? { ...item, parentId: folder.parentId, name } : item));
  }
  const placements: Record<string, string> = {};
  for (const [key, target] of Object.entries(tree.placements)) {
    if (target !== folderId) placements[key] = target;
    else if (folder.parentId) placements[key] = folder.parentId;
  }
  return { folders: rest, placements };
}

/** Free default name for a new folder, e.g. „Neuer Ordner 2“. */
export function newFolderName(tree: FolderContent, section: FolderSection, parentId: string | null): string {
  let name = "Neuer Ordner";
  for (let n = 2; nameTaken(tree, section, parentId, name); n += 1) name = `Neuer Ordner ${n}`;
  return name;
}

/** Path of a folder for messages, e.g. „Geschäftsarchitektur / Vertrieb“. */
export function folderPath(tree: FolderContent, folderId: string | null): string {
  const names: string[] = [];
  let current = folderId;
  while (current) {
    const folder = tree.folders.find((item) => item.id === current);
    if (!folder) break;
    names.unshift(folder.name);
    current = folder.parentId;
  }
  return names.join(" / ");
}
