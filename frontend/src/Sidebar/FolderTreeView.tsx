import { createContext, useContext, useState, type DragEvent, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Folder as FolderIcon, FolderOpen, FolderPlus, Pencil, Trash2 } from "lucide-react";
import {
  addFolder,
  childFolders,
  countItemsIn,
  deleteFolder,
  folderNameError,
  folderPath,
  moveFolder,
  newFolderName,
  placeItem,
  renameFolder,
  type FolderContent
} from "./folderOps";
import type { FolderSection, FolderTree, TreeFolder } from "./sidebarTypes";

/**
 * Eigene Ordner unterhalb eines Bereichs (Komponenten, Diagramme, Kataloge). Elemente und Ordner werden per
 * Drag & Drop verschoben; jede Änderung wird gespeichert und lässt sich mit Strg/⌘+Z rückgängig machen.
 */

const itemMime = (section: FolderSection) => `application/x-eam-tree-item-${section}`;
const folderMime = (section: FolderSection) => `application/x-eam-tree-folder-${section}`;

interface Props {
  section: FolderSection;
  tree: FolderTree;
  /** Alle (sichtbaren) Elemente des Bereichs. */
  itemIds: string[];
  itemLabel: (id: string) => string;
  renderItem: (id: string) => ReactNode;
  /** Elemente ohne Ordner – der Aufrufer zeigt sie wie bisher (z. B. nach Typ gruppiert). */
  renderUnplaced: (ids: string[]) => ReactNode;
  /**
   * Optional: Inhalt eines Ordners ebenso gruppiert zeigen (z. B. Komponenten nach Typ). Elemente müssen dann in
   * `DraggableTreeItem` gehüllt sein. `folderId` trennt den Auf-/Zuklapp-Zustand der Gruppen je Ordner.
   */
  renderGrouped?: (ids: string[], folderId: string) => ReactNode;
  canWrite: boolean;
  /** Speichert die neue Struktur. `label` beschreibt den Schritt für „Rückgängig: …“. */
  onChange: (next: FolderContent, label: string) => Promise<boolean>;
}

type Editing = { mode: "create"; parentId: string | null } | { mode: "rename"; folderId: string };

export default function FolderTreeView({ section, tree, itemIds, itemLabel, renderItem, renderUnplaced, renderGrouped, canWrite, onChange }: Props) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [editing, setEditing] = useState<Editing | null>(null);
  const [draft, setDraft] = useState("");
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const existing = new Set(itemIds);
  const folderIds = new Set(tree.folders.filter((folder) => folder.section === section).map((folder) => folder.id));
  const placedIn = (itemId: string) => {
    const target = tree.placements[`${section}:${itemId}`];
    return target && folderIds.has(target) ? target : null;
  };
  const unplaced = itemIds.filter((id) => placedIn(id) === null);
  const editingParent = editing?.mode === "create" ? editing.parentId
    : editing ? tree.folders.find((folder) => folder.id === editing.folderId)?.parentId ?? null : null;
  const draftError = editing
    ? folderNameError(tree, section, editingParent, draft, editing.mode === "rename" ? editing.folderId : undefined)
    : null;

  const toggle = (id: string) => setOpen((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  function startCreate(parentId: string | null) {
    if (parentId) setOpen((current) => new Set(current).add(parentId));
    setEditing({ mode: "create", parentId });
    setDraft(newFolderName(tree, section, parentId));
  }

  function startRename(folder: TreeFolder) {
    setEditing({ mode: "rename", folderId: folder.id });
    setDraft(folder.name);
  }

  async function commitEditing() {
    if (!editing) return;
    if (draftError) return;
    const current = editing;
    setEditing(null);
    if (current.mode === "create") {
      const folder: TreeFolder = { id: crypto.randomUUID(), section, name: draft.trim(), parentId: current.parentId };
      const next = addFolder(tree, folder);
      if (next) await onChange(next, `Ordner „${folder.name}“ angelegt`);
    } else {
      const before = tree.folders.find((folder) => folder.id === current.folderId);
      const next = renameFolder(tree, current.folderId, draft);
      if (next && before) await onChange(next, `Ordner „${before.name}“ in „${draft.trim()}“ umbenannt`);
    }
  }

  async function removeFolder(folder: TreeFolder) {
    const next = deleteFolder(tree, folder.id);
    if (next) await onChange(next, `Ordner „${folder.name}“ gelöscht (Inhalt liegt jetzt eine Ebene höher)`);
  }

  /* ── Drag & Drop ───────────────────────────────────────────────────── */

  const acceptsDrag = (event: DragEvent) =>
    canWrite && (event.dataTransfer.types.includes(itemMime(section)) || event.dataTransfer.types.includes(folderMime(section)));

  function dragOver(event: DragEvent, targetKey: string) {
    if (!acceptsDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    if (dropTarget !== targetKey) setDropTarget(targetKey);
  }

  async function drop(event: DragEvent, folderId: string | null) {
    if (!acceptsDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    setDropTarget(null);
    setDragging(false);
    const itemId = event.dataTransfer.getData(itemMime(section));
    const movedFolderId = event.dataTransfer.getData(folderMime(section));
    const where = folderId ? `„${folderPath(tree, folderId)}“` : "die oberste Ebene";
    if (itemId) {
      const next = placeItem(tree, section, itemId, folderId);
      if (next) await onChange(next, `„${itemLabel(itemId)}“ nach ${where} verschoben`);
    } else if (movedFolderId) {
      const folder = tree.folders.find((item) => item.id === movedFolderId);
      const next = moveFolder(tree, movedFolderId, folderId);
      if (folder && next) await onChange(next, `Ordner „${folder.name}“ nach ${where} verschoben`);
    }
  }

  const dragProps = (mime: string, id: string) => canWrite ? {
    draggable: true,
    onDragStart: (event: DragEvent) => {
      event.dataTransfer.setData(mime, id);
      event.dataTransfer.effectAllowed = mime === folderMime(section) ? "move" : "copyMove";
      setDragging(true);
    },
    onDragEnd: () => { setDragging(false); setDropTarget(null); }
  } : {};

  /* ── Darstellung ───────────────────────────────────────────────────── */

  const nameInput = (
    <input
        className="sb-tree-folder-input"
        value={draft}
        autoFocus
        aria-label="Ordnername"
        aria-invalid={draftError ? true : undefined}
        onClick={(event) => event.stopPropagation()}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Enter") void commitEditing();
          if (event.key === "Escape") setEditing(null);
        }}
        onBlur={() => (draftError ? setEditing(null) : void commitEditing())}
      />
  );

  const createRow = (parentId: string | null) => editing?.mode === "create" && editing.parentId === parentId && (
    <div>
      <div className="sb-tree-folder-header">
        <span className="sb-chevron" />
        <FolderIcon size={14} className="sb-tree-folder-icon" aria-hidden="true" />
        {nameInput}
      </div>
      {draftError && <span className="sb-tree-folder-error" role="alert">{draftError}</span>}
    </div>
  );

  function renderFolder(folder: TreeFolder): ReactNode {
    const isOpen = open.has(folder.id);
    const isRenaming = editing?.mode === "rename" && editing.folderId === folder.id;
    const items = itemIds.filter((id) => placedIn(id) === folder.id);
    const count = countItemsIn(tree, section, folder.id, existing);
    return (
      <div key={folder.id} className="sb-tree-folder">
        <div
          className={`sb-tree-folder-header${dropTarget === folder.id ? " sb-tree-drop-target" : ""}`}
          role="button"
          tabIndex={0}
          aria-expanded={isOpen}
          title={canWrite ? "Elemente oder Ordner hierher ziehen" : undefined}
          onClick={() => toggle(folder.id)}
          onKeyDown={(event) => {
            if (event.key === "Enter") toggle(folder.id);
            if (event.key === "F2" && canWrite) startRename(folder);
          }}
          onDragOver={(event) => dragOver(event, folder.id)}
          onDragLeave={() => setDropTarget((current) => (current === folder.id ? null : current))}
          onDrop={(event) => void drop(event, folder.id)}
          {...dragProps(folderMime(section), folder.id)}
        >
          <span className="sb-chevron">{isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
          {isOpen ? <FolderOpen size={14} className="sb-tree-folder-icon" aria-hidden="true" /> : <FolderIcon size={14} className="sb-tree-folder-icon" aria-hidden="true" />}
          {isRenaming ? nameInput : <span className="sb-tree-folder-name">{folder.name}</span>}
          {!isRenaming && <span className="sb-tree-folder-count">{count}</span>}
          {canWrite && !isRenaming && (
            <span className="sb-tree-folder-actions">
              <button type="button" title="Unterordner anlegen" aria-label={`Unterordner in „${folder.name}“ anlegen`} onClick={(event) => { event.stopPropagation(); startCreate(folder.id); }}>
                <FolderPlus size={13} />
              </button>
              <button type="button" title="Umbenennen (F2)" aria-label={`Ordner „${folder.name}“ umbenennen`} onClick={(event) => { event.stopPropagation(); startRename(folder); }}>
                <Pencil size={12} />
              </button>
              <button type="button" title="Ordner löschen – der Inhalt bleibt erhalten" aria-label={`Ordner „${folder.name}“ löschen`} onClick={(event) => { event.stopPropagation(); void removeFolder(folder); }}>
                <Trash2 size={12} />
              </button>
            </span>
          )}
        </div>
        {isRenaming && draftError && <span className="sb-tree-folder-error" role="alert">{draftError}</span>}
        {isOpen && (
          <div className="sb-tree-folder-children">
            {createRow(folder.id)}
            {childFolders(tree, section, folder.id).map(renderFolder)}
            {renderGrouped
              ? items.length > 0 && <UnplacedItems ids={items} render={(ids) => renderGrouped(ids, folder.id)} dragProps={(id) => dragProps(itemMime(section), id)} />
              : items.map((id) => <div key={id} {...dragProps(itemMime(section), id)}>{renderItem(id)}</div>)}
            {items.length === 0 && childFolders(tree, section, folder.id).length === 0 && !(editing?.mode === "create" && editing.parentId === folder.id) && (
              <span className="sb-empty-hint muted">Leer – Elemente hierher ziehen.</span>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className="sb-tree-folders"
      onDragOver={(event) => dragOver(event, "root")}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(null);
      }}
      onDrop={(event) => void drop(event, null)}
    >
      {canWrite && (
        <button type="button" className="sb-tree-new-folder-btn" onClick={() => startCreate(null)}>
          <FolderPlus size={13} /> Neuer Ordner
        </button>
      )}
      {createRow(null)}
      {childFolders(tree, section, null).map(renderFolder)}
      <div>
        {unplaced.length > 0 && <UnplacedItems ids={unplaced} render={renderUnplaced} dragProps={(id) => dragProps(itemMime(section), id)} />}
      </div>
      {dragging && (
        <div className={`sb-tree-root-drop${dropTarget === "root" ? " sb-tree-drop-target" : ""}`}>
          Hier ablegen: ohne Ordner
        </div>
      )}
    </div>
  );
}

const DraggableUnplacedContext = createContext<((id: string) => object) | null>(null);

/**
 * Elemente ohne Ordner: der Aufrufer bestimmt die Darstellung (z. B. nach Typ gruppiert) und hüllt jedes
 * Element in `DraggableTreeItem` – so bleibt es in einen Ordner ziehbar.
 */
function UnplacedItems({ ids, render, dragProps }: {
  ids: string[];
  render: (ids: string[]) => ReactNode;
  dragProps: (id: string) => object;
}) {
  return <DraggableUnplacedContext.Provider value={dragProps}>{render(ids)}</DraggableUnplacedContext.Provider>;
}

/** Hülle für ein Element ohne Ordner, damit es in einen Ordner gezogen werden kann. */
export function DraggableTreeItem({ id, children }: { id: string; children: ReactNode }) {
  const dragProps = useContext(DraggableUnplacedContext);
  return <div {...(dragProps ? dragProps(id) : {})}>{children}</div>;
}
