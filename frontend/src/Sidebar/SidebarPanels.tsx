import { createContext, useContext, useState } from "react";
import CopyLinkButton from "../CopyLinkButton";
import { ArrowRight, ExternalLink, GitBranch, LayoutDashboard, Plus, Trash2, X } from "lucide-react";
import { sidebarApi } from "./sidebarApi";
import type { SidebarSelection } from "./Sidebar";
import { COMPONENT_SHAPES } from "./sidebarTypes";
import { useAccess } from "../access";
import ComponentTypeIcon, { ICON_OPTIONS } from "../componentIcons";
import { runOptimisticMutation, type ConflictResolution } from "../optimisticConflict";
import CatalogEditor from "./CatalogEditor";
import { ElementAuditHistory } from "../AuditLogView";
import DuplicateHint from "./DuplicateHint";
import { attachedConnections, diagramsUsingComponent, findDuplicateComponents, findDuplicatesByName, findSameNameInOtherTypes, removeComponentFromState } from "./repositoryReferences";
import { connectionsInvalidAfterTypeChange, type TypeChangeConflict } from "./metamodelRules";
import { elementNameError, isPlaceholderName, placeholderQuestion, placeholderWarning } from "./nameRules";
import { useSecondConfirmation } from "./useSecondConfirmation";
import { SaveButton, SaveTargetContext } from "./SaveButton";
import { announceSaved, feedbackTarget } from "../savedFeedback";
import { usePendingEdit } from "../unsavedChanges";
import { componentUndoEntry, connectionUndoEntry, modelUndo } from "../modelUndo";
import type {
  ComponentInstance,
  ComponentShape,
  ConnectionRule,
  ComponentType,
  ConnectionInstance,
  ConnectionType,
  Diagram,
  SidebarState,
  Viewpoint
} from "./sidebarTypes";
import { managedProperties, sourceLink, sourceOf, useIntegrationInfo, type ProviderMeta, type ServiceNowConfig } from "../integrationApi";

interface Props {
  selection: SidebarSelection | null;
  sidebarState: SidebarState;
  onStateChange: (next: SidebarState) => void;
  onSelect: (sel: SidebarSelection) => void;
  onOpenDiagram: (id: string) => void;
  onOpenCatalog: (id: string) => void;
  onClose: () => void;
  chooseConflictResolution?: (message: string) => Promise<ConflictResolution>;
  /** REQ-12: teilbarer Link für die aktuelle Auswahl (Element/Diagramm), sonst null. */
  linkFor?: (selection: SidebarSelection) => string | null;
}

/** Link der aktuell angezeigten Auswahl – jeder Panel-Kopf zeigt dafür „Link kopieren“. */
const PanelLinkContext = createContext<string | null>(null);

function DetailWrapper({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const link = useContext(PanelLinkContext);
  return (
    <div className="sb-detail-wrapper">
      <div className="sb-detail-topbar">
        <span className="sb-detail-title">{title}</span>
        {link && <CopyLinkButton link={link} iconOnly className="sb-close-btn sb-link-btn" title="Link kopieren – führt direkt hierher" />}
        <button className="sb-close-btn" onClick={onClose} title="Panel schließen"><X size={15} /></button>
      </div>
      <div className="sb-detail-body">{children}</div>
    </div>
  );
}

export default function SidebarPanels(props: Props) {
  const link = props.selection && props.linkFor ? props.linkFor(props.selection) : null;
  const target = props.selection && "id" in props.selection ? feedbackTarget(props.selection.kind, props.selection.id) : null;
  return (
    <PanelLinkContext.Provider value={link}>
      <SaveTargetContext.Provider value={target}>
        <SidebarPanelsContent {...props} />
      </SaveTargetContext.Provider>
    </PanelLinkContext.Provider>
  );
}

function SidebarPanelsContent({ selection, sidebarState, onStateChange, onSelect, onOpenDiagram, onOpenCatalog, onClose, chooseConflictResolution }: Props) {
  const access = useAccess();
  if (!selection) return null;

  const { componentTypes, connectionTypes, connectionRules, viewpoints, components, connections, diagrams } = sidebarState;

  if (selection.kind === "catalogs") {
    return (
      <DetailWrapper title="Kataloge" onClose={onClose}>
        <p className="muted">Kataloge sind gespeicherte Auswahlen aus Typen, Eigenschaften und Spalten. Klicke auf einen Katalog, um ihn zu öffnen.</p>
        <div className="sb-instance-list">
          {sidebarState.catalogs.map((catalog) => (
            <div key={catalog.id} className="sb-instance-row sb-diagram-row" onClick={() => onOpenCatalog(catalog.id)}>
              <strong>{catalog.name}</strong>
              <span className="muted">{catalog.kind === "elements" ? "Elemente" : "Verbindungen"}</span>
            </div>
          ))}
          {sidebarState.catalogs.length === 0 && <p className="muted">Keine Kataloge vorhanden.</p>}
        </div>
      </DetailWrapper>
    );
  }

  if (selection.kind === "catalog") {
    const catalog = sidebarState.catalogs.find((item) => item.id === selection.id);
    if (!catalog) return null;
    return (
      <DetailWrapper title={catalog.name} onClose={onClose}>
        <CatalogEditor
          key={catalog.id}
          catalog={catalog}
          sidebarState={sidebarState}
          canWrite={access.can("catalog", "update")}
          onSave={async (patch) => {
            const updated = await sidebarApi.updateCatalog(catalog.id, patch);
            onStateChange({ ...sidebarState, catalogs: sidebarState.catalogs.map((item) => (item.id === catalog.id ? updated : item)) });
            announceSaved(feedbackTarget("catalog", catalog.id));
          }}
          onOpen={() => onOpenCatalog(catalog.id)}
        />
      </DetailWrapper>
    );
  }

  const collections = { componentType: componentTypes, connectionType: connectionTypes, connectionRule: connectionRules, viewpoint: viewpoints, component: components, connection: connections, diagram: diagrams };
  if ("id" in selection) {
    // #152: Bearbeiten nur mit dem Recht an genau diesem Element (Komponenten/Verbindungen je Typ).
    const componentType = selection.kind === "component" ? componentTypes.find((type) => type.id === components.find((item) => item.id === selection.id)?.componentTypeId) : undefined;
    const connectionType = selection.kind === "connection" ? connectionTypes.find((type) => type.id === connections.find((item) => item.id === selection.id)?.connectionTypeId) : undefined;
    const editable = selection.kind === "component" ? access.can("component", "update", componentType?.id)
      : selection.kind === "connection" ? access.can("connection", "update", connectionType?.id)
      : access.can(selection.kind, "update");
    if (!editable) {
      // Wer anderswo schreiben darf, erfährt, warum es hier nicht geht.
      const reason = access.canWrite || access.canManageMetamodel
        ? access.why(selection.kind, "update", componentType?.name ?? connectionType?.name)
        : null;
      const notice = reason && <p className="sb-readonly-reason" role="note">{reason}</p>;
      if (selection.kind === "component") {
        const component = components.find((entry) => entry.id === selection.id);
        if (!component) return null;
        return <DetailWrapper title={component.name} onClose={onClose}>
          {notice}
          <ComponentReadOnly
            comp={component}
            componentTypes={componentTypes}
            connections={connections}
            connectionTypes={connectionTypes}
            components={components}
            diagrams={diagrams}
            onSelect={onSelect}
            onOpenDiagram={onOpenDiagram}
          />
        </DetailWrapper>;
      }
      const entity = collections[selection.kind].find((entry) => entry.id === selection.id);
      if (!entity) return null;
      return <DetailWrapper title={"name" in entity && entity.name ? entity.name : READ_ONLY_TITLES[selection.kind]} onClose={onClose}>
        {notice}
        <ReadOnlyDetails selection={{ kind: selection.kind, id: selection.id }} sidebarState={sidebarState} onSelect={onSelect} onOpenDiagram={onOpenDiagram} />
      </DetailWrapper>;
    }
  }

  if (selection.kind === "componentTypes") {
    return (
      <DetailWrapper title="Komponenten-Typen" onClose={onClose}>
        <p className="muted">Definiere wiederverwendbare Typen mit Name, Farbe und benutzerdefinierten Eigenschaften.</p>
        <div className="sb-type-grid">
          {componentTypes.map((ct) => (
            <div key={ct.id} className="sb-type-card" style={{ borderLeftColor: ct.color }}>
              <strong className="sb-type-card-title"><ComponentTypeIcon icon={ct.icon} typeName={ct.name} shape={ct.shape} color={ct.color} size={15} /> {ct.name}</strong>
              <span className="muted">{ct.description || "Keine Beschreibung"}</span>
              <span className="sb-badge" style={{ background: ct.color }}>{ct.customPropertyKeys.length} Eigenschaften</span>
            </div>
          ))}
          {componentTypes.length === 0 && <p className="muted">Noch keine Typen definiert.</p>}
        </div>
      </DetailWrapper>
    );
  }

  if (selection.kind === "componentType") {
    const ct = componentTypes.find((c) => c.id === selection.id);
    if (!ct) return null;
    return (
      <DetailWrapper title={ct.name} onClose={onClose}>
        <ComponentTypeEditor
          key={ct.id}
          ct={ct}
          viewpoints={viewpoints}
          existingCategories={[...new Set(componentTypes.map((t) => t.category?.trim() || "Standard"))]}
          existingTypes={componentTypes}
          onOpenType={(id) => onSelect({ kind: "componentType", id })}
          onSave={async (patch, acknowledgeDuplicate) => {
            const updated = await sidebarApi.updateComponentType(ct.id, patch, { acknowledgeDuplicate });
            onStateChange({ ...sidebarState, componentTypes: componentTypes.map((c) => (c.id === ct.id ? updated : c)) });
            announceSaved(feedbackTarget("componentType", ct.id));
          }}
        />
      </DetailWrapper>
    );
  }

  if (selection.kind === "connectionTypes") {
    return (
      <DetailWrapper title="Verbindungs-Typen" onClose={onClose}>
        <p className="muted">Definiere Verbindungstypen mit Linienstil, Farbe und erlaubten Quell-/Zieltypen.</p>
        <div className="sb-type-grid">
          {connectionTypes.map((ct) => (
            <div key={ct.id} className="sb-type-card" style={{ borderLeftColor: ct.color }}>
              <strong>{ct.name}</strong>
              <span className="muted">{ct.description || "Keine Beschreibung"}</span>
              <span className="sb-badge" style={{ background: ct.color }}>{ct.lineStyle}</span>
            </div>
          ))}
          {connectionTypes.length === 0 && <p className="muted">Noch keine Typen definiert.</p>}
        </div>
      </DetailWrapper>
    );
  }

  if (selection.kind === "connectionType") {
    const ct = connectionTypes.find((c) => c.id === selection.id);
    if (!ct) return null;
    return (
      <DetailWrapper title={ct.name} onClose={onClose}>
        <ConnectionTypeEditor
          key={ct.id}
          ct={ct}
          componentTypes={componentTypes}
          viewpoints={viewpoints}
          existingCategories={[...new Set(connectionTypes.map((t) => t.category?.trim() || "Standard"))]}
          existingTypes={connectionTypes}
          onOpenType={(id) => onSelect({ kind: "connectionType", id })}
          onSave={async (patch, acknowledgeDuplicate) => {
            const updated = await sidebarApi.updateConnectionType(ct.id, patch, { acknowledgeDuplicate });
            onStateChange({ ...sidebarState, connectionTypes: connectionTypes.map((c) => (c.id === ct.id ? updated : c)) });
            announceSaved(feedbackTarget("connectionType", ct.id));
          }}
        />
      </DetailWrapper>
    );
  }

  if (selection.kind === "connectionRules") {
    return (
      <DetailWrapper title="Connection Rules" onClose={onClose}>
        <p className="muted">Connection Rules sind die fachliche Quelle für erlaubte Source-Type / Relation / Target-Type Kombinationen.</p>
        <div className="sb-instance-list">
          {connectionRules.map((rule) => {
            const source = componentTypes.find((type) => type.id === rule.sourceComponentTypeId);
            const connectionType = connectionTypes.find((type) => type.id === rule.connectionTypeId);
            const target = componentTypes.find((type) => type.id === rule.targetComponentTypeId);
            return (
              <div key={rule.id} className="sb-instance-row sb-diagram-row" onClick={() => onSelect({ kind: "connectionRule", id: rule.id })}>
                <strong>{source?.name ?? "?"} --{connectionType?.name ?? "?"}--&gt; {target?.name ?? "?"}</strong>
                <span className="muted">{rule.required ? "required" : "optional"} / {rule.severity}</span>
              </div>
            );
          })}
          {connectionRules.length === 0 && <p className="muted">Noch keine Connection Rules definiert.</p>}
        </div>
      </DetailWrapper>
    );
  }

  if (selection.kind === "connectionRule") {
    const rule = connectionRules.find((item) => item.id === selection.id);
    if (!rule) return null;
    return (
      <DetailWrapper title="Connection Rule" onClose={onClose}>
        <ConnectionRuleEditor
          key={rule.id}
          rule={rule}
          componentTypes={componentTypes}
          connectionTypes={connectionTypes}
          viewpoints={viewpoints}
          onSave={async (patch) => {
            const updated = await sidebarApi.updateConnectionRule(rule.id, patch);
            onStateChange({ ...sidebarState, connectionRules: connectionRules.map((item) => (item.id === rule.id ? updated : item)) });
            announceSaved(feedbackTarget("connectionRule", rule.id));
          }}
        />
      </DetailWrapper>
    );
  }

  if (selection.kind === "viewpoints") {
    return (
      <DetailWrapper title="Viewpoints" onClose={onClose}>
        <p className="muted">Stakeholder-Sichten definieren erlaubte und verpflichtende Typen für Diagramme.</p>
        <div className="sb-type-grid">
          {viewpoints.map((vp) => (
            <div key={vp.id} className="sb-type-card" onClick={() => onSelect({ kind: "viewpoint", id: vp.id })}>
              <strong>{vp.name}</strong>
              <span className="muted">{vp.stakeholderRole || "Keine Rolle"}</span>
              <span className="sb-badge">{vp.allowedComponentTypeIds.length} Typen</span>
            </div>
          ))}
          {viewpoints.length === 0 && <p className="muted">Noch keine Viewpoints definiert.</p>}
        </div>
      </DetailWrapper>
    );
  }

  if (selection.kind === "viewpoint") {
    const vp = viewpoints.find((v) => v.id === selection.id);
    if (!vp) return null;
    return (
      <DetailWrapper title={vp.name} onClose={onClose}>
        <ViewpointEditor
          key={vp.id}
          viewpoint={vp}
          componentTypes={componentTypes}
          connectionTypes={connectionTypes}
          onSave={async (patch) => {
            const updated = await sidebarApi.updateViewpoint(vp.id, patch);
            onStateChange({ ...sidebarState, viewpoints: viewpoints.map((v) => (v.id === vp.id ? updated : v)) });
            announceSaved(feedbackTarget("viewpoint", vp.id));
          }}
        />
      </DetailWrapper>
    );
  }

  if (selection.kind === "components") {
    return (
      <DetailWrapper title="Komponenten" onClose={onClose}>
        <p className="muted">Konkrete Instanzen auf Basis der definierten Typen.</p>
        <div className="sb-instance-list">
          {components.map((comp) => {
            const type = componentTypes.find((t) => t.id === comp.componentTypeId);
            return (
              <div
                key={comp.id}
                className="sb-instance-row sb-diagram-row"
                style={{ borderLeftColor: type?.color ?? "#cbd5e1" }}
                onClick={() => onSelect({ kind: "component", id: comp.id })}
              >
                <strong>{comp.name}</strong>
                <span className="muted">{type?.name ?? "Unbekannter Typ"}</span>
              </div>
            );
          })}
          {components.length === 0 && <p className="muted">Keine Komponenten vorhanden.</p>}
        </div>
      </DetailWrapper>
    );
  }

  if (selection.kind === "component") {
    const comp = components.find((c) => c.id === selection.id);
    if (!comp) return null;
    return (
      <DetailWrapper title={comp.name} onClose={onClose}>
        <ComponentEditor
          key={`${comp.id}:${comp.version ?? 1}`}
          comp={comp}
          componentTypes={componentTypes}
          connections={connections}
          connectionTypes={connectionTypes}
          components={components}
          diagrams={diagrams}
          onSelect={onSelect}
          onOpenDiagram={onOpenDiagram}
          typeChangeConflicts={(componentTypeId) => connectionsInvalidAfterTypeChange(sidebarState, comp.id, componentTypeId)}
          onSave={async (patch, acknowledgeDuplicate, acknowledgePlaceholder) => {
            // Confirmation flags are only sent when set: REQ-02 audit event and #113 placeholder confirmation.
            const options = {
              ...(acknowledgeDuplicate ? { acknowledgeDuplicate: true } : {}),
              ...(acknowledgePlaceholder ? { acknowledgePlaceholder: true } : {})
            };
            const result = await runOptimisticMutation(
              comp.version ?? 1,
              (version) => Object.keys(options).length > 0
                ? sidebarApi.updateComponent(comp.id, patch, version, options)
                : sidebarApi.updateComponent(comp.id, patch, version),
              async () => onStateChange(await sidebarApi.getAll()),
              chooseConflictResolution
            );
            if (!result.applied) return;
            onStateChange({ ...sidebarState, components: components.map((c) => (c.id === comp.id ? result.value : c)) });
            announceSaved(feedbackTarget("component", comp.id));
            // #116: gespeicherte Änderung lässt sich im Diagramm rückgängig machen.
            modelUndo.push(componentUndoEntry(comp, result.value));
          }}
          onUseExisting={async (existingId) => {
            // Only offered while the new element is still unused, so nothing but the element itself is removed.
            const result = await runOptimisticMutation(
              comp.version ?? 1,
              (version) => sidebarApi.deleteComponent(comp.id, version),
              async () => onStateChange(await sidebarApi.getAll())
            );
            if (!result.applied) return;
            onStateChange(removeComponentFromState(sidebarState, comp.id));
            modelUndo.clear();
            onSelect({ kind: "component", id: existingId });
          }}
        />
      </DetailWrapper>
    );
  }

  if (selection.kind === "connections") {
    return (
      <DetailWrapper title="Verbindungen" onClose={onClose}>
        <p className="muted">Konkrete Verbindungen zwischen Komponenten.</p>
        <div className="sb-instance-list">
          {connections.map((conn) => {
            const src = components.find((c) => c.id === conn.sourceComponentId);
            const tgt = components.find((c) => c.id === conn.targetComponentId);
            const type = connectionTypes.find((t) => t.id === conn.connectionTypeId);
            return (
              <div
                key={conn.id}
                className="sb-instance-row sb-diagram-row"
                style={{ borderLeftColor: type?.color ?? "#cbd5e1" }}
                onClick={() => onSelect({ kind: "connection", id: conn.id })}
              >
                <strong>{conn.name || `${src?.name ?? "?"} → ${tgt?.name ?? "?"}`}</strong>
                <span className="muted">{type?.name ?? "Unbekannter Typ"}</span>
              </div>
            );
          })}
          {connections.length === 0 && <p className="muted">Keine Verbindungen vorhanden.</p>}
        </div>
      </DetailWrapper>
    );
  }

  if (selection.kind === "connection") {
    const conn = connections.find((c) => c.id === selection.id);
    if (!conn) return null;
    const src = components.find((c) => c.id === conn.sourceComponentId);
    const tgt = components.find((c) => c.id === conn.targetComponentId);
    return (
      <DetailWrapper title={conn.name || `${src?.name ?? "?"} → ${tgt?.name ?? "?"}`} onClose={onClose}>
        <ConnectionEditor
          key={`${conn.id}:${conn.version ?? 1}`}
          conn={conn}
          connectionTypes={connectionTypes}
          components={components}
          diagrams={diagrams}
          onSelect={onSelect}
          onOpenDiagram={onOpenDiagram}
          onSave={async (patch) => {
            const result = await runOptimisticMutation(
              conn.version ?? 1,
              (version) => sidebarApi.updateConnection(conn.id, patch, version),
              async () => onStateChange(await sidebarApi.getAll()),
              chooseConflictResolution
            );
            if (!result.applied) return;
            onStateChange({ ...sidebarState, connections: connections.map((c) => (c.id === conn.id ? result.value : c)) });
            announceSaved(feedbackTarget("connection", conn.id));
            modelUndo.push(connectionUndoEntry(conn, result.value, `Änderung an der Verbindung ${src?.name ?? "?"} → ${tgt?.name ?? "?"}`));
          }}
        />
      </DetailWrapper>
    );
  }

  if (selection.kind === "diagrams") {
    return (
      <DetailWrapper title="Diagramme" onClose={onClose}>
        <p className="muted">Klicke auf ein Diagramm, um es zu öffnen.</p>
        <div className="sb-instance-list">
          {diagrams.map((d) => (
            <div key={d.id} className="sb-instance-row sb-diagram-row" onClick={() => onOpenDiagram(d.id)}>
              <strong>{d.name}</strong>
              <span className="muted">{d.componentIds.length} Komponenten · {d.connectionIds.length} Verbindungen</span>
            </div>
          ))}
          {diagrams.length === 0 && <p className="muted">Keine Diagramme vorhanden.</p>}
        </div>
      </DetailWrapper>
    );
  }

  if (selection.kind === "diagram") {
    const d = diagrams.find((x) => x.id === selection.id);
    if (!d) return null;
    return (
      <DetailWrapper title={d.name} onClose={onClose}>
        <DiagramMetaEditor
          key={`${d.id}:${d.version ?? 1}`}
          diagram={d}
          viewpoints={viewpoints}
          onSave={async (patch, acknowledgePlaceholder) => {
            const result = await runOptimisticMutation(
              d.version ?? 1,
              (version) => acknowledgePlaceholder
                ? sidebarApi.updateDiagram(d.id, patch, version, { acknowledgePlaceholder: true })
                : sidebarApi.updateDiagram(d.id, patch, version),
              async () => onStateChange(await sidebarApi.getAll()),
              chooseConflictResolution
            );
            if (!result.applied) return;
            onStateChange({ ...sidebarState, diagrams: diagrams.map((x) => (x.id === d.id ? result.value : x)) });
            announceSaved(feedbackTarget("diagram", d.id));
          }}
          onOpen={() => onOpenDiagram(d.id)}
        />
      </DetailWrapper>
    );
  }

  return null;
}

// ── Individuelle Key/Value-Eigenschaften (wiederverwendbar) ───────────────────

function CustomPropertiesSection({
  properties,
  reservedKeys,
  onChange
}: {
  properties: Record<string, string>;
  /** Schlüssel, die bereits über den Typ definiert sind und hier nicht doppelt auftauchen sollen. */
  reservedKeys: string[];
  onChange: (next: Record<string, string>) => void;
}) {
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");

  const customEntries = Object.entries(properties).filter(([k]) => !reservedKeys.includes(k));

  function addProperty() {
    const key = newKey.trim();
    if (!key || key in properties || reservedKeys.includes(key)) return;
    onChange({ ...properties, [key]: newValue });
    setNewKey("");
    setNewValue("");
  }

  function removeProperty(key: string) {
    const next = { ...properties };
    delete next[key];
    onChange(next);
  }

  return (
    <>
      <h3>Individuelle Eigenschaften</h3>
      {customEntries.length === 0 && (
        <p className="muted sb-custom-hint">Noch keine eigenen Eigenschaften. Füge unten Schlüssel und Wert hinzu.</p>
      )}
      {customEntries.map(([key, value]) => (
        <div key={key} className="sb-attr-row">
          <span>{key}</span>
          <input value={value} onChange={(e) => onChange({ ...properties, [key]: e.target.value })} />
          <button className="sb-icon-btn" title="Eigenschaft entfernen" onClick={() => removeProperty(key)}>
            <Trash2 size={13} />
          </button>
        </div>
      ))}
      <div className="sb-attr-row">
        <input
          placeholder="Schlüssel"
          value={newKey}
          onChange={(e) => setNewKey(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && addProperty()}
        />
        <input
          placeholder="Wert"
          value={newValue}
          onChange={(e) => setNewValue(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && addProperty()}
        />
        <button className="sb-add-prop-btn" title="Eigenschaft hinzufügen" onClick={addProperty} disabled={!newKey.trim()}>
          <Plus size={14} />
        </button>
      </div>
    </>
  );
}

// ── Verknüpfungs-Infos (Verbindungen / Diagramme) ─────────────────────────────

function LinkedConnections({
  compId,
  connections,
  connectionTypes,
  components,
  onSelect
}: {
  compId: string;
  connections: ConnectionInstance[];
  connectionTypes: ConnectionType[];
  components: ComponentInstance[];
  onSelect: (sel: SidebarSelection) => void;
}) {
  const related = connections.filter((c) => c.sourceComponentId === compId || c.targetComponentId === compId);

  return (
    <>
      <h3>Verbindungen <span className="sb-count-badge">{related.length}</span></h3>
      {related.length === 0 && <p className="muted sb-custom-hint">Keine Verbindungen zu anderen Komponenten.</p>}
      <div className="sb-link-list">
        {related.map((conn) => {
          const type = connectionTypes.find((t) => t.id === conn.connectionTypeId);
          const isOutgoing = conn.sourceComponentId === compId;
          const otherId = isOutgoing ? conn.targetComponentId : conn.sourceComponentId;
          const other = components.find((c) => c.id === otherId);
          return (
            <button key={conn.id} className="sb-link-row" onClick={() => onSelect({ kind: "connection", id: conn.id })}>
              <GitBranch size={13} style={{ color: type?.color ?? "#94a3b8" }} />
              <span className="sb-link-label">
                {isOutgoing ? "→" : "←"} <strong>{other?.name ?? "?"}</strong>
                <span className="muted"> · {type?.name ?? "?"}</span>
              </span>
              <ArrowRight size={12} className="sb-link-arrow" />
            </button>
          );
        })}
      </div>
    </>
  );
}

function LinkedDiagrams({
  diagrams,
  isIncluded,
  onOpenDiagram
}: {
  diagrams: Diagram[];
  isIncluded: (d: Diagram) => boolean;
  onOpenDiagram: (id: string) => void;
}) {
  const included = diagrams.filter(isIncluded);

  return (
    <>
      <h3>Verwendet in <span className="sb-count-badge">{included.length}</span></h3>
      {included.length === 0 && <p className="muted sb-custom-hint">In keinem Diagramm verwendet.</p>}
      <div className="sb-link-list">
        {included.map((d) => (
          <button key={d.id} className="sb-link-row" onClick={() => onOpenDiagram(d.id)} title="Diagramm öffnen">
            <LayoutDashboard size={13} />
            <span className="sb-link-label"><strong>{d.name}</strong></span>
            <ArrowRight size={12} className="sb-link-arrow" />
          </button>
        ))}
      </div>
    </>
  );
}

// ── ComponentTypeEditor ───────────────────────────────────────────────────────

function ComponentTypeEditor({
  ct,
  viewpoints,
  existingCategories,
  existingTypes,
  onOpenType,
  onSave
}: {
  ct: ComponentType;
  viewpoints: Viewpoint[];
  existingCategories: string[];
  existingTypes: ComponentType[];
  onOpenType: (id: string) => void;
  onSave: (p: Partial<ComponentType>, acknowledgeDuplicate: boolean) => Promise<void>;
}) {
  const [draft, setDraft] = useState(ct);
  // Follow changes made elsewhere (e.g. inline rename in the sidebar) as long as nothing was edited here.
  const [base, setBase] = useState(ct);
  if (ct !== base) {
    setBase(ct);
    if (JSON.stringify(draft) === JSON.stringify(base)) setDraft(ct);
  }
  const [newKey, setNewKey] = useState("");
  const dirty = JSON.stringify(draft) !== JSON.stringify(ct);
  const duplicates = findDuplicatesByName(existingTypes, draft.name, ct.id);

  function set<K extends keyof ComponentType>(key: K, val: ComponentType[K]) {
    setDraft((prev) => ({ ...prev, [key]: val }));
  }

  function addKey() {
    if (!newKey.trim() || draft.customPropertyKeys.includes(newKey.trim())) return;
    set("customPropertyKeys", [...draft.customPropertyKeys, newKey.trim()]);
    setNewKey("");
  }

  function removeKey(k: string) {
    set("customPropertyKeys", draft.customPropertyKeys.filter((x) => x !== k));
  }

  function toggleViewpoint(id: string) {
    const list = draft.allowedInViewpointIds ?? [];
    set("allowedInViewpointIds", list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  }

  // #110
  usePendingEdit(dirty ? {
    label: `dem Typ „${ct.name}“`,
    canSave: true,
    save: async () => {
      try {
        await onSave(draft, duplicates.length > 0);
        return true;
      } catch {
        return false;
      }
    }
  } : null);
  return (
    <div className="sb-form">
      <label>Name<input value={draft.name} onChange={(e) => set("name", e.target.value)} /></label>
      <DuplicateHint duplicates={duplicates} onOpen={onOpenType} note="Speichern behält beide Typen; das wird im Audit Log vermerkt. Besser: den vorhandenen Typ verwenden oder umbenennen." />
      <label>Layer
        <input value={draft.layer ?? ""} placeholder="Business, Application, Data, Technology" onChange={(e) => set("layer", e.target.value)} />
      </label>
      <label>Kategorie <span className="muted">(Unterordner in der Sidebar)</span>
        <input
          value={draft.category ?? ""}
          placeholder="Standard"
          list="sb-type-categories"
          onChange={(e) => set("category", e.target.value)}
        />
        <datalist id="sb-type-categories">
          {existingCategories.map((c) => <option key={c} value={c} />)}
        </datalist>
      </label>
      <label>Beschreibung<textarea value={draft.description} onChange={(e) => set("description", e.target.value)} /></label>
      <div className="sb-two-col">
        <label>Farbe<input type="color" value={draft.color} onChange={(e) => set("color", e.target.value)} /></label>
        <label>Form im Diagramm
          <select value={draft.shape ?? "box"} onChange={(e) => set("shape", e.target.value as ComponentShape)}>
            {COMPONENT_SHAPES.map((s) => (
              <option key={s.value} value={s.value}>{s.label}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="sb-icon-picker" role="radiogroup" aria-label="Icon des Typs">
        <span className="muted">Icon (Baum, Palette und Diagramm)</span>
        <div className="sb-icon-grid">
          {ICON_OPTIONS.map((option) => {
            const selected = (draft.icon || "box") === option.key;
            return (
              <button
                key={option.key}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`sb-icon-option${selected ? " is-selected" : ""}`}
                title={option.label}
                onClick={() => set("icon", option.key)}
              >
                <ComponentTypeIcon
                  icon={option.key}
                  typeName={option.key === "box" ? draft.name : option.label}
                  shape={draft.shape}
                  color={selected ? draft.color : undefined}
                  size={18}
                />
              </button>
            );
          })}
        </div>
      </div>
      <div className="sb-shape-preview-row">
        <span className={`shape-glyph shape-glyph--lg shape-glyph--${draft.shape ?? "box"}`} style={{ borderColor: draft.color }} />
        <span className="muted">So wird der Typ im Diagramm dargestellt.</span>
      </div>
      <h3>Eigenschafts-Schlüssel für diesen Typ</h3>
      <h3>Viewpoint-Zuordnung <span className="muted">(leer = alle)</span></h3>
      <label className="sb-check-row">
        <input type="checkbox" checked={Boolean(draft.isRequiredInViewpoint)} onChange={(e) => set("isRequiredInViewpoint", e.target.checked)} />
        Typ ist in passenden Viewpoints als Pflichtregel markierbar
      </label>
      <div className="sb-check-list">
        {viewpoints.map((vp) => (
          <label key={vp.id} className="sb-check-row">
            <input type="checkbox" checked={(draft.allowedInViewpointIds ?? []).includes(vp.id)} onChange={() => toggleViewpoint(vp.id)} />
            {vp.name}
          </label>
        ))}
      </div>
      <p className="muted sb-custom-hint">Diese Felder bekommt jede Komponente dieses Typs automatisch.</p>
      {draft.customPropertyKeys.map((k) => (
        <div key={k} className="sb-attr-row">
          <span>{k}</span>
          <button className="sb-icon-btn" onClick={() => removeKey(k)}><Trash2 size={13} /></button>
        </div>
      ))}
      <div className="sb-attr-row">
        <input placeholder="Neuer Schlüssel" value={newKey} onChange={(e) => setNewKey(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addKey()} />
        <button onClick={addKey}>Hinzufügen</button>
      </div>
      <SaveButton dirty={dirty} disabled={!dirty} onSave={() => onSave(draft, duplicates.length > 0)} />
    </div>
  );
}

// ── ConnectionTypeEditor ──────────────────────────────────────────────────────

function ConnectionTypeEditor({
  ct,
  componentTypes,
  viewpoints,
  existingCategories,
  existingTypes,
  onOpenType,
  onSave
}: {
  ct: ConnectionType;
  componentTypes: ComponentType[];
  viewpoints: Viewpoint[];
  existingCategories: string[];
  existingTypes: ConnectionType[];
  onOpenType: (id: string) => void;
  onSave: (p: Partial<ConnectionType>, acknowledgeDuplicate: boolean) => Promise<void>;
}) {
  const [draft, setDraft] = useState(ct);
  // Follow changes made elsewhere (e.g. inline rename in the sidebar) as long as nothing was edited here.
  const [base, setBase] = useState(ct);
  if (ct !== base) {
    setBase(ct);
    if (JSON.stringify(draft) === JSON.stringify(base)) setDraft(ct);
  }
  const dirty = JSON.stringify(draft) !== JSON.stringify(ct);
  const duplicates = findDuplicatesByName(existingTypes, draft.name, ct.id);

  function set<K extends keyof ConnectionType>(key: K, val: ConnectionType[K]) {
    setDraft((prev) => ({ ...prev, [key]: val }));
  }

  function toggleList(key: "allowedSourceTypeIds" | "allowedTargetTypeIds" | "requiredForSourceTypes" | "requiredForTargetTypes", id: string) {
    const list = draft[key];
    const safeList = list ?? [];
    set(key, safeList.includes(id) ? safeList.filter((x) => x !== id) : [...safeList, id]);
  }

  // #110
  usePendingEdit(dirty ? {
    label: `dem Verbindungstyp „${ct.name}“`,
    canSave: true,
    save: async () => {
      try {
        await onSave(draft, duplicates.length > 0);
        return true;
      } catch {
        return false;
      }
    }
  } : null);
  return (
    <div className="sb-form">
      <label>Name<input value={draft.name} onChange={(e) => set("name", e.target.value)} /></label>
      <DuplicateHint duplicates={duplicates} onOpen={onOpenType} note="Speichern behält beide Typen; das wird im Audit Log vermerkt. Besser: den vorhandenen Typ verwenden oder umbenennen." />
      <p className="muted sb-custom-hint">Allowed source/target combinations are managed via Connection Rules. The fields below are legacy compatibility fields.</p>
      <label>Kategorie <span className="muted">(Unterordner in der Sidebar)</span>
        <input
          value={draft.category ?? ""}
          placeholder="Standard"
          list="sb-conn-type-categories"
          onChange={(e) => set("category", e.target.value)}
        />
        <datalist id="sb-conn-type-categories">
          {existingCategories.map((c) => <option key={c} value={c} />)}
        </datalist>
      </label>
      <label>Beschreibung<textarea value={draft.description} onChange={(e) => set("description", e.target.value)} /></label>
      <div className="sb-two-col">
        <label>Farbe<input type="color" value={draft.color} onChange={(e) => set("color", e.target.value)} /></label>
        <label>Linienstil
          <select value={draft.lineStyle} onChange={(e) => set("lineStyle", e.target.value as ConnectionType["lineStyle"])}>
            <option value="solid">Durchgezogen</option>
            <option value="dashed">Gestrichelt</option>
            <option value="dotted">Gepunktet</option>
          </select>
        </label>
      </div>
      <label>Richtung / Bedeutung
        <input value={draft.directionDescription ?? ""} onChange={(e) => set("directionDescription", e.target.value)} placeholder="z. B. Application to business process" />
      </label>
      <h3>Erlaubte Quell-Typen <span className="muted">(leer = alle)</span></h3>
      <div className="sb-check-list">
        {componentTypes.map((t) => (
          <label key={t.id} className="sb-check-row">
            <input type="checkbox" checked={draft.allowedSourceTypeIds.includes(t.id)} onChange={() => toggleList("allowedSourceTypeIds", t.id)} />
            <span className="sb-color-dot" style={{ background: t.color }} />
            {t.name}
          </label>
        ))}
      </div>
      <h3>Erlaubte Ziel-Typen <span className="muted">(leer = alle)</span></h3>
      <div className="sb-check-list">
        {componentTypes.map((t) => (
          <label key={t.id} className="sb-check-row">
            <input type="checkbox" checked={draft.allowedTargetTypeIds.includes(t.id)} onChange={() => toggleList("allowedTargetTypeIds", t.id)} />
            <span className="sb-color-dot" style={{ background: t.color }} />
            {t.name}
          </label>
        ))}
      </div>
      <h3>Pflichtregeln für Quellen</h3>
      <p className="muted sb-custom-hint">Wenn ein Diagramm einen dieser Quelltypen enthält, kann diese Verbindung als Pflichtregel geprüft werden.</p>
      <div className="sb-check-list">
        {componentTypes.map((t) => (
          <label key={t.id} className="sb-check-row">
            <input type="checkbox" checked={(draft.requiredForSourceTypes ?? []).includes(t.id)} onChange={() => toggleList("requiredForSourceTypes", t.id)} />
            <span className="sb-color-dot" style={{ background: t.color }} />
            {t.name}
          </label>
        ))}
      </div>
      <h3>Pflichtregeln für Ziele</h3>
      <div className="sb-check-list">
        {componentTypes.map((t) => (
          <label key={t.id} className="sb-check-row">
            <input type="checkbox" checked={(draft.requiredForTargetTypes ?? []).includes(t.id)} onChange={() => toggleList("requiredForTargetTypes", t.id)} />
            <span className="sb-color-dot" style={{ background: t.color }} />
            {t.name}
          </label>
        ))}
      </div>
      {viewpoints.length > 0 && (
        <p className="muted sb-custom-hint">Viewpoint-Zuordnung wird im Viewpoint-Editor gepflegt.</p>
      )}
      <SaveButton dirty={dirty} disabled={!dirty} onSave={() => onSave(draft, duplicates.length > 0)} />
    </div>
  );
}

// ── ComponentEditor ───────────────────────────────────────────────────────────

function ConnectionRuleEditor({
  rule,
  componentTypes,
  connectionTypes,
  viewpoints,
  onSave
}: {
  rule: ConnectionRule;
  componentTypes: ComponentType[];
  connectionTypes: ConnectionType[];
  viewpoints: Viewpoint[];
  onSave: (p: Partial<ConnectionRule>) => Promise<void>;
}) {
  const [draft, setDraft] = useState(rule);
  const dirty = JSON.stringify(draft) !== JSON.stringify(rule);

  function set<K extends keyof ConnectionRule>(key: K, val: ConnectionRule[K]) {
    setDraft((prev) => ({ ...prev, [key]: val }));
  }

  function toggleViewpoint(id: string) {
    const list = draft.viewpointIds ?? [];
    set("viewpointIds", list.includes(id) ? list.filter((item) => item !== id) : [...list, id]);
  }

  // #110
  usePendingEdit(dirty ? {
    label: "dieser Connection Rule",
    canSave: true,
    save: async () => {
      try {
        await onSave(draft);
        return true;
      } catch {
        return false;
      }
    }
  } : null);
  return (
    <div className="sb-form">
      <label>Source Component Type
        <select value={draft.sourceComponentTypeId} onChange={(e) => set("sourceComponentTypeId", e.target.value)}>
          {componentTypes.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
        </select>
      </label>
      <label>Connection Type
        <select value={draft.connectionTypeId} onChange={(e) => set("connectionTypeId", e.target.value)}>
          {connectionTypes.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
        </select>
      </label>
      <label>Target Component Type
        <select value={draft.targetComponentTypeId} onChange={(e) => set("targetComponentTypeId", e.target.value)}>
          {componentTypes.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
        </select>
      </label>
      <div className="sb-two-col">
        <label className="sb-check-row">
          <input type="checkbox" checked={draft.allowed} onChange={(e) => set("allowed", e.target.checked)} />
          allowed
        </label>
        <label className="sb-check-row">
          <input type="checkbox" checked={draft.required} onChange={(e) => set("required", e.target.checked)} />
          required
        </label>
      </div>
      <label>Severity
        <select value={draft.severity} onChange={(e) => set("severity", e.target.value as ConnectionRule["severity"])}>
          <option value="error">error</option>
          <option value="warning">warning</option>
        </select>
      </label>
      <div className="sb-two-col">
        <label>Min occurrences<input type="number" min={0} value={draft.minOccurrences ?? ""} onChange={(e) => set("minOccurrences", e.target.value === "" ? undefined : Number(e.target.value))} /></label>
        <label>Max occurrences<input type="number" min={0} value={draft.maxOccurrences ?? ""} onChange={(e) => set("maxOccurrences", e.target.value === "" ? undefined : Number(e.target.value))} /></label>
      </div>
      <label>Description<textarea value={draft.description} onChange={(e) => set("description", e.target.value)} /></label>
      <label>Rationale<textarea value={draft.rationale} onChange={(e) => set("rationale", e.target.value)} /></label>
      <h3>Viewpoints <span className="muted">(leer = alle)</span></h3>
      <div className="sb-check-list">
        {viewpoints.map((viewpoint) => (
          <label key={viewpoint.id} className="sb-check-row">
            <input type="checkbox" checked={(draft.viewpointIds ?? []).includes(viewpoint.id)} onChange={() => toggleViewpoint(viewpoint.id)} />
            {viewpoint.name}
          </label>
        ))}
      </div>
      <SaveButton dirty={dirty} disabled={!dirty} onSave={() => onSave(draft)} />
    </div>
  );
}

function ViewpointEditor({
  viewpoint,
  componentTypes,
  connectionTypes,
  onSave
}: {
  viewpoint: Viewpoint;
  componentTypes: ComponentType[];
  connectionTypes: ConnectionType[];
  onSave: (p: Partial<Viewpoint>) => Promise<void>;
}) {
  const [draft, setDraft] = useState(viewpoint);
  const dirty = JSON.stringify(draft) !== JSON.stringify(viewpoint);

  function set<K extends keyof Viewpoint>(key: K, val: Viewpoint[K]) {
    setDraft((prev) => ({ ...prev, [key]: val }));
  }

  function toggleList(
    key: "allowedComponentTypeIds" | "allowedConnectionTypeIds" | "requiredComponentTypeIds" | "requiredConnectionTypeIds",
    id: string
  ) {
    const list = draft[key];
    set(key, list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  }

  // #110
  usePendingEdit(dirty ? {
    label: `dem Viewpoint „${viewpoint.name}“`,
    canSave: true,
    save: async () => {
      try {
        await onSave(draft);
        return true;
      } catch {
        return false;
      }
    }
  } : null);
  return (
    <div className="sb-form">
      <label>Name<input value={draft.name} onChange={(e) => set("name", e.target.value)} /></label>
      <label>Stakeholder-Rolle<input value={draft.stakeholderRole} onChange={(e) => set("stakeholderRole", e.target.value)} /></label>
      <label>Zweck<textarea value={draft.purpose} onChange={(e) => set("purpose", e.target.value)} /></label>
      <label>Beschreibung<textarea value={draft.description} onChange={(e) => set("description", e.target.value)} /></label>
      <label>Maximal sichtbare Layer
        <input
          type="number"
          min={1}
          value={draft.maxVisibleLayers ?? ""}
          onChange={(e) => set("maxVisibleLayers", e.target.value === "" ? undefined : Number(e.target.value))}
        />
      </label>
      <h3>Erlaubte Component Types</h3>
      <div className="sb-check-list">
        {componentTypes.map((type) => (
          <label key={type.id} className="sb-check-row">
            <input type="checkbox" checked={draft.allowedComponentTypeIds.includes(type.id)} onChange={() => toggleList("allowedComponentTypeIds", type.id)} />
            <span className="sb-color-dot" style={{ background: type.color }} />
            {type.name}
          </label>
        ))}
      </div>
      <h3>Pflicht-Component Types</h3>
      <div className="sb-check-list">
        {componentTypes.map((type) => (
          <label key={type.id} className="sb-check-row">
            <input type="checkbox" checked={draft.requiredComponentTypeIds.includes(type.id)} onChange={() => toggleList("requiredComponentTypeIds", type.id)} />
            <span className="sb-color-dot" style={{ background: type.color }} />
            {type.name}
          </label>
        ))}
      </div>
      <h3>Erlaubte Connection Types</h3>
      <div className="sb-check-list">
        {connectionTypes.map((type) => (
          <label key={type.id} className="sb-check-row">
            <input type="checkbox" checked={draft.allowedConnectionTypeIds.includes(type.id)} onChange={() => toggleList("allowedConnectionTypeIds", type.id)} />
            <span className="sb-color-dot" style={{ background: type.color }} />
            {type.name}
          </label>
        ))}
      </div>
      <h3>Pflicht-Connection Types</h3>
      <div className="sb-check-list">
        {connectionTypes.map((type) => (
          <label key={type.id} className="sb-check-row">
            <input type="checkbox" checked={draft.requiredConnectionTypeIds.includes(type.id)} onChange={() => toggleList("requiredConnectionTypeIds", type.id)} />
            <span className="sb-color-dot" style={{ background: type.color }} />
            {type.name}
          </label>
        ))}
      </div>
      <SaveButton dirty={dirty} disabled={!dirty} onSave={() => onSave(draft)} />
    </div>
  );
}

function ComponentReadOnly({
  comp,
  componentTypes,
  connections,
  connectionTypes,
  components,
  diagrams,
  onSelect,
  onOpenDiagram
}: {
  comp: ComponentInstance;
  componentTypes: ComponentType[];
  connections: ConnectionInstance[];
  connectionTypes: ConnectionType[];
  components: ComponentInstance[];
  diagrams: Diagram[];
  onSelect: (sel: SidebarSelection) => void;
  onOpenDiagram: (id: string) => void;
}) {
  const { canReadAudit } = useAccess();
  const selectedType = componentTypes.find((type) => type.id === comp.componentTypeId);
  const propertyKeys = [...new Set([...(selectedType?.customPropertyKeys ?? []), ...Object.keys(comp.properties)])];

  return (
    <div className="sb-readonly-view">
      <p className="muted">Leseansicht</p>
      <dl className="sb-readonly-fields">
        <div><dt>Typ</dt><dd>{selectedType?.name ?? "Unbekannter Typ"}</dd></div>
        <div><dt>Beschreibung</dt><dd>{comp.description || "Keine Beschreibung"}</dd></div>
      </dl>

      <h3>Eigenschaften</h3>
      {propertyKeys.length > 0 ? (
        <dl className="sb-readonly-fields">
          {propertyKeys.map((key) => <div key={key}><dt>{key}</dt><dd>{comp.properties[key] || "—"}</dd></div>)}
        </dl>
      ) : <p className="muted">Keine Eigenschaften hinterlegt.</p>}

      <LinkedConnections
        compId={comp.id}
        connections={connections}
        connectionTypes={connectionTypes}
        components={components}
        onSelect={onSelect}
      />

      <LinkedDiagrams
        diagrams={diagrams}
        isIncluded={(diagram) => diagram.componentIds.includes(comp.id)}
        onOpenDiagram={onOpenDiagram}
      />
      {canReadAudit && <ElementAuditHistory entityId={comp.id} entityType="component" />}
    </div>
  );
}

type ReadOnlyKind = "componentType" | "connectionType" | "connectionRule" | "viewpoint" | "connection" | "diagram";

const READ_ONLY_TITLES: Record<string, string> = {
  componentType: "Komponenten-Typ", connectionType: "Verbindungs-Typ", connectionRule: "Verbindungsregel",
  viewpoint: "Viewpoint", connection: "Beziehung", diagram: "Diagramm"
};

const LINE_STYLE_LABELS: Record<ConnectionType["lineStyle"], string> = { solid: "durchgezogen", dashed: "gestrichelt", dotted: "gepunktet" };

function ReadOnlyFields({ fields }: { fields: [label: string, value: React.ReactNode][] }) {
  return (
    <dl className="sb-readonly-fields">
      {fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value === "" || value == null ? "—" : value}</dd></div>)}
    </dl>
  );
}

/** Semantic read-only views: resolve referenced IDs to names and never show internal IDs or raw JSON. */
function ReadOnlyDetails({
  selection,
  sidebarState,
  onSelect,
  onOpenDiagram
}: {
  selection: { kind: ReadOnlyKind; id: string };
  sidebarState: SidebarState;
  onSelect: (sel: SidebarSelection) => void;
  onOpenDiagram: (id: string) => void;
}) {
  const { canReadAudit } = useAccess();
  const { componentTypes, connectionTypes, connectionRules, viewpoints, components, connections, diagrams } = sidebarState;
  const names = (items: { id: string; name: string }[], ids: string[] | undefined) =>
    ids?.length ? ids.map((id) => items.find((item) => item.id === id)?.name ?? "Unbekannt").join(", ") : "";
  const typeName = (id: string) => componentTypes.find((type) => type.id === id)?.name ?? "Unbekannter Typ";
  const yesNo = (value: boolean | undefined) => (value ? "Ja" : "Nein");
  let fields: [string, React.ReactNode][];
  let extra: React.ReactNode = null;

  if (selection.kind === "componentType") {
    const ct = componentTypes.find((item) => item.id === selection.id);
    if (!ct) return null;
    fields = [
      ["Beschreibung", ct.description],
      ["Kategorie", ct.category || "Standard"],
      ["Ebene", ct.layer],
      ["Form", COMPONENT_SHAPES.find((shape) => shape.value === (ct.shape ?? "box"))?.label ?? ct.shape],
      ["Farbe", <span className="sb-badge" style={{ background: ct.color }}>{ct.color}</span>],
      ["Eigenschaftsfelder", ct.customPropertyKeys.join(", ")],
      ["Abstrakt", yesNo(ct.isAbstract)],
      ["Stakeholder-relevant", yesNo(ct.isStakeholderRelevant)],
      ["Erlaubt in Viewpoints", names(viewpoints, ct.allowedInViewpointIds)]
    ];
  } else if (selection.kind === "connectionType") {
    const ct = connectionTypes.find((item) => item.id === selection.id);
    if (!ct) return null;
    fields = [
      ["Beschreibung", ct.description],
      ["Kategorie", ct.category || "Standard"],
      ["Linienstil", LINE_STYLE_LABELS[ct.lineStyle] ?? ct.lineStyle],
      ["Farbe", <span className="sb-badge" style={{ background: ct.color }}>{ct.color}</span>],
      ["Richtung", ct.directionDescription],
      ["Erlaubte Quell-Typen", names(componentTypes, ct.allowedSourceTypeIds)],
      ["Erlaubte Ziel-Typen", names(componentTypes, ct.allowedTargetTypeIds)]
    ];
  } else if (selection.kind === "connectionRule") {
    const rule = connectionRules.find((item) => item.id === selection.id);
    if (!rule) return null;
    fields = [
      ["Regel", `${typeName(rule.sourceComponentTypeId)} → ${connectionTypes.find((type) => type.id === rule.connectionTypeId)?.name ?? "?"} → ${typeName(rule.targetComponentTypeId)}`],
      ["Erlaubt", yesNo(rule.allowed)],
      ["Pflicht", yesNo(rule.required)],
      ["Schweregrad", rule.severity === "error" ? "Fehler" : "Warnung"],
      ["Beschreibung", rule.description],
      ["Begründung", rule.rationale],
      ["Gilt in Viewpoints", names(viewpoints, rule.viewpointIds) || "Alle"]
    ];
  } else if (selection.kind === "viewpoint") {
    const vp = viewpoints.find((item) => item.id === selection.id);
    if (!vp) return null;
    fields = [
      ["Beschreibung", vp.description],
      ["Stakeholder", vp.stakeholderRole],
      ["Zweck", vp.purpose],
      ["Erlaubte Komponenten-Typen", names(componentTypes, vp.allowedComponentTypeIds)],
      ["Erlaubte Verbindungs-Typen", names(connectionTypes, vp.allowedConnectionTypeIds)],
      ["Pflicht-Komponenten-Typen", names(componentTypes, vp.requiredComponentTypeIds)],
      ["Pflicht-Verbindungs-Typen", names(connectionTypes, vp.requiredConnectionTypeIds)]
    ];
  } else if (selection.kind === "connection") {
    const conn = connections.find((item) => item.id === selection.id);
    if (!conn) return null;
    const componentLink = (id: string) => {
      const comp = components.find((item) => item.id === id);
      return comp ? (
        <button className="sb-link-row" onClick={() => onSelect({ kind: "component", id })}>
          <span className="sb-link-label"><strong>{comp.name}</strong></span>
          <ArrowRight size={12} className="sb-link-arrow" />
        </button>
      ) : "Unbekannt";
    };
    fields = [
      ["Typ", connectionTypes.find((type) => type.id === conn.connectionTypeId)?.name ?? "Unbekannter Typ"],
      ["Von", componentLink(conn.sourceComponentId)],
      ["Nach", componentLink(conn.targetComponentId)],
      ["Beschreibung", conn.description]
    ];
    const properties = Object.entries(conn.properties ?? {});
    extra = <>
      <h3>Eigenschaften</h3>
      {properties.length > 0 ? <ReadOnlyFields fields={properties} /> : <p className="muted">Keine Eigenschaften hinterlegt.</p>}
      <LinkedDiagrams diagrams={diagrams} isIncluded={(diagram) => diagram.connectionIds.includes(conn.id)} onOpenDiagram={onOpenDiagram} />
      {canReadAudit && <ElementAuditHistory entityId={conn.id} entityType="connection" />}
    </>;
  } else {
    const diagram = diagrams.find((item) => item.id === selection.id);
    if (!diagram) return null;
    fields = [
      ["Beschreibung", diagram.description],
      ["Viewpoint", viewpoints.find((vp) => vp.id === diagram.viewpointId)?.name ?? "Kein Viewpoint"],
      ["Komponenten", diagram.componentIds.length],
      ["Beziehungen", diagram.connectionIds.length]
    ];
    extra = <button onClick={() => onOpenDiagram(diagram.id)}>Diagramm öffnen</button>;
  }

  return (
    <div className="sb-readonly-view">
      <p className="muted">Leseansicht</p>
      <ReadOnlyFields fields={fields} />
      {extra}
    </div>
  );
}

function ComponentEditor({
  comp,
  componentTypes,
  connections,
  connectionTypes,
  components,
  diagrams,
  onSelect,
  onOpenDiagram,
  typeChangeConflicts,
  onSave,
  onUseExisting
}: {
  comp: ComponentInstance;
  componentTypes: ComponentType[];
  connections: ConnectionInstance[];
  connectionTypes: ConnectionType[];
  components: ComponentInstance[];
  diagrams: Diagram[];
  onSelect: (sel: SidebarSelection) => void;
  onOpenDiagram: (id: string) => void;
  /** #111: connections the active metamodel would no longer allow with the given type. */
  typeChangeConflicts: (componentTypeId: string) => TypeChangeConflict[];
  onSave: (p: Partial<ComponentInstance>, acknowledgeDuplicate: boolean, acknowledgePlaceholder: boolean) => Promise<void>;
  onUseExisting: (existingId: string) => Promise<void>;
}) {
  const { canReadAudit, can } = useAccess();
  /** #152: Typwechsel nur zu Typen, die die Rolle bearbeiten darf. */
  const canChangeTo = (typeId: string) => can("component", "update", typeId);
  /** #157: Was aus einem Quellsystem (ServiceNow, Jira Assets) kommt, wird dort gepflegt (der Server lehnt Änderungen ebenfalls ab). */
  const source = sourceOf(comp.externalId);
  const sourceInfo = useIntegrationInfo(source?.kind);
  const cmdbLocked = !!source && !!sourceInfo?.configured;
  const [draft, setDraft] = useState(comp);
  const [saveError, setSaveError] = useState("");
  const dirty = JSON.stringify(draft) !== JSON.stringify(comp);
  // #108: name is required and checked at the field; #111: a type change must not break connections.
  const nameError = elementNameError(draft.name);
  // #113: a new placeholder name is allowed after a warning and a second click on „Speichern“.
  const placeholderHint = placeholderWarning(draft.name, comp.name);
  const placeholderStep = useSecondConfirmation(placeholderHint, draft.name);
  const legacyPlaceholder = !nameError && !placeholderHint && isPlaceholderName(draft.name);
  const conflicts = draft.componentTypeId !== comp.componentTypeId ? typeChangeConflicts(draft.componentTypeId) : [];
  const duplicates = findDuplicateComponents(components, draft, comp.id);
  const unused = diagramsUsingComponent(diagrams, comp.id).length === 0 && attachedConnections(connections, comp.id).length === 0;
  const typeName = (typeId: string) => componentTypes.find((type) => type.id === typeId)?.name ?? "unbekannter Typ";
  // Only for fresh, unused elements: a wrongly chosen type at creation is still easy to fix here.
  const sameNameOtherTypes = duplicates.length === 0 && unused
    ? findSameNameInOtherTypes(components, draft, comp.id).map((item) => ({ id: item.id, name: `${item.name} (${typeName(item.componentTypeId)})` }))
    : [];

  function set<K extends keyof ComponentInstance>(key: K, val: ComponentInstance[K]) {
    setDraft((prev) => ({ ...prev, [key]: val }));
  }

  async function save(): Promise<boolean> {
    if (nameError || conflicts.length > 0) return false;
    if (!placeholderStep.confirm()) return false;
    setSaveError("");
    try {
      await onSave(draft, duplicates.length > 0, placeholderHint !== null);
      return true;
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Speichern fehlgeschlagen.");
      return false;
    }
  }

  const selectedType = componentTypes.find((t) => t.id === draft.componentTypeId);
  const typeKeys = selectedType?.customPropertyKeys ?? [];
  const lockedKeys = cmdbLocked ? managedProperties(sourceInfo, typeKeys) : [];

  // #110: ungespeicherte Eingaben beim Auswahlwechsel nicht stillschweigend verlieren.
  usePendingEdit(dirty ? {
    label: `„${comp.name}“`,
    canSave: !nameError && conflicts.length === 0,
    blockedReason: nameError || (conflicts.length > 0 ? "Der neue Typ passt nicht zu bestehenden Verbindungen." : undefined),
    save
  } : null);
  return (
    <div className="sb-form">
      <label>Name
        <input
          value={draft.name}
          required
          readOnly={cmdbLocked}
          aria-invalid={nameError ? true : undefined}
          aria-describedby={nameError ? `name-error-${comp.id}` : placeholderHint ? `name-hint-${comp.id}` : undefined}
          onChange={(e) => set("name", e.target.value)}
        />
        {nameError && <span id={`name-error-${comp.id}`} className="sb-field-error" role="alert">{nameError}</span>}
        {placeholderHint && !placeholderStep.awaiting && <span id={`name-hint-${comp.id}`} className="sb-field-hint">{placeholderHint}</span>}
        {legacyPlaceholder && <span className="sb-field-hint">Das ist noch ein Platzhaltername. Bitte einen aussagekräftigen Namen vergeben.</span>}
      </label>
      {placeholderStep.awaiting && (
        <p id={`name-hint-${comp.id}`} className="sb-field-confirm" role="alert">
          {placeholderQuestion(draft.name)} Zum Bestätigen noch einmal auf „Ja, mit Platzhalter speichern“ klicken.
        </p>
      )}
      <label>Typ
        <select
          value={draft.componentTypeId}
          disabled={cmdbLocked}
          aria-invalid={conflicts.length > 0 ? true : undefined}
          aria-describedby={conflicts.length > 0 ? `type-conflicts-${comp.id}` : undefined}
          onChange={(e) => set("componentTypeId", e.target.value)}
        >
          {componentTypes.filter((t) => t.id === comp.componentTypeId || canChangeTo(t.id)).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </label>
      {conflicts.length > 0 && (
        <div id={`type-conflicts-${comp.id}`} className="sb-field-error-box" role="alert">
          <strong>
            {conflicts.length === 1
              ? `Mit dem Typ „${selectedType?.name ?? draft.componentTypeId}“ wäre diese Verbindung laut Metamodell nicht mehr erlaubt:`
              : `Mit dem Typ „${selectedType?.name ?? draft.componentTypeId}“ wären diese ${conflicts.length} Verbindungen laut Metamodell nicht mehr erlaubt:`}
          </strong>
          <ul>
            {conflicts.map((conflict) => (
              <li key={conflict.id}>
                <span className="sb-conflict-label">{conflict.label}</span>
                <span className="muted">{conflict.reason}</span>
              </li>
            ))}
          </ul>
          <p>Entferne oder ändere diese Verbindungen zuerst, oder behalte den bisherigen Typ.</p>
        </div>
      )}
      <DuplicateHint
        duplicates={duplicates}
        typeName={selectedType?.name}
        onOpen={(id) => onSelect({ kind: "component", id })}
        onUseExisting={unused ? onUseExisting : undefined}
        note={unused
          ? "„Vorhandenes Element verwenden“ verwirft dieses neue Element. Speichern behält beide; das wird im Audit Log vermerkt."
          : "Speichern behält beide Elemente; das wird im Audit Log vermerkt."}
      />
      <DuplicateHint
        duplicates={sameNameOtherTypes}
        title="Gleicher Name bei anderem Typ"
        intro="Ein Element mit diesem Namen gibt es bereits, aber mit anderem Typ:"
        onOpen={(id) => onSelect({ kind: "component", id })}
        onUseExisting={onUseExisting}
        note="Meintest du das vorhandene Element? „Vorhandenes Element verwenden“ verwirft dieses neue. Sonst bitte oben den richtigen Typ wählen."
      />
      <label>Externe ID (optional)<input value={draft.externalId ?? ""} maxLength={200} readOnly={cmdbLocked} onChange={(e) => set("externalId", e.target.value)} /></label>
      {source && (
        <SourceHint
          source={source}
          info={sourceInfo}
          externalId={comp.externalId}
          locked={cmdbLocked}
          fields={["Name", "Typ", "Beschreibung", ...lockedKeys]}
          free="Eigene Eigenschaften, Verbindungen und Diagramme pflegst du hier."
        />
      )}
      <label>Beschreibung<textarea value={draft.description} readOnly={cmdbLocked} onChange={(e) => set("description", e.target.value)} /></label>

      {typeKeys.length > 0 && (
        <>
          <h3>Typ-Eigenschaften <span className="muted">({selectedType?.name})</span></h3>
          {typeKeys.map((k) => (
            <label key={k}>
              <span>{k}{lockedKeys.includes(k) && <span className="source-badge source-badge--inline" title={`Wird aus ${source?.label} übernommen`}>{source?.label}</span>}</span>
              <input value={draft.properties[k] ?? ""} readOnly={lockedKeys.includes(k)} onChange={(e) => set("properties", { ...draft.properties, [k]: e.target.value })} />
            </label>
          ))}
        </>
      )}

      <CustomPropertiesSection
        properties={draft.properties}
        reservedKeys={typeKeys}
        onChange={(next) => set("properties", next)}
      />

      <SaveButton dirty={dirty} disabled={!dirty || !!nameError || conflicts.length > 0} onSave={save}>
        {placeholderStep.awaiting ? "Ja, mit Platzhalter speichern" : "Speichern"}
      </SaveButton>
      {saveError && <p className="sb-error" role="alert">{saveError}</p>}

      <LinkedConnections
        compId={comp.id}
        connections={connections}
        connectionTypes={connectionTypes}
        components={components}
        onSelect={onSelect}
      />

      <LinkedDiagrams
        diagrams={diagrams}
        isIncluded={(d) => d.componentIds.includes(comp.id)}
        onOpenDiagram={onOpenDiagram}
      />
      {canReadAudit && <ElementAuditHistory entityId={comp.id} entityType="component" />}
    </div>
  );
}

/** #157: Herkunft aus der CMDB, was dort gepflegt wird, und Sprung zum Datensatz im Quellsystem. */
function SourceHint({ source, info, externalId, locked, fields, free }: {
  source: ProviderMeta;
  info: ServiceNowConfig | null;
  externalId: string | undefined;
  locked: boolean;
  fields: string[];
  free: string;
}) {
  const link = sourceLink(info?.instanceUrl, externalId);
  return (
    <div className="source-hint" role="note">
      <p>
        <span className="source-badge">{source.label}</span>{" "}
        {locked
          ? <>Stammt aus der CMDB und wird dort gepflegt: <strong>{fields.join(", ")}</strong>. {free}</>
          : <>Stammt aus der CMDB. Die Schnittstelle ist derzeit nicht eingerichtet, daher ist alles frei bearbeitbar.</>}
      </p>
      {link && (
        <a className="source-link" href={link} target="_blank" rel="noopener noreferrer">
          <ExternalLink size={12} aria-hidden="true" /> In {source.label} öffnen
        </a>
      )}
    </div>
  );
}

// ── ConnectionEditor ──────────────────────────────────────────────────────────

function ConnectionEditor({
  conn,
  connectionTypes,
  components,
  diagrams,
  onSelect,
  onOpenDiagram,
  onSave
}: {
  conn: ConnectionInstance;
  connectionTypes: ConnectionType[];
  components: ComponentInstance[];
  diagrams: Diagram[];
  onSelect: (sel: SidebarSelection) => void;
  onOpenDiagram: (id: string) => void;
  onSave: (p: Partial<ConnectionInstance>) => Promise<void>;
}) {
  const { canReadAudit, can } = useAccess();
  /** #152: Typwechsel nur zu Typen, die die Rolle bearbeiten darf. */
  const canChangeTo = (typeId: string) => can("connection", "update", typeId);
  const source = sourceOf(conn.externalId);
  const sourceInfo = useIntegrationInfo(source?.kind);
  const cmdbLocked = !!source && !!sourceInfo?.configured;
  const [draft, setDraft] = useState<ConnectionInstance>({ ...conn, properties: conn.properties ?? {} });
  const [saveError, setSaveError] = useState("");
  const dirty = JSON.stringify(draft) !== JSON.stringify({ ...conn, properties: conn.properties ?? {} });

  function set<K extends keyof ConnectionInstance>(key: K, val: ConnectionInstance[K]) {
    setDraft((prev) => ({ ...prev, [key]: val }));
  }

  async function save(): Promise<boolean> {
    setSaveError("");
    try {
      await onSave(draft);
      return true;
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Speichern fehlgeschlagen.");
      return false;
    }
  }

  // #110
  usePendingEdit(dirty ? { label: `der Verbindung „${conn.name || `${components.find((c) => c.id === conn.sourceComponentId)?.name ?? "?"} → ${components.find((c) => c.id === conn.targetComponentId)?.name ?? "?"}`}“`, canSave: true, save } : null);
  return (
    <div className="sb-form">
      <label>Name (optional)<input value={draft.name} onChange={(e) => set("name", e.target.value)} /></label>
      <label>Verbindungs-Typ
        <select value={draft.connectionTypeId} disabled={cmdbLocked} onChange={(e) => set("connectionTypeId", e.target.value)}>
          {connectionTypes.filter((t) => t.id === conn.connectionTypeId || canChangeTo(t.id)).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </label>
      <label>Quelle
        <div className="sb-endpoint-row">
          <select value={draft.sourceComponentId} disabled={cmdbLocked} onChange={(e) => set("sourceComponentId", e.target.value)}>
            {components.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <button
            className="sb-jump-btn"
            title="Zur Quell-Komponente springen"
            onClick={() => onSelect({ kind: "component", id: draft.sourceComponentId })}
          >
            <ArrowRight size={13} />
          </button>
        </div>
      </label>
      <label>Ziel
        <div className="sb-endpoint-row">
          <select value={draft.targetComponentId} disabled={cmdbLocked} onChange={(e) => set("targetComponentId", e.target.value)}>
            {components.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <button
            className="sb-jump-btn"
            title="Zur Ziel-Komponente springen"
            onClick={() => onSelect({ kind: "component", id: draft.targetComponentId })}
          >
            <ArrowRight size={13} />
          </button>
        </div>
      </label>
      <label>Externe ID (optional)<input value={draft.externalId ?? ""} maxLength={200} readOnly={cmdbLocked} onChange={(e) => set("externalId", e.target.value)} /></label>
      {source && (
        <SourceHint
          source={source}
          info={sourceInfo}
          externalId={conn.externalId}
          locked={cmdbLocked}
          fields={["Typ", "Quelle", "Ziel"]}
          free="Name und Beschreibung pflegst du hier."
        />
      )}
      <label>Beschreibung<textarea value={draft.description} onChange={(e) => set("description", e.target.value)} /></label>

      <CustomPropertiesSection
        properties={draft.properties ?? {}}
        reservedKeys={[]}
        onChange={(next) => set("properties", next)}
      />

      <SaveButton dirty={dirty} disabled={!dirty} onSave={save} />
      {saveError && <p className="sb-error" role="alert">{saveError}</p>}

      <LinkedDiagrams
        diagrams={diagrams}
        isIncluded={(d) => d.connectionIds.includes(conn.id)}
        onOpenDiagram={onOpenDiagram}
      />
      {canReadAudit && <ElementAuditHistory entityId={conn.id} entityType="connection" />}
    </div>
  );
}

// ── DiagramMetaEditor ─────────────────────────────────────────────────────────

function DiagramMetaEditor({
  diagram,
  viewpoints,
  onSave,
  onOpen
}: {
  diagram: Diagram;
  viewpoints: Viewpoint[];
  onSave: (p: Partial<Diagram>, acknowledgePlaceholder: boolean) => Promise<void>;
  onOpen: () => void;
}) {
  const [draft, setDraft] = useState(diagram);
  const [saveError, setSaveError] = useState("");
  const dirty = JSON.stringify(draft) !== JSON.stringify(diagram);
  // #113: diagrams follow the same name rule as components.
  const nameError = elementNameError(draft.name);
  const placeholderHint = placeholderWarning(draft.name, diagram.name);
  const placeholderStep = useSecondConfirmation(placeholderHint, draft.name);

  async function save(): Promise<boolean> {
    if (nameError) return false;
    if (!placeholderStep.confirm()) return false;
    setSaveError("");
    try {
      await onSave(draft, placeholderHint !== null);
      return true;
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Speichern fehlgeschlagen.");
      return false;
    }
  }

  // #110
  usePendingEdit(dirty ? { label: `dem Diagramm „${diagram.name}“`, canSave: !nameError, blockedReason: nameError || undefined, save } : null);
  return (
    <div className="sb-form">
      <label>Name
        <input
          value={draft.name}
          required
          aria-invalid={nameError ? true : undefined}
          aria-describedby={nameError ? `name-error-${diagram.id}` : placeholderHint ? `name-hint-${diagram.id}` : undefined}
          onChange={(e) => setDraft((p) => ({ ...p, name: e.target.value }))}
        />
        {nameError && <span id={`name-error-${diagram.id}`} className="sb-field-error" role="alert">{nameError}</span>}
        {placeholderHint && !placeholderStep.awaiting && <span id={`name-hint-${diagram.id}`} className="sb-field-hint">{placeholderHint}</span>}
      </label>
      {placeholderStep.awaiting && (
        <p id={`name-hint-${diagram.id}`} className="sb-field-confirm" role="alert">
          {placeholderQuestion(draft.name)} Zum Bestätigen noch einmal auf „Ja, mit Platzhalter speichern“ klicken.
        </p>
      )}
      <label>Viewpoint
        <select value={draft.viewpointId ?? ""} onChange={(e) => setDraft((p) => ({ ...p, viewpointId: e.target.value || undefined }))}>
          <option value="">Kein Viewpoint</option>
          {viewpoints.map((vp) => <option key={vp.id} value={vp.id}>{vp.name}</option>)}
        </select>
      </label>
      <label>Beschreibung<textarea value={draft.description} onChange={(e) => setDraft((p) => ({ ...p, description: e.target.value }))} /></label>
      <p className="muted">{diagram.componentIds.length} Komponenten · {diagram.connectionIds.length} Verbindungen</p>
      <SaveButton dirty={dirty} disabled={!dirty || !!nameError} onSave={save}>
        {placeholderStep.awaiting ? "Ja, mit Platzhalter speichern" : "Speichern"}
      </SaveButton>
      {saveError && <p className="sb-error" role="alert">{saveError}</p>}
      <button className="sb-open-btn" onClick={onOpen}>Diagramm öffnen →</button>
    </div>
  );
}
