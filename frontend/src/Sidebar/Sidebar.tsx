import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  ExternalLink,
  GitBranch,
  Layers,
  LayoutDashboard,
  Pencil,
  Plus,
  Search,
  Server,
  Settings2,
  Table2,
  Trash2,
  X
} from "lucide-react";
import { sidebarApi } from "./sidebarApi";
import { runOptimisticMutation } from "../optimisticConflict";
import { fitMenuInViewport } from "../contextMenuPosition";
import { announceInSidebar, feedbackTarget, useSidebarFeedback } from "../savedFeedback";
import { COMPONENT_DRAG_MIME, COMPONENT_TYPE_DRAG_MIME, DEFAULT_TYPE_CATEGORY } from "./sidebarTypes";
import type { ComponentType, SidebarState } from "./sidebarTypes";
import { useAccess } from "../access";
import ComponentTypeIcon from "../componentIcons";
import { useConfirm } from "../ConfirmDialog";
import {
  findDuplicateComponents,
  findDuplicatesByName,
  findSameNameInOtherTypes,
  deleteComponentConfirmation,
  deleteConnectionConfirmation,
  removeComponentFromState,
  simpleDeleteConfirmation,
  deleteTypeConfirmation,
  removeConnectionFromState,
  uniqueName
} from "./repositoryReferences";
import CreateElementDialog, { type CreateConfirmations } from "./CreateElementDialog";
import { elementNameError, placeholderQuestion, placeholderWarning } from "./nameRules";
import { useSecondConfirmation } from "./useSecondConfirmation";
import { folderUndoEntry, modelUndo } from "../modelUndo";
import { isOwnedByMe } from "../ownership";
import { UNDO_SHORTCUT } from "../undoStack";
import FolderTreeView, { DraggableTreeItem } from "./FolderTreeView";
import { EMPTY_FOLDER_TREE, type FolderContent } from "./folderOps";

/** Only the flags that are set, so ordinary requests stay unchanged. */
function confirmationFlags({ acknowledgeDuplicate, acknowledgePlaceholder }: CreateConfirmations) {
  return {
    ...(acknowledgeDuplicate ? { acknowledgeDuplicate: true } : {}),
    ...(acknowledgePlaceholder ? { acknowledgePlaceholder: true } : {})
  };
}

export type SidebarSelection =
  | { kind: "componentTypes" }
  | { kind: "componentType"; id: string }
  | { kind: "connectionTypes" }
  | { kind: "connectionType"; id: string }
  | { kind: "connectionRules" }
  | { kind: "connectionRule"; id: string }
  | { kind: "viewpoints" }
  | { kind: "viewpoint"; id: string }
  | { kind: "components" }
  | { kind: "component"; id: string }
  | { kind: "connections" }
  | { kind: "connection"; id: string }
  | { kind: "diagrams" }
  | { kind: "diagram"; id: string }
  | { kind: "catalogs" }
  | { kind: "catalog"; id: string };

type ItemKind = "componentType" | "connectionType" | "connectionRule" | "viewpoint" | "component" | "connection" | "diagram" | "catalog";

interface Props {
  onSelect: (sel: SidebarSelection) => void;
  selection: SidebarSelection | null;
  sidebarState: SidebarState;
  onStateChange: (next: SidebarState) => void;
  onOpenDiagram: (id: string) => void;
  activeDiagramId: string | null;
  onOpenCatalog?: (id: string) => void;
  activeCatalogId?: string | null;
  /** All folders start collapsed; tests and callers can opt into expanded folders. */
  defaultOpen?: boolean;
}

interface TreeContextMenu {
  x: number;
  y: number;
  kind: ItemKind;
  id: string;
  label: string;
}

interface ConnectionDraft {
  sourceComponentId: string;
  connectionTypeId: string;
  targetComponentId: string;
}

interface FolderProps {
  label: string;
  icon: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  onAdd?: () => void;
  addTitle?: string;
  active?: boolean;
  count?: number;
  children?: React.ReactNode;
}

function Folder({ label, icon, open, onToggle, onAdd, addTitle, active, count, children }: FolderProps) {
  return (
    <div className="sb-folder">
      <div
        className={`sb-folder-header${active ? " sb-active" : ""}`}
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => e.key === "Enter" && onToggle()}
      >
        <span className="sb-chevron">{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</span>
        <span className="sb-folder-icon">{icon}</span>
        <span className="sb-folder-label">{label}</span>
        {typeof count === "number" && count > 0 && <span className="sb-folder-count">{count}</span>}
        {onAdd && (
          <button
            className="sb-add-btn"
            title={addTitle ?? "Hinzufügen"}
            onClick={(e) => { e.stopPropagation(); onAdd(); }}
          >
            <Plus size={13} />
          </button>
        )}
      </div>
      {open && <div className="sb-folder-children">{children}</div>}
    </div>
  );
}

function duplicateHint(duplicates: Array<{ name: string }>): string | null {
  return duplicates.length > 0 ? `Mögliches Duplikat: „${duplicates[0].name}“ gibt es bereits.` : null;
}

interface RowProps {
  structural?: boolean;
  label: string;
  icon?: React.ReactNode;
  color?: string;
  active: boolean;
  onClick: () => void;
  onDoubleClick?: () => void;
  onDelete?: () => void;
  deleteTitle?: string;
  onOpen?: () => void;
  openTitle?: string;
  onContextMenu?: (e: React.MouseEvent) => void;
  draggable?: boolean;
  onDragStart?: (e: React.DragEvent) => void;
  dragHint?: string;
  renaming?: boolean;
  /** #117: just created or renamed here; briefly highlighted and scrolled into view. */
  saved?: boolean;
  /** REQ-02: returns a warning for the typed name, e.g. a possible duplicate. */
  renameWarning?: (name: string) => string | null;
  /** #108: blocks the rename, e.g. an empty name. */
  renameError?: (name: string) => string | null;
  /** #113: allowed, but only after a warning and a second Enter (placeholder names). */
  renamePlaceholder?: (name: string) => string | null;
  onRenameSubmit?: (name: string, acknowledgePlaceholder?: boolean) => void;
  onRenameCancel?: () => void;
  /** #152: feine Rechte an genau diesem Element (z. B. je Komponententyp). */
  rights?: ItemRights;
}

interface ItemRights {
  update: boolean;
  delete: boolean;
}

function Row({
  structural,
  label, icon, color, active, onClick, onDoubleClick, onDelete, deleteTitle, onOpen, openTitle,
  onContextMenu, draggable, onDragStart, dragHint, renaming, saved, renameWarning, renameError, renamePlaceholder, onRenameSubmit, onRenameCancel,
  rights
}: RowProps) {
  const { canWrite, canManageMetamodel } = useAccess();
  const fallback = structural ? canManageMetamodel : canWrite;
  const canUpdate = rights?.update ?? fallback;
  const canDelete = rights?.delete ?? fallback;
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (saved) rowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [saved]);
  if (renaming) {
    return <RenameRow label={label} icon={icon} color={color} active={active} warning={renameWarning} error={renameError} placeholder={renamePlaceholder} onSubmit={onRenameSubmit} onCancel={onRenameCancel} />;
  }

  return (
    <div
      ref={rowRef}
      className={`sb-row${active ? " sb-active" : ""}${draggable ? " sb-row--draggable" : ""}${saved ? " sb-row--saved" : ""}`}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onContextMenu={canUpdate || canDelete ? onContextMenu : undefined}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => e.key === "Enter" && onClick()}
      draggable={canWrite && draggable}
      onDragStart={canWrite ? onDragStart : undefined}
      title={dragHint}
    >
      {icon && color ? <span className="sb-row-icon" style={{ color }}>{icon}</span> : color && <span className="sb-color-dot" style={{ background: color }} />}
      {!color && icon && <span className="sb-row-icon">{icon}</span>}
      <span className="sb-row-label">{label}</span>
      {saved && <Check size={13} className="sb-row-saved-mark" aria-hidden="true" />}
      {onOpen && (
        <button
          className="sb-open-icon-btn"
          title={openTitle ?? "Öffnen"}
          onClick={(e) => { e.stopPropagation(); onOpen(); }}
        >
          <ExternalLink size={12} />
        </button>
      )}
      {canDelete && onDelete && (
        <button
          className="sb-delete-btn"
          title={deleteTitle ?? "Löschen"}
          onClick={(e) => { e.stopPropagation(); onDelete(); }}
        >
          <Trash2 size={12} />
        </button>
      )}
    </div>
  );
}

function RenameRow({
  label, icon, color, active, warning, error, placeholder, onSubmit, onCancel
}: {
  label: string;
  icon?: React.ReactNode;
  color?: string;
  active: boolean;
  warning?: (name: string) => string | null;
  error?: (name: string) => string | null;
  placeholder?: (name: string) => string | null;
  onSubmit?: (name: string, acknowledgePlaceholder?: boolean) => void;
  onCancel?: () => void;
}) {
  const [value, setValue] = useState(label);
  const errorMessage = error?.(value) ?? null;
  const placeholderMessage = errorMessage ? null : placeholder?.(value) ?? null;
  const placeholderStep = useSecondConfirmation(placeholderMessage, value);
  const message = errorMessage
    ?? (placeholderStep.awaiting ? `${placeholderQuestion(value)} Zum Bestätigen noch einmal Enter drücken.` : placeholderMessage)
    ?? warning?.(value)
    ?? null;
  return (
    <div className={`sb-row sb-row--renaming${active ? " sb-active" : ""}`}>
      {icon && color ? <span className="sb-row-icon" style={{ color }}>{icon}</span> : color && <span className="sb-color-dot" style={{ background: color }} />}
      {!color && icon && <span className="sb-row-icon">{icon}</span>}
      <div className="sb-rename-field">
        <input
          className={`sb-rename-input${errorMessage ? " sb-rename-input--error" : message ? " sb-rename-input--warning" : ""}`}
          autoFocus
          value={value}
          maxLength={200}
          aria-invalid={message ? true : undefined}
          onChange={(e) => setValue(e.target.value)}
          onFocus={(e) => e.target.select()}
          onKeyDown={(e) => {
            // An invalid name keeps the field open; a placeholder needs a second Enter.
            if (e.key === "Enter" && !errorMessage && placeholderStep.confirm()) onSubmit?.(value, placeholderMessage !== null);
            if (e.key === "Escape") onCancel?.();
          }}
          // Leaving the field without a valid, confirmed name restores the stored name.
          onBlur={() => (errorMessage || placeholderMessage ? onCancel?.() : onSubmit?.(value))}
        />
        {message && <span className={errorMessage ? "sb-rename-error" : "sb-rename-warning"} role={errorMessage ? "alert" : "status"}>{message}</span>}
      </div>
    </div>
  );
}

function EmptyHint({ text, actionLabel, onAction }: { text: string; actionLabel?: string; onAction?: () => void }) {
  return (
    <div className="sb-empty">
      <span>{text}</span>
      {onAction && (
        <button className="sb-empty-action" onClick={onAction}>
          <Plus size={11} /> {actionLabel ?? "Anlegen"}
        </button>
      )}
    </div>
  );
}

export default function Sidebar({ onSelect, selection, sidebarState, onStateChange, onOpenDiagram, activeDiagramId, onOpenCatalog, activeCatalogId, defaultOpen = false }: Props) {
  const access = useAccess();
  /** #152: Rechte an einem Element des Baums – Komponenten und Verbindungen je Typ. */
  const itemRights = (kind: ItemKind, id: string): ItemRights => {
    // Löschen: „Löschen“ – oder „Eigene löschen“ für Elemente, die die Person selbst angelegt hat.
    const mine = isOwnedByMe(id, sidebarState.ownedIds);
    if (kind === "component") {
      const typeId = sidebarState.components.find((item) => item.id === id)?.componentTypeId;
      return { update: access.can("component", "update", typeId), delete: access.canRemove("component", typeId, mine) };
    }
    if (kind === "connection") {
      const typeId = sidebarState.connections.find((item) => item.id === id)?.connectionTypeId;
      return { update: access.can("connection", "update", typeId), delete: access.canRemove("connection", typeId, mine) };
    }
    if (kind === "diagram" || kind === "catalog") return { update: access.can(kind, "update"), delete: access.canRemove(kind, undefined, mine) };
    return { update: access.can(kind, "update"), delete: access.can(kind, "delete") };
  };
  const { componentTypes, connectionTypes, connectionRules, viewpoints, components, connections, diagrams, catalogs } = sidebarState;
  const confirm = useConfirm();

  const [open, setOpen] = useState({
    rules: defaultOpen,
    componentTypes: defaultOpen,
    connectionTypes: defaultOpen,
    connectionRules: defaultOpen,
    viewpoints: defaultOpen,
    mgmt: defaultOpen,
    components: defaultOpen,
    connections: defaultOpen,
    diagrams: defaultOpen,
    catalogs: defaultOpen
  });

  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const searching = q.length > 0;

  const [contextMenu, setContextMenu] = useState<TreeContextMenu | null>(null);
  // #117: creating and renaming here is confirmed here, not in the detail panel.
  const sidebarFeedback = useSidebarFeedback();
  const [renaming, setRenaming] = useState<{ kind: ItemKind; id: string } | null>(null);
  const [creating, setCreating] = useState<"component" | "diagram" | null>(null);
  const [connectionDraft, setConnectionDraft] = useState<ConnectionDraft | null>(null);
  const [connectionCreateError, setConnectionCreateError] = useState("");
  const [connectionCreating, setConnectionCreating] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const activeDiagram = activeDiagramId ? diagrams.find((diagram) => diagram.id === activeDiagramId) : undefined;
  const connectionComponents = activeDiagram
    ? components.filter((component) => activeDiagram.componentIds.includes(component.id))
    : components;

  // Kontextmenü bei Klick außerhalb schließen
  useEffect(() => {
    if (!contextMenu) return;
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as globalThis.Node)) {
        setContextMenu(null);
      }
    };
    window.addEventListener("pointerdown", handler);
    return () => window.removeEventListener("pointerdown", handler);
  }, [contextMenu]);

  useLayoutEffect(() => {
    if (!contextMenu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const { x, y } = fitMenuInViewport(contextMenu, rect, { width: window.innerWidth, height: window.innerHeight });
    if (x !== contextMenu.x || y !== contextMenu.y) {
      setContextMenu((current) => current ? { ...current, x, y } : null);
    }
  }, [contextMenu]);

  const [openTypeGroups, setOpenTypeGroups] = useState<Record<string, boolean>>({});
  const isTypeGroupOpen = (typeId: string) => openTypeGroups[typeId] ?? defaultOpen;
  function toggleTypeGroup(typeId: string) {
    setOpenTypeGroups((p) => ({ ...p, [typeId]: !isTypeGroupOpen(typeId) }));
  }

  const [openTypeCategories, setOpenTypeCategories] = useState<Record<string, boolean>>({});
  const isTypeCategoryOpen = (cat: string) => openTypeCategories[cat] ?? defaultOpen;
  function toggleTypeCategory(cat: string) {
    setOpenTypeCategories((p) => ({ ...p, [cat]: !isTypeCategoryOpen(cat) }));
  }

  const typeCategory = (ct: { category?: string }) => ct.category?.trim() || DEFAULT_TYPE_CATEGORY;

  const toggle = useCallback((key: keyof typeof open) => {
    setOpen((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const isActive = useCallback(
    (sel: SidebarSelection) => JSON.stringify(selection) === JSON.stringify(sel),
    [selection]
  );

  // Bei aktiver Suche alle Ordner aufklappen, damit Treffer sichtbar sind
  const isOpen = (key: keyof typeof open) => open[key] || searching;

  const matches = (name: string) => !searching || name.toLowerCase().includes(q);

  const connectionLabel = (connId: string) => {
    const conn = connections.find((c) => c.id === connId);
    if (!conn) return "?";
    const src = components.find((c) => c.id === conn.sourceComponentId);
    const tgt = components.find((c) => c.id === conn.targetComponentId);
    return conn.name || `${src?.name ?? "?"} → ${tgt?.name ?? "?"}`;
  };

  const visibleComponentTypes = componentTypes.filter((ct) => matches(ct.name));
  const visibleConnectionTypes = connectionTypes.filter((ct) => matches(ct.name));
  const visibleConnectionRules = connectionRules.filter((rule) => {
    const source = componentTypes.find((type) => type.id === rule.sourceComponentTypeId)?.name ?? rule.sourceComponentTypeId;
    const connection = connectionTypes.find((type) => type.id === rule.connectionTypeId)?.name ?? rule.connectionTypeId;
    const target = componentTypes.find((type) => type.id === rule.targetComponentTypeId)?.name ?? rule.targetComponentTypeId;
    return matches(`${source} ${connection} ${target}`);
  });
  const visibleViewpoints = viewpoints.filter((vp) => matches(vp.name));
  const visibleComponents = components.filter((c) => matches(c.name));
  const visibleConnections = connections.filter((c) => matches(connectionLabel(c.id)));
  const visibleDiagrams = diagrams.filter((d) => matches(d.name));
  const visibleCatalogs = catalogs.filter((c) => matches(c.name));

  // ── Quick-add helpers ─────────────────────────────────────────────────────

  async function addComponentType() {
    const ct = await sidebarApi.createComponentType({
      name: uniqueName(componentTypes, "Neuer Typ"),
      color: "#475569",
      icon: "box",
      description: "",
      customPropertyKeys: []
    });
    onStateChange({ ...sidebarState, componentTypes: [...componentTypes, ct] });
    onSelect({ kind: "componentType", id: ct.id });
    announceInSidebar(feedbackTarget("componentType", ct.id), `Komponenten-Typ „${ct.name}“ angelegt und gespeichert.`);
    setRenaming({ kind: "componentType", id: ct.id });
  }

  async function addConnectionType() {
    const ct = await sidebarApi.createConnectionType({
      name: uniqueName(connectionTypes, "Neuer Verbindungstyp"),
      color: "#475569",
      lineStyle: "solid",
      allowedSourceTypeIds: [],
      allowedTargetTypeIds: [],
      description: ""
    });
    onStateChange({ ...sidebarState, connectionTypes: [...connectionTypes, ct] });
    onSelect({ kind: "connectionType", id: ct.id });
    announceInSidebar(feedbackTarget("connectionType", ct.id), `Verbindungstyp „${ct.name}“ angelegt und gespeichert.`);
    setRenaming({ kind: "connectionType", id: ct.id });
  }

  async function addConnectionRule() {
    if (componentTypes.length < 2 || connectionTypes.length === 0) return;
    const rule = await sidebarApi.createConnectionRule({
      sourceComponentTypeId: componentTypes[0].id,
      connectionTypeId: connectionTypes[0].id,
      targetComponentTypeId: componentTypes[1]?.id ?? componentTypes[0].id,
      allowed: true,
      required: false,
      severity: "error",
      description: "",
      rationale: "",
      viewpointIds: []
    });
    onStateChange({ ...sidebarState, connectionRules: [...connectionRules, rule] });
    onSelect({ kind: "connectionRule", id: rule.id });
    announceInSidebar(feedbackTarget("connectionRule", rule.id), "Connection Rule angelegt und gespeichert.");
  }

  async function addViewpoint() {
    const vp = await sidebarApi.createViewpoint({
      name: "Neuer Viewpoint",
      description: "",
      stakeholderRole: "",
      purpose: "",
      allowedComponentTypeIds: componentTypes.map((type) => type.id),
      allowedConnectionTypeIds: connectionTypes.map((type) => type.id),
      requiredComponentTypeIds: [],
      requiredConnectionTypeIds: []
    });
    onStateChange({ ...sidebarState, viewpoints: [...viewpoints, vp] });
    onSelect({ kind: "viewpoint", id: vp.id });
    announceInSidebar(feedbackTarget("viewpoint", vp.id), `Viewpoint „${vp.name}“ angelegt und gespeichert.`);
    setRenaming({ kind: "viewpoint", id: vp.id });
  }

  // #113: ask for the name first instead of storing a placeholder and renaming it afterwards.
  function addComponent() {
    if (componentTypes.length === 0) return;
    setCreating("component");
  }

  async function createComponent(name: string, componentTypeId: string, confirmations: CreateConfirmations) {
    const comp = await sidebarApi.createComponent(
      { name, componentTypeId, properties: {}, description: "" },
      confirmationFlags(confirmations)
    );
    setCreating(null);
    onStateChange({ ...sidebarState, components: [...components, comp] });
    onSelect({ kind: "component", id: comp.id });
    announceInSidebar(feedbackTarget("component", comp.id), `Komponente „${comp.name}“ angelegt und gespeichert.`);
  }

  function allowedConnectionTypesFor(sourceComponentId: string, targetComponentId: string) {
    const source = connectionComponents.find((component) => component.id === sourceComponentId);
    const target = connectionComponents.find((component) => component.id === targetComponentId);
    if (!source || !target || source.id === target.id) return [];
    const allowedTypeIds = new Set(connectionRules
      .filter((rule) => rule.allowed && rule.sourceComponentTypeId === source.componentTypeId && rule.targetComponentTypeId === target.componentTypeId)
      .map((rule) => rule.connectionTypeId));
    // #152: nur Verbindungstypen, die die Rolle anlegen darf.
    return connectionTypes.filter((type) => allowedTypeIds.has(type.id) && access.can("connection", "create", type.id));
  }

  function updateConnectionDraft(patch: Partial<ConnectionDraft>) {
    setConnectionDraft((current) => {
      if (!current) return current;
      const next = { ...current, ...patch };
      const allowed = allowedConnectionTypesFor(next.sourceComponentId, next.targetComponentId);
      if (!allowed.some((type) => type.id === next.connectionTypeId)) {
        next.connectionTypeId = allowed[0]?.id ?? "";
      }
      return next;
    });
    setConnectionCreateError("");
  }

  function addConnection() {
    if (connectionComponents.length < 2 || connectionTypes.length === 0) return;
    let draft: ConnectionDraft | null = null;
    for (const source of connectionComponents) {
      for (const target of connectionComponents) {
        const allowed = allowedConnectionTypesFor(source.id, target.id);
        if (allowed.length > 0) {
          draft = { sourceComponentId: source.id, connectionTypeId: allowed[0].id, targetComponentId: target.id };
          break;
        }
      }
      if (draft) break;
    }
    setConnectionDraft(draft ?? {
      sourceComponentId: connectionComponents[0].id,
      connectionTypeId: "",
      targetComponentId: connectionComponents[1].id
    });
    setConnectionCreateError(draft ? "" : "Für die vorhandenen Komponenten ist keine erlaubte ConnectionRule definiert.");
  }

  async function submitConnection() {
    if (!connectionDraft || connectionCreating) return;
    const allowed = allowedConnectionTypesFor(connectionDraft.sourceComponentId, connectionDraft.targetComponentId);
    if (!allowed.some((type) => type.id === connectionDraft.connectionTypeId)) {
      setConnectionCreateError("Für diese Kombination erlaubt keine ConnectionRule eine Verbindung.");
      return;
    }
    setConnectionCreating(true);
    setConnectionCreateError("");
    try {
      const input = {
        name: "",
        ...connectionDraft,
        description: ""
      };
      if (activeDiagram) {
        const result = await sidebarApi.createDiagramConnection(activeDiagram.id, input);
        onStateChange({
          ...sidebarState,
          connections: result.created ? [...connections, result.connection] : connections,
          diagrams: diagrams.map((diagram) => diagram.id === result.diagram.id ? result.diagram : diagram)
        });
        onSelect({ kind: "connection", id: result.connection.id });
        announceInSidebar(
          feedbackTarget("connection", result.connection.id),
          result.created ? "Verbindung angelegt und gespeichert." : "Diese Verbindung gab es schon; sie ist jetzt im Diagramm."
        );
        setConnectionDraft(null);
        return;
      }
      const conn = await sidebarApi.createConnection(input);
      onStateChange({ ...sidebarState, connections: [...connections, conn] });
      onSelect({ kind: "connection", id: conn.id });
      announceInSidebar(feedbackTarget("connection", conn.id), "Verbindung angelegt und gespeichert.");
      setConnectionDraft(null);
    } catch (error) {
      setConnectionCreateError(error instanceof Error ? error.message : "Verbindung konnte nicht erstellt werden.");
    } finally {
      setConnectionCreating(false);
    }
  }

  function addDiagram() {
    setCreating("diagram");
  }

  async function createDiagram(name: string, confirmations: CreateConfirmations) {
    const d = await sidebarApi.createDiagram({ name, description: "" }, confirmations.acknowledgePlaceholder ? { acknowledgePlaceholder: true } : {});
    setCreating(null);
    onStateChange({ ...sidebarState, diagrams: [...diagrams, d] });
    onSelect({ kind: "diagram", id: d.id });
    announceInSidebar(feedbackTarget("diagram", d.id), `Diagramm „${d.name}“ angelegt und gespeichert.`);
  }

  async function addCatalog() {
    const created = await sidebarApi.createCatalog({ name: "Neuer Katalog", kind: "elements", columns: ["type", "description"] });
    onStateChange({ ...sidebarState, catalogs: [...catalogs, created] });
    onSelect({ kind: "catalog", id: created.id });
    announceInSidebar(feedbackTarget("catalog", created.id), `Katalog „${created.name}“ angelegt und gespeichert.`);
    setRenaming({ kind: "catalog", id: created.id });
  }

  // ── Delete helpers (mit Bestätigung – Fehlervermeidung) ──────────────────

  // LG-01: benutzte Typen lassen sich nicht löschen; sonst nennt der Dialog die Folgen. Der Server prüft zusätzlich CMDB-Zuordnungen.
  async function deleteType(kind: "component" | "connection", id: string) {
    const target = kind === "component" ? "componentType" : "connectionType";
    const name = (kind === "component" ? componentTypes : connectionTypes).find((c) => c.id === id)?.name ?? "Typ";
    if (!await confirm(deleteTypeConfirmation(kind, id, name, sidebarState))) return;
    try {
      if (kind === "component") await sidebarApi.deleteComponentType(id);
      else await sidebarApi.deleteConnectionType(id);
    } catch (error) {
      await confirm({
        title: `${kind === "component" ? "Komponenten" : "Verbindungs"}-Typ nicht gelöscht`,
        message: error instanceof Error ? error.message : "Der Typ konnte nicht gelöscht werden.",
        blocked: true,
        tone: "default"
      });
      return;
    }
    // Regeln und Viewpoints hat der Server mitgeändert – frisch laden statt nachbauen.
    onStateChange(await sidebarApi.getAll());
    announceInSidebar(feedbackTarget(target, id), `${kind === "component" ? "Komponenten" : "Verbindungs"}-Typ „${name}“ endgültig gelöscht.`, "danger");
  }

  const deleteComponentType = (id: string) => deleteType("component", id);
  const deleteConnectionType = (id: string) => deleteType("connection", id);

  async function deleteViewpoint(id: string) {
    const name = viewpoints.find((v) => v.id === id)?.name ?? "Viewpoint";
    if (!await confirm(simpleDeleteConfirmation("Viewpoint", name, "Diagramme mit diesem Viewpoint behalten ihren Inhalt, verlieren aber die Viewpoint-Zuordnung."))) return;
    await sidebarApi.deleteViewpoint(id);
    onStateChange({
      ...sidebarState,
      viewpoints: viewpoints.filter((v) => v.id !== id),
      diagrams: diagrams.map((d) => (d.viewpointId === id ? { ...d, viewpointId: undefined } : d))
    });
    announceInSidebar(feedbackTarget("viewpoint", id), `Viewpoint „${name}“ endgültig gelöscht.`, "danger");
  }

  async function deleteConnectionRule(id: string) {
    const rule = connectionRules.find((item) => item.id === id);
    const name = rule ? connectionTypes.find((type) => type.id === rule.connectionTypeId)?.name ?? "Connection Rule" : "Connection Rule";
    if (!await confirm(simpleDeleteConfirmation("Connection Rule", name))) return;
    await sidebarApi.deleteConnectionRule(id);
    onStateChange({ ...sidebarState, connectionRules: connectionRules.filter((ruleItem) => ruleItem.id !== id) });
    announceInSidebar(feedbackTarget("connectionRule", id), `Connection Rule „${name}“ endgültig gelöscht.`, "danger");
  }

  /* ── Eigene Ordner (Komponenten, Diagramme, Kataloge) ─────────────────── */
  const folderTree = sidebarState.folderTree ?? EMPTY_FOLDER_TREE;
  async function changeFolders(next: FolderContent, label: string): Promise<boolean> {
    if (!access.can("folder", "update")) return false;
    const before = folderTree;
    try {
      const result = await runOptimisticMutation(
        before.version,
        (version) => sidebarApi.updateFolderTree(next, version),
        async () => onStateChange(await sidebarApi.getAll())
      );
      if (!result.applied) return false;
      onStateChange({ ...sidebarState, folderTree: result.value });
      modelUndo.push(folderUndoEntry(label, before, result.value));
      announceInSidebar("folders", `${label}. ${UNDO_SHORTCUT} macht es rückgängig.`);
      return true;
    } catch (error) {
      announceInSidebar("folders", error instanceof Error ? error.message : "Ordner konnten nicht gespeichert werden.", "danger");
      return false;
    }
  }

  async function deleteComponent(id: string) {
    const component = components.find((c) => c.id === id);
    if (!component) return;
    if (!await confirm(deleteComponentConfirmation(component, diagrams, connections))) return;
    const result = await runOptimisticMutation(
      component.version ?? 1,
      (version) => sidebarApi.deleteComponent(id, version),
      async () => onStateChange(await sidebarApi.getAll())
    );
    if (!result.applied) return;
    // #116: endgültiges Löschen ist nicht umkehrbar – ältere Rückgängig-Schritte nicht mehr anbieten.
    modelUndo.clear();
    onStateChange(removeComponentFromState(sidebarState, id));
    announceInSidebar(feedbackTarget("component", id), `Komponente „${component.name}“ endgültig aus dem Repository gelöscht.`, "danger");
  }

  async function deleteConnection(id: string) {
    const connection = connections.find((item) => item.id === id);
    if (!connection) return;
    const label = connectionLabel(id);
    if (!await confirm(deleteConnectionConfirmation(label, id, diagrams))) return;
    const result = await runOptimisticMutation(
      connection.version ?? 1,
      (version) => sidebarApi.deleteConnection(id, version),
      async () => onStateChange(await sidebarApi.getAll())
    );
    if (!result.applied) return;
    // #116: endgültiges Löschen ist nicht umkehrbar – ältere Rückgängig-Schritte nicht mehr anbieten.
    modelUndo.clear();
    onStateChange(removeConnectionFromState(sidebarState, id));
    announceInSidebar(feedbackTarget("connection", id), `Verbindung „${label}“ endgültig aus dem Repository gelöscht.`, "danger");
  }

  async function deleteDiagram(id: string) {
    const diagram = diagrams.find((d) => d.id === id);
    if (!diagram) return;
    if (!await confirm(simpleDeleteConfirmation("Diagramm", diagram.name, "Nur die Ansicht wird gelöscht. Die enthaltenen Komponenten und Verbindungen bleiben im Repository und in anderen Diagrammen erhalten."))) return;
    const result = await runOptimisticMutation(
      diagram.version ?? 1,
      (version) => sidebarApi.deleteDiagram(id, version),
      async () => onStateChange(await sidebarApi.getAll())
    );
    if (!result.applied) return;
    // #116: endgültiges Löschen ist nicht umkehrbar – ältere Rückgängig-Schritte nicht mehr anbieten.
    modelUndo.clear();
    onStateChange({ ...sidebarState, diagrams: diagrams.filter((d) => d.id !== id) });
    announceInSidebar(feedbackTarget("diagram", id), `Diagramm „${diagram.name}“ endgültig gelöscht. Seine Elemente bleiben im Repository.`, "danger");
  }

  async function deleteCatalog(id: string) {
    const name = catalogs.find((c) => c.id === id)?.name ?? "Katalog";
    if (!await confirm(simpleDeleteConfirmation("Katalog", name))) return;
    await sidebarApi.deleteCatalog(id);
    onStateChange({ ...sidebarState, catalogs: catalogs.filter((c) => c.id !== id) });
    announceInSidebar(feedbackTarget("catalog", id), `Katalog „${name}“ endgültig gelöscht.`, "danger");
  }

  // ── Rename (inline) ───────────────────────────────────────────────────────

  async function renameItem(kind: ItemKind, id: string, rawName: string, acknowledgePlaceholder = false) {
    const placeholderFlag = acknowledgePlaceholder ? { acknowledgePlaceholder: true } : undefined;
    setRenaming(null);
    const name = rawName.trim();
    if (!name) return;
    if (kind === "componentType") {
      const u = await sidebarApi.updateComponentType(id, { name });
      onStateChange({ ...sidebarState, componentTypes: componentTypes.map((c) => (c.id === id ? u : c)) });
    } else if (kind === "connectionType") {
      const u = await sidebarApi.updateConnectionType(id, { name });
      onStateChange({ ...sidebarState, connectionTypes: connectionTypes.map((c) => (c.id === id ? u : c)) });
    } else if (kind === "connectionRule") {
      const u = await sidebarApi.updateConnectionRule(id, { description: name });
      onStateChange({ ...sidebarState, connectionRules: connectionRules.map((rule) => (rule.id === id ? u : rule)) });
    } else if (kind === "viewpoint") {
      const u = await sidebarApi.updateViewpoint(id, { name });
      onStateChange({ ...sidebarState, viewpoints: viewpoints.map((v) => (v.id === id ? u : v)) });
    } else if (kind === "component") {
      const item = components.find((c) => c.id === id);
      if (!item) return;
      const result = await runOptimisticMutation(item.version ?? 1, (version) => placeholderFlag
        ? sidebarApi.updateComponent(id, { name }, version, placeholderFlag)
        : sidebarApi.updateComponent(id, { name }, version), async () => onStateChange(await sidebarApi.getAll()));
      if (!result.applied) return;
      onStateChange({ ...sidebarState, components: components.map((c) => (c.id === id ? result.value : c)) });
    } else if (kind === "connection") {
      const item = connections.find((c) => c.id === id);
      if (!item) return;
      const result = await runOptimisticMutation(item.version ?? 1, (version) => sidebarApi.updateConnection(id, { name }, version), async () => onStateChange(await sidebarApi.getAll()));
      if (!result.applied) return;
      onStateChange({ ...sidebarState, connections: connections.map((c) => (c.id === id ? result.value : c)) });
    } else if (kind === "catalog") {
      const u = await sidebarApi.updateCatalog(id, { name });
      onStateChange({ ...sidebarState, catalogs: catalogs.map((c) => (c.id === id ? u : c)) });
    } else {
      const item = diagrams.find((d) => d.id === id);
      if (!item) return;
      const result = await runOptimisticMutation(item.version ?? 1, (version) => placeholderFlag
        ? sidebarApi.updateDiagram(id, { name }, version, placeholderFlag)
        : sidebarApi.updateDiagram(id, { name }, version), async () => onStateChange(await sidebarApi.getAll()));
      if (!result.applied) return;
      onStateChange({ ...sidebarState, diagrams: diagrams.map((d) => (d.id === id ? result.value : d)) });
    }
    announceInSidebar(feedbackTarget(kind, id), `„${name}“ gespeichert.`);
  }

  const isRenaming = (kind: ItemKind, id: string) => renaming?.kind === kind && renaming?.id === id;
  const isSaved = (kind: ItemKind, id: string) => sidebarFeedback?.target === feedbackTarget(kind, id);

  function openContextMenu(e: React.MouseEvent, kind: ItemKind, id: string, label: string) {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY, kind, id, label });
  }

  function contextDelete(menu: TreeContextMenu) {
    setContextMenu(null);
    if (menu.kind === "componentType") deleteComponentType(menu.id);
    else if (menu.kind === "connectionType") deleteConnectionType(menu.id);
    else if (menu.kind === "connectionRule") deleteConnectionRule(menu.id);
    else if (menu.kind === "viewpoint") deleteViewpoint(menu.id);
    else if (menu.kind === "component") deleteComponent(menu.id);
    else if (menu.kind === "connection") deleteConnection(menu.id);
    else if (menu.kind === "catalog") deleteCatalog(menu.id);
    else deleteDiagram(menu.id);
  }

  const draftConnectionTypes = connectionDraft
    ? allowedConnectionTypesFor(connectionDraft.sourceComponentId, connectionDraft.targetComponentId)
    : [];
  const existingDraftConnection = connectionDraft
    ? connections.find((connection) =>
        connection.connectionTypeId === connectionDraft.connectionTypeId &&
        connection.sourceComponentId === connectionDraft.sourceComponentId &&
        connection.targetComponentId === connectionDraft.targetComponentId
      )
    : undefined;
  const draftConnectionAlreadyInDiagram = Boolean(
    activeDiagram && existingDraftConnection && activeDiagram.connectionIds.includes(existingDraftConnection.id)
  );

  return (
    <nav className="sidebar" aria-label="Architektur-Navigation">
      {/* ── Suche (Filter über den gesamten Baum) ────────────────────────── */}
      <div className="sb-search">
        <Search size={13} className="sb-search-icon" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Suchen…"
          aria-label="Architektur durchsuchen"
        />
        {searching && (
          <button className="sb-search-clear" title="Suche leeren" onClick={() => setQuery("")}>
            <X size={12} />
          </button>
        )}
      </div>

      {/* ── Section 1: Architekturregeln ─────────────────────────────────── */}
      <div className="sb-section-header">
        <Settings2 size={14} />
        <span>Architekturregeln</span>
      </div>

      <Folder
        label="Komponenten-Typen"
        icon={<LayoutDashboard size={14} />}
        open={isOpen("componentTypes")}
        onToggle={() => toggle("componentTypes")}
        onAdd={access.can("componentType", "create") ? addComponentType : undefined}
        addTitle="Neuer Komponenten-Typ"
        active={isActive({ kind: "componentTypes" })}
        count={componentTypes.length}
      >
        {(() => {
          const categories = [...new Set(visibleComponentTypes.map(typeCategory))].sort((a, b) => {
            if (a === DEFAULT_TYPE_CATEGORY) return -1;
            if (b === DEFAULT_TYPE_CATEGORY) return 1;
            return a.localeCompare(b);
          });

          const renderTypeRow = (ct: ComponentType) => (
            <Row
              key={ct.id}
              label={ct.name}
              color={ct.color}
              icon={<ComponentTypeIcon icon={ct.icon} typeName={ct.name} shape={ct.shape} size={14} />}
              active={isActive({ kind: "componentType", id: ct.id })}
              onClick={() => onSelect({ kind: "componentType", id: ct.id })}
              structural
              onDelete={() => deleteComponentType(ct.id)}
              onContextMenu={(e) => openContextMenu(e, "componentType", ct.id, ct.name)}
              rights={itemRights("componentType", ct.id)}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(COMPONENT_TYPE_DRAG_MIME, ct.id);
                e.dataTransfer.effectAllowed = "copy";
              }}
              dragHint="In ein offenes Diagramm ziehen, um eine neue Komponente dieses Typs zu erstellen"
              renaming={isRenaming("componentType", ct.id)}
              saved={isSaved("componentType", ct.id)}
              renameWarning={(name) => duplicateHint(findDuplicatesByName(componentTypes, name, ct.id))}
              onRenameSubmit={(name) => renameItem("componentType", ct.id, name)}
              onRenameCancel={() => setRenaming(null)}
            />
          );

          // Nur eine Kategorie → flache Liste ohne unnötige Verschachtelung
          if (categories.length <= 1) {
            return visibleComponentTypes.map(renderTypeRow);
          }

          return categories.map((cat) => {
            const items = visibleComponentTypes.filter((ct) => typeCategory(ct) === cat);
            const catOpen = isTypeCategoryOpen(cat) || searching;
            return (
              <div key={cat} className="sb-type-group">
                <div
                  className="sb-type-group-header"
                  role="button"
                  tabIndex={0}
                  onClick={() => toggleTypeCategory(cat)}
                  onKeyDown={(e) => e.key === "Enter" && toggleTypeCategory(cat)}
                >
                  <span className="sb-chevron">
                    {catOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  </span>
                  <span className="sb-type-group-label">{cat}</span>
                  <span className="sb-type-group-count">{items.length}</span>
                </div>
                {catOpen && (
                  <div className="sb-type-group-children">
                    {items.map(renderTypeRow)}
                  </div>
                )}
              </div>
            );
          });
        })()}
        {componentTypes.length === 0 && (
          <EmptyHint text="Noch keine Typen definiert." actionLabel="Typ anlegen" onAction={access.can("componentType", "create") ? addComponentType : undefined} />
        )}
        {componentTypes.length > 0 && visibleComponentTypes.length === 0 && (
          <EmptyHint text="Keine Treffer." />
        )}
      </Folder>

      <Folder
        label="Verbindungs-Typen"
        icon={<GitBranch size={14} />}
        open={isOpen("connectionTypes")}
        onToggle={() => toggle("connectionTypes")}
        onAdd={access.can("connectionType", "create") ? addConnectionType : undefined}
        addTitle="Neuer Verbindungs-Typ"
        active={isActive({ kind: "connectionTypes" })}
        count={connectionTypes.length}
      >
        {(() => {
          const categories = [...new Set(visibleConnectionTypes.map(typeCategory))].sort((a, b) => {
            if (a === DEFAULT_TYPE_CATEGORY) return -1;
            if (b === DEFAULT_TYPE_CATEGORY) return 1;
            return a.localeCompare(b);
          });

          const renderConnTypeRow = (ct: (typeof connectionTypes)[number]) => (
            <Row
              key={ct.id}
              label={ct.name}
              color={ct.color}
              active={isActive({ kind: "connectionType", id: ct.id })}
              onClick={() => onSelect({ kind: "connectionType", id: ct.id })}
              structural
              onDelete={() => deleteConnectionType(ct.id)}
              onContextMenu={(e) => openContextMenu(e, "connectionType", ct.id, ct.name)}
              rights={itemRights("connectionType", ct.id)}
              renaming={isRenaming("connectionType", ct.id)}
              saved={isSaved("connectionType", ct.id)}
              renameWarning={(name) => duplicateHint(findDuplicatesByName(connectionTypes, name, ct.id))}
              onRenameSubmit={(name) => renameItem("connectionType", ct.id, name)}
              onRenameCancel={() => setRenaming(null)}
            />
          );

          // Nur eine Kategorie → flache Liste ohne unnötige Verschachtelung
          if (categories.length <= 1) {
            return visibleConnectionTypes.map(renderConnTypeRow);
          }

          return categories.map((cat) => {
            const items = visibleConnectionTypes.filter((ct) => typeCategory(ct) === cat);
            const key = `conn:${cat}`;
            const catOpen = isTypeCategoryOpen(key) || searching;
            return (
              <div key={key} className="sb-type-group">
                <div
                  className="sb-type-group-header"
                  role="button"
                  tabIndex={0}
                  onClick={() => toggleTypeCategory(key)}
                  onKeyDown={(e) => e.key === "Enter" && toggleTypeCategory(key)}
                >
                  <span className="sb-chevron">
                    {catOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  </span>
                  <span className="sb-type-group-label">{cat}</span>
                  <span className="sb-type-group-count">{items.length}</span>
                </div>
                {catOpen && (
                  <div className="sb-type-group-children">
                    {items.map(renderConnTypeRow)}
                  </div>
                )}
              </div>
            );
          });
        })()}
        {connectionTypes.length === 0 && (
          <EmptyHint text="Noch keine Typen definiert." actionLabel="Typ anlegen" onAction={access.can("connectionType", "create") ? addConnectionType : undefined} />
        )}
        {connectionTypes.length > 0 && visibleConnectionTypes.length === 0 && (
          <EmptyHint text="Keine Treffer." />
        )}
      </Folder>

      {/* ── Section 2: Architekturverwaltung ─────────────────────────────── */}
      <Folder
        label="Connection Rules"
        icon={<GitBranch size={14} />}
        open={isOpen("connectionRules")}
        onToggle={() => toggle("connectionRules")}
        onAdd={access.can("connectionRule", "create") ? addConnectionRule : undefined}
        addTitle={componentTypes.length < 2 || connectionTypes.length === 0 ? "Benötigt mindestens zwei Komponenten-Typen und einen Verbindungs-Typ" : "Neue Connection Rule"}
        active={isActive({ kind: "connectionRules" })}
        count={connectionRules.length}
      >
        {visibleConnectionRules.map((rule) => {
          const source = componentTypes.find((type) => type.id === rule.sourceComponentTypeId);
          const connectionType = connectionTypes.find((type) => type.id === rule.connectionTypeId);
          const target = componentTypes.find((type) => type.id === rule.targetComponentTypeId);
          const label = rule.description || `${source?.name ?? "?"} ${connectionType?.name ?? "?"} ${target?.name ?? "?"}`;
          return (
            <Row
              key={rule.id}
              label={label}
              color={connectionType?.color}
              active={isActive({ kind: "connectionRule", id: rule.id })}
              onClick={() => onSelect({ kind: "connectionRule", id: rule.id })}
              structural
              onDelete={() => deleteConnectionRule(rule.id)}
              onContextMenu={(e) => openContextMenu(e, "connectionRule", rule.id, label)}
              rights={itemRights("connectionRule", rule.id)}
              renaming={isRenaming("connectionRule", rule.id)}
              saved={isSaved("connectionRule", rule.id)}
              onRenameSubmit={(name) => renameItem("connectionRule", rule.id, name)}
              onRenameCancel={() => setRenaming(null)}
            />
          );
        })}
        {connectionRules.length === 0 && (
          <EmptyHint text="Noch keine Connection Rules definiert." actionLabel="Rule anlegen" onAction={access.can("connectionRule", "create") ? addConnectionRule : undefined} />
        )}
        {connectionRules.length > 0 && visibleConnectionRules.length === 0 && <EmptyHint text="Keine Treffer." />}
      </Folder>

      <Folder
        label="Viewpoints"
        icon={<Eye size={14} />}
        open={isOpen("viewpoints")}
        onToggle={() => toggle("viewpoints")}
        onAdd={access.can("viewpoint", "create") ? addViewpoint : undefined}
        addTitle="Neuer Viewpoint"
        active={isActive({ kind: "viewpoints" })}
        count={viewpoints.length}
      >
        {visibleViewpoints.map((vp) => (
          <Row
            key={vp.id}
            label={vp.name}
            icon={<Eye size={13} />}
            active={isActive({ kind: "viewpoint", id: vp.id })}
            onClick={() => onSelect({ kind: "viewpoint", id: vp.id })}
            structural
            onDelete={() => deleteViewpoint(vp.id)}
            onContextMenu={(e) => openContextMenu(e, "viewpoint", vp.id, vp.name)}
            rights={itemRights("viewpoint", vp.id)}
            renaming={isRenaming("viewpoint", vp.id)}
            saved={isSaved("viewpoint", vp.id)}
            onRenameSubmit={(name) => renameItem("viewpoint", vp.id, name)}
            onRenameCancel={() => setRenaming(null)}
          />
        ))}
        {viewpoints.length === 0 && (
          <EmptyHint text="Noch keine Viewpoints definiert." actionLabel="Viewpoint anlegen" onAction={access.can("viewpoint", "create") ? addViewpoint : undefined} />
        )}
        {viewpoints.length > 0 && visibleViewpoints.length === 0 && <EmptyHint text="Keine Treffer." />}
      </Folder>

      <div className="sb-section-header sb-section-header--mgmt">
        <Layers size={14} />
        <span>Architekturverwaltung</span>
      </div>

      <Folder
        label="Komponenten"
        icon={<Server size={14} />}
        open={isOpen("components")}
        onToggle={() => toggle("components")}
        onAdd={access.can("component", "create") ? addComponent : undefined}
        addTitle={componentTypes.length === 0 ? "Zuerst einen Komponenten-Typ anlegen" : "Neue Komponente"}
        active={isActive({ kind: "components" })}
        count={components.length}
      >
        {(() => {
          const usedTypeIds = [...new Set(visibleComponents.map((c) => c.componentTypeId))];
          const groups = componentTypes
            .filter((ct) => usedTypeIds.includes(ct.id))
            .map((ct) => ({ type: ct, items: visibleComponents.filter((c) => c.componentTypeId === ct.id) }));

          const renderComponentRow = (comp: (typeof components)[number]) => {
            const compType = componentTypes.find((t) => t.id === comp.componentTypeId);
            return (
            <DraggableTreeItem key={comp.id} id={comp.id}>
            <Row
              label={comp.name}
              color={compType?.color}
              icon={compType ? <ComponentTypeIcon icon={compType.icon} typeName={compType.name} shape={compType.shape} size={14} /> : undefined}
              active={isActive({ kind: "component", id: comp.id })}
              onClick={() => onSelect({ kind: "component", id: comp.id })}
              onDelete={() => deleteComponent(comp.id)}
              deleteTitle="Aus Repository löschen"
              onContextMenu={(e) => openContextMenu(e, "component", comp.id, comp.name)}
              rights={itemRights("component", comp.id)}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(COMPONENT_DRAG_MIME, comp.id);
                e.dataTransfer.effectAllowed = "copy";
              }}
              dragHint="In ein offenes Diagramm ziehen, um sie hinzuzufügen"
              renaming={isRenaming("component", comp.id)}
              saved={isSaved("component", comp.id)}
              renameWarning={(name) => {
                const sameType = duplicateHint(findDuplicateComponents(components, { name, componentTypeId: comp.componentTypeId }, comp.id));
                if (sameType) return sameType;
                const other = findSameNameInOtherTypes(components, { name, componentTypeId: comp.componentTypeId }, comp.id)[0];
                const otherType = other && componentTypes.find((type) => type.id === other.componentTypeId)?.name;
                return other ? `„${other.name}“ gibt es bereits als ${otherType ?? "anderen Typ"}.` : null;
              }}
              renameError={elementNameError}
              renamePlaceholder={(name) => placeholderWarning(name, comp.name)}
              onRenameSubmit={(name, acknowledgePlaceholder) => renameItem("component", comp.id, name, acknowledgePlaceholder)}
              onRenameCancel={() => setRenaming(null)}
            />
            </DraggableTreeItem>
            );
          };

          // Nach Typ gruppiert – ohne Ordner wie bisher und ebenso innerhalb jedes Ordners.
          // `scope` (Ordner-ID) trennt den Auf-/Zuklapp-Zustand: „Application“ in Ordner A ist unabhängig von Ordner B.
          const groupedRows = (list: typeof components, scope = "") => {
            const listTypeIds = new Set(list.map((c) => c.componentTypeId));
            const listGroups = groups
              .filter(({ type }) => listTypeIds.has(type.id))
              .map(({ type }) => ({ type, items: list.filter((c) => c.componentTypeId === type.id) }));
            const listUngrouped = list.filter((c) => !componentTypes.find((t) => t.id === c.componentTypeId));
            return (
            <>
              {listGroups.map(({ type, items }) => {
                const groupKey = scope ? `${scope}/${type.id}` : type.id;
                return (
                <div key={type.id} className="sb-type-group">
                  <div
                    className="sb-type-group-header"
                    role="button"
                    tabIndex={0}
                    aria-expanded={isTypeGroupOpen(groupKey) || searching}
                    onClick={() => toggleTypeGroup(groupKey)}
                    onKeyDown={(e) => e.key === "Enter" && toggleTypeGroup(groupKey)}
                  >
                    <span className="sb-chevron">
                      {isTypeGroupOpen(groupKey) || searching ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                    </span>
                    <span className="sb-color-dot" style={{ background: type.color }} />
                    <span className="sb-type-group-label">{type.name}</span>
                    <span className="sb-type-group-count">{items.length}</span>
                  </div>
                  {(isTypeGroupOpen(groupKey) || searching) && (
                    <div className="sb-type-group-children">
                      {items.map(renderComponentRow)}
                    </div>
                  )}
                </div>
                );
              })}
              {listUngrouped.map(renderComponentRow)}
            </>
            );
          };

          return (
            <>
              {searching ? groupedRows(visibleComponents) : (
                <FolderTreeView
                  section="components"
                  tree={folderTree}
                  itemIds={visibleComponents.map((c) => c.id)}
                  itemLabel={(id) => components.find((c) => c.id === id)?.name ?? "Komponente"}
                  renderItem={(id) => {
                    const comp = components.find((c) => c.id === id);
                    return comp ? renderComponentRow(comp) : null;
                  }}
                  renderUnplaced={(ids) => groupedRows(visibleComponents.filter((c) => ids.includes(c.id)))}
                  renderGrouped={(ids, folderId) => groupedRows(visibleComponents.filter((c) => ids.includes(c.id)), folderId)}
                  canWrite={access.can("folder", "update")}
                  onChange={changeFolders}
                />
              )}
              {components.length === 0 && (
                <EmptyHint
                  text={componentTypes.length === 0 ? "Lege zuerst einen Komponenten-Typ an." : "Noch keine Komponenten."}
                  actionLabel={componentTypes.length === 0 ? undefined : "Komponente anlegen"}
                  onAction={!access.can("component", "create") || componentTypes.length === 0 ? undefined : addComponent}
                />
              )}
              {components.length > 0 && visibleComponents.length === 0 && <EmptyHint text="Keine Treffer." />}
            </>
          );
        })()}
      </Folder>

      <Folder
        label="Verbindungen"
        icon={<GitBranch size={14} />}
        open={isOpen("connections")}
        onToggle={() => toggle("connections")}
        onAdd={access.can("connection", "create") ? addConnection : undefined}
        addTitle={connectionComponents.length < 2 || connectionTypes.length === 0 ? "Benötigt 2 sichtbare Komponenten und einen Verbindungs-Typ" : "Neue Verbindung"}
        active={isActive({ kind: "connections" })}
        count={connections.length}
      >
        {(() => {
          const renderConnectionRow = (conn: (typeof connections)[number]) => {
            const type = connectionTypes.find((t) => t.id === conn.connectionTypeId);
            const label = connectionLabel(conn.id);
            return (
              <DraggableTreeItem key={conn.id} id={conn.id}>
              <Row
                label={label}
                color={type?.color}
                active={isActive({ kind: "connection", id: conn.id })}
                onClick={() => onSelect({ kind: "connection", id: conn.id })}
                onDelete={() => deleteConnection(conn.id)}
                deleteTitle="Aus Repository löschen"
                onContextMenu={(e) => openContextMenu(e, "connection", conn.id, label)}
                rights={itemRights("connection", conn.id)}
                renaming={isRenaming("connection", conn.id)}
                saved={isSaved("connection", conn.id)}
                onRenameSubmit={(name) => renameItem("connection", conn.id, name)}
                onRenameCancel={() => setRenaming(null)}
              />
              </DraggableTreeItem>
            );
          };
          return searching ? visibleConnections.map(renderConnectionRow) : (
            <FolderTreeView
              section="connections"
              tree={folderTree}
              itemIds={visibleConnections.map((conn) => conn.id)}
              itemLabel={(id) => connectionLabel(id)}
              renderItem={(id) => {
                const conn = connections.find((item) => item.id === id);
                return conn ? renderConnectionRow(conn) : null;
              }}
              renderUnplaced={(ids) => visibleConnections.filter((conn) => ids.includes(conn.id)).map(renderConnectionRow)}
              canWrite={access.can("folder", "update")}
              onChange={changeFolders}
            />
          );
        })()}
        {connections.length === 0 && (
          <EmptyHint text="Noch keine Verbindungen. Tipp: Im Diagramm zwischen zwei Knoten ziehen." />
        )}
        {connections.length > 0 && visibleConnections.length === 0 && <EmptyHint text="Keine Treffer." />}
      </Folder>

      <Folder
        label="Diagramme"
        icon={<LayoutDashboard size={14} />}
        open={isOpen("diagrams")}
        onToggle={() => toggle("diagrams")}
        onAdd={access.can("diagram", "create") ? addDiagram : undefined}
        addTitle="Neues Diagramm"
        active={isActive({ kind: "diagrams" })}
        count={diagrams.length}
      >
        {(() => {
          const renderDiagramRow = (d: (typeof diagrams)[number]) => (
            <DraggableTreeItem key={d.id} id={d.id}>
          <Row
            label={d.name}
            active={isActive({ kind: "diagram", id: d.id })}
            onClick={() => onSelect({ kind: "diagram", id: d.id })}
            onDoubleClick={() => onOpenDiagram(d.id)}
            onDelete={() => deleteDiagram(d.id)}
            onOpen={() => onOpenDiagram(d.id)}
            openTitle="Diagramm öffnen (oder Doppelklick)"
            onContextMenu={(e) => openContextMenu(e, "diagram", d.id, d.name)}
            rights={itemRights("diagram", d.id)}
            renaming={isRenaming("diagram", d.id)}
            saved={isSaved("diagram", d.id)}
            renameError={elementNameError}
            renamePlaceholder={(name) => placeholderWarning(name, d.name)}
            onRenameSubmit={(name, acknowledgePlaceholder) => renameItem("diagram", d.id, name, acknowledgePlaceholder)}
            onRenameCancel={() => setRenaming(null)}
          />
            </DraggableTreeItem>
          );
          return searching ? visibleDiagrams.map(renderDiagramRow) : (
            <FolderTreeView
              section="diagrams"
              tree={folderTree}
              itemIds={visibleDiagrams.map((d) => d.id)}
              itemLabel={(id) => diagrams.find((d) => d.id === id)?.name ?? "Diagramm"}
              renderItem={(id) => {
                const d = diagrams.find((item) => item.id === id);
                return d ? renderDiagramRow(d) : null;
              }}
              renderUnplaced={(ids) => visibleDiagrams.filter((d) => ids.includes(d.id)).map(renderDiagramRow)}
              canWrite={access.can("folder", "update")}
              onChange={changeFolders}
            />
          );
        })()}
        {diagrams.length === 0 && (
          <EmptyHint text="Noch keine Diagramme." actionLabel="Diagramm anlegen" onAction={access.can("diagram", "create") ? addDiagram : undefined} />
        )}
        {diagrams.length > 0 && visibleDiagrams.length === 0 && <EmptyHint text="Keine Treffer." />}
      </Folder>

      <Folder
        label="Kataloge"
        icon={<Table2 size={14} />}
        open={isOpen("catalogs")}
        onToggle={() => toggle("catalogs")}
        onAdd={access.can("catalog", "create") ? addCatalog : undefined}
        addTitle="Neuer Katalog"
        active={isActive({ kind: "catalogs" })}
        count={catalogs.length}
      >
        {(() => {
          const renderCatalogRow = (c: (typeof catalogs)[number]) => (
            <DraggableTreeItem key={c.id} id={c.id}>
          <Row
            label={c.name}
            active={isActive({ kind: "catalog", id: c.id }) || activeCatalogId === c.id}
            onClick={() => onSelect({ kind: "catalog", id: c.id })}
            onDoubleClick={() => onOpenCatalog?.(c.id)}
            onDelete={() => deleteCatalog(c.id)}
            onOpen={() => onOpenCatalog?.(c.id)}
            openTitle="Katalog öffnen (oder Doppelklick)"
            onContextMenu={(e) => openContextMenu(e, "catalog", c.id, c.name)}
            rights={itemRights("catalog", c.id)}
            renaming={isRenaming("catalog", c.id)}
            saved={isSaved("catalog", c.id)}
            onRenameSubmit={(name) => renameItem("catalog", c.id, name)}
            onRenameCancel={() => setRenaming(null)}
          />
            </DraggableTreeItem>
          );
          return searching ? visibleCatalogs.map(renderCatalogRow) : (
            <FolderTreeView
              section="catalogs"
              tree={folderTree}
              itemIds={visibleCatalogs.map((c) => c.id)}
              itemLabel={(id) => catalogs.find((c) => c.id === id)?.name ?? "Katalog"}
              renderItem={(id) => {
                const c = catalogs.find((item) => item.id === id);
                return c ? renderCatalogRow(c) : null;
              }}
              renderUnplaced={(ids) => visibleCatalogs.filter((c) => ids.includes(c.id)).map(renderCatalogRow)}
              canWrite={access.can("folder", "update")}
              onChange={changeFolders}
            />
          );
        })()}
        {catalogs.length === 0 && (
          <EmptyHint text="Noch keine Kataloge." actionLabel="Katalog anlegen" onAction={access.can("catalog", "create") ? addCatalog : undefined} />
        )}
        {catalogs.length > 0 && visibleCatalogs.length === 0 && <EmptyHint text="Keine Treffer." />}
      </Folder>

      {connectionDraft && (
        <div
          className="diagram-suggestion-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-connection-title"
          onKeyDown={(event) => event.key === "Escape" && !connectionCreating && setConnectionDraft(null)}
        >
          <div className="diagram-suggestion-card">
            <div className="diagram-suggestion-header">
              <strong id="create-connection-title">Neue Verbindung</strong>
              <button className="sb-close-btn" disabled={connectionCreating} onClick={() => setConnectionDraft(null)}><X size={14} /></button>
            </div>
            <div className="sb-form">
              <label>Quelle
                <select
                  value={connectionDraft.sourceComponentId}
                  onChange={(event) => updateConnectionDraft({ sourceComponentId: event.target.value })}
                >
                  {connectionComponents.map((component) => <option key={component.id} value={component.id}>{component.name}</option>)}
                </select>
              </label>
              <label>Beziehung
                <select
                  value={connectionDraft.connectionTypeId}
                  disabled={draftConnectionTypes.length === 0}
                  onChange={(event) => updateConnectionDraft({ connectionTypeId: event.target.value })}
                >
                  {draftConnectionTypes.length === 0 && <option value="">Keine erlaubte ConnectionRule</option>}
                  {draftConnectionTypes.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
                </select>
              </label>
              <label>Ziel
                <select
                  value={connectionDraft.targetComponentId}
                  onChange={(event) => updateConnectionDraft({ targetComponentId: event.target.value })}
                >
                  {connectionComponents.map((component) => <option key={component.id} value={component.id}>{component.name}</option>)}
                </select>
              </label>
            </div>
            <p className="muted">
              Es werden nur Beziehungen angeboten, die durch eine aktive ConnectionRule erlaubt sind.
              {activeDiagram
                ? existingDraftConnection
                  ? " Diese Verbindung existiert bereits und wird dem geöffneten Diagramm zugeordnet."
                  : " Die Verbindung wird erstellt und dem geöffneten Diagramm zugeordnet."
                : " Ohne geöffnetes Diagramm wird sie nur in der Architekturverwaltung gespeichert."}
            </p>
            {connectionCreateError && <div className="error-banner" role="alert">{connectionCreateError}</div>}
            <div className="diagram-suggestion-actions">
              <button
                className="sb-save-btn"
                style={{ margin: 0 }}
                disabled={connectionCreating || !connectionDraft.connectionTypeId || draftConnectionAlreadyInDiagram}
                onClick={submitConnection}
              >
                {draftConnectionAlreadyInDiagram
                  ? "Bereits im Diagramm"
                  : existingDraftConnection && activeDiagram
                    ? "Bestehende Verbindung hinzufügen"
                    : "Verbindung erstellen"}
              </button>
              <button disabled={connectionCreating} onClick={() => setConnectionDraft(null)}>Abbrechen</button>
            </div>
          </div>
        </div>
      )}

      {sidebarFeedback && (
        <div
          key={sidebarFeedback.id}
          className={`sb-sidebar-notice${sidebarFeedback.tone === "danger" ? " sb-sidebar-notice--danger" : ""}`}
          role="status"
        >
          {sidebarFeedback.tone === "danger" ? <Trash2 size={14} aria-hidden="true" /> : <Check size={14} aria-hidden="true" />} {sidebarFeedback.text}
        </div>
      )}

      {/* ── Kontextmenü (konsistent zum Diagramm-Editor) ──────────────────── */}
      {contextMenu && (
        <div
          ref={menuRef}
          className="diagram-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="diagram-context-label">{contextMenu.label}</div>
          {contextMenu.kind === "diagram" && (
            <button
              className="diagram-context-item"
              onClick={() => { onOpenDiagram(contextMenu.id); setContextMenu(null); }}
            >
              <ExternalLink size={14} /> Öffnen
            </button>
          )}
          {contextMenu.kind === "catalog" && (
            <button
              className="diagram-context-item"
              onClick={() => { onOpenCatalog?.(contextMenu.id); setContextMenu(null); }}
            >
              <ExternalLink size={14} /> Öffnen
            </button>
          )}
          {itemRights(contextMenu.kind, contextMenu.id).update && (
            <button
              className="diagram-context-item"
              onClick={() => { setRenaming({ kind: contextMenu.kind, id: contextMenu.id }); setContextMenu(null); }}
            >
              <Pencil size={14} /> Umbenennen
            </button>
          )}
          {itemRights(contextMenu.kind, contextMenu.id).delete && (
            <>
              <div className="diagram-context-separator" />
              <button className="diagram-context-item danger" onClick={() => contextDelete(contextMenu)}>
                <Trash2 size={14} /> {contextMenu.kind === "component" || contextMenu.kind === "connection" ? "Aus Repository löschen" : "Löschen"}
              </button>
            </>
          )}
        </div>
      )}

      {creating === "component" && (
        <CreateElementDialog
          title="Neue Komponente anlegen"
          placeholder="z. B. CRM-System"
          types={componentTypes.filter((type) => access.can("component", "create", type.id))}
          duplicateWarning={(name, componentTypeId) => duplicateHint(findDuplicateComponents(components, { name, componentTypeId }))}
          onSubmit={createComponent}
          onCancel={() => setCreating(null)}
        />
      )}
      {creating === "diagram" && (
        <CreateElementDialog
          title="Neues Diagramm anlegen"
          placeholder="z. B. Vertrieb – Anwendungslandschaft"
          duplicateWarning={(name) => duplicateHint(findDuplicatesByName(diagrams, name))}
          onSubmit={(name, _typeId, confirmations) => createDiagram(name, confirmations)}
          onCancel={() => setCreating(null)}
        />
      )}
    </nav>
  );
}
