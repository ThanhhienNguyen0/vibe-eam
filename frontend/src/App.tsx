import ResizablePanel from "./ResizablePanel";
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Eye, GitBranch, Info, LayoutDashboard, LogOut, Plug, Plus, ScrollText, Table2, Undo2, X } from "lucide-react";
import {
  absoluteLink,
  buildDeepLinkPath,
  linkPlace,
  filterIdFromView,
  parseDeepLink,
  resolveDeepLink,
  viewParam,
  type DeepLink,
  type FocusTarget
} from "./deepLink";
import Sidebar, { type SidebarSelection } from "./Sidebar/Sidebar";
import { selectionAfterContextChange } from "./panelSelection";
import SidebarPanels from "./Sidebar/SidebarPanels";
import DiagramEditor from "./DiagramEditor";
import { findDuplicatesByName, removeComponentFromState } from "./Sidebar/repositoryReferences";
import CreateElementDialog from "./Sidebar/CreateElementDialog";
import MetamodelView from "./MetamodelView";
import { sidebarApi } from "./Sidebar/sidebarApi";
import type { SidebarState } from "./Sidebar/sidebarTypes";
import { API_ROOT, ApiError, apiRequest, authApi, clearAuthToken, setPreviewMode, type AuthUser } from "./authApi";
import { AccessContext, canOpenArea, displayRoleName, isRole, ROLE_DESCRIPTIONS, useAccess } from "./access";
import UserManagement from "./UserManagement";
import CatalogView from "./CatalogView";
import AuditLogView from "./AuditLogView";
import { IntegrationsArea } from "./IntegrationsView";
import { refreshIntegrationInfo, resetIntegrationInfo, useIntegrationInfo } from "./integrationApi";
import { SaveFailureBanner, useSaveStatus, useWarnBeforeLeavingUnsaved } from "./SaveStatus";
import { saveTracker } from "./saveTracker";
import { forgetSessionOwnership } from "./ownership";
import { useUnsavedGuard } from "./unsavedChanges";
import { modelUndo, useNextUndo } from "./modelUndo";
import { isUndoShortcut, undoMessage, UNDO_SHORTCUT } from "./undoStack";
import { isTextEntryTarget } from "./diagramSelection";

export default function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [authError, setAuthError] = useState("");
  /** #155: „Ansicht als …“ – die Oberfläche zeigt Rechte und Sicht dieser Person, nur lesend. */
  const [preview, setPreview] = useState<AuthUser | null>(null);

  useEffect(() => {
    // #117: unsaved writes of this login must never be re-sent under another login.
    const unauthorized = () => { saveTracker.reset(); forgetSessionOwnership(); clearAuthToken(); setUser(null); setCheckingAuth(false); };
    window.addEventListener("eam:unauthorized", unauthorized);
    // #131: altes Token aus dem localStorage entfernen; die Sitzung prüft der Server anhand des Cookies.
    clearAuthToken();
    authApi.me()
      .then(setUser)
      .catch((e) => { if (!(e instanceof ApiError && e.status === 401)) setAuthError(e.message); })
      .finally(() => setCheckingAuth(false));
    return () => window.removeEventListener("eam:unauthorized", unauthorized);
  }, []);

  function refreshUser() {
    void authApi.me().then((current) => { setUser(current); setAuthError(""); }).catch((e) => setAuthError(e.message));
  }

  const loggedInRef = useRef(false);
  loggedInRef.current = user !== null;
  useEffect(() => {
    const refresh = () => { if (loggedInRef.current) refreshUser(); };
    window.addEventListener("focus", refresh);
    window.addEventListener("eam:forbidden", refresh);
    return () => { window.removeEventListener("focus", refresh); window.removeEventListener("eam:forbidden", refresh); };
  }, []);

  if (checkingAuth) return <div className="auth-shell"><div className="auth-card">Anmeldung wird geprüft …</div></div>;
  if (!user && authError) return <div className="auth-shell"><div className="auth-card" role="alert">{authError}<button onClick={refreshUser}>Erneut prüfen</button><button onClick={() => { void authApi.logout().catch(() => undefined); setAuthError(""); }}>Abmelden</button></div></div>;
  if (!user) return <AuthScreen onAuthenticated={(result) => {
    // Nach einer Anmeldung über das Formular stammt die Adresse womöglich noch von jemand anderem
    // (z. B. Admin war zuletzt in der Nutzerverwaltung) – dann ohne Rechte-Meldung zur Startseite.
    const link = parseDeepLink(window.location.pathname, window.location.search);
    if (link.kind === "area" && !canOpenArea(result.user, link.area)) window.history.replaceState(null, "", "/");
    setUser(result.user);
  }} />;

  async function startPreview(target: AuthUser): Promise<void> {
    const result = await apiRequest<{ user: AuthUser; ownedIds: string[] }>(`${API_ROOT}/users/${encodeURIComponent(target.id)}/preview`, { method: "POST" });
    setPreviewMode({ userId: result.user.id, ownedIds: result.ownedIds });
    modelUndo.clear();
    forgetSessionOwnership();
    window.history.replaceState(null, "", "/");
    setPreview(result.user);
  }

  function stopPreview() {
    setPreviewMode(null);
    modelUndo.clear();
    forgetSessionOwnership();
    window.history.replaceState(null, "", "/users");
    setPreview(null);
  }

  async function logout() {
    setPreviewMode(null);
    setPreview(null);
    try { await authApi.logout(); } catch { /* Stateless logout remains local even if the request fails. */ }
    // Die nächste Person beginnt auf der Startseite, nicht im Bereich der vorherigen Sitzung.
    window.history.replaceState(null, "", "/");
    saveTracker.reset();
    forgetSessionOwnership();
    clearAuthToken();
    setUser(null);
  }

  // #152: Bei geänderter Rolle oder geänderten Rechten wird der Arbeitsbereich neu aufgebaut.
  // #155: In „Ansicht als …“ gelten Rolle und Rechte der angesehenen Person.
  const shown = preview ?? user;
  return <AccessContext.Provider value={shown}>
    {preview && <PreviewBanner person={preview} onStop={stopPreview} />}
    <EamWorkspace
      key={`${preview ? `preview:${preview.id}` : "self"}|${shown.role}|${shown.permissions.join(",")}`}
      user={shown}
      currentUserId={user.id}
      onLogout={logout}
      onRoleChanged={refreshUser}
      onPreview={startPreview}
    />
  </AccessContext.Provider>;
}

/** #155: Hinweis, solange „Ansicht als …“ läuft – mit Ausstieg. */
function PreviewBanner({ person, onStop }: { person: AuthUser; onStop: () => void }) {
  return (
    <div className="preview-banner" role="status">
      <Eye size={16} aria-hidden="true" />
      <span>
        <strong>Ansicht als {person.name ?? person.email}</strong> · Rolle „{displayRoleName(person)}“ · nur lesend, es wird nichts gespeichert
      </span>
      <button type="button" onClick={onStop}>Ansicht beenden</button>
    </div>
  );
}

export function EamWorkspace({ user, onLogout, onRoleChanged, onPreview, currentUserId }: {
  user: AuthUser;
  onLogout: () => void;
  onRoleChanged: () => void;
  /** #155: „Ansicht als …“ starten (nur für Nutzerverwaltung). */
  onPreview?: (target: AuthUser) => Promise<void>;
  currentUserId?: string;
}) {
  const { canWrite, canManageMetamodel, canManageUsers, canReadAudit, canOpenIntegrations } = useAccess();
  const [sidebarState, setSidebarState] = useState<SidebarState>({
    metamodel: {
      id: "",
      name: "",
      description: "",
      version: "",
      isActive: true,
      createdAt: "",
      updatedAt: ""
    },
    componentTypes: [],
    connectionTypes: [],
    connectionRules: [],
    viewpointRules: [],
    validationRules: [],
    components: [],
    connections: [],
    diagrams: [],
    viewpoints: [],
    catalogs: []
  });
  const [sidebarSelection, setSidebarSelection] = useState<SidebarSelection | null>(null);
  const selectionRef = useRef(sidebarSelection);
  selectionRef.current = sidebarSelection;
  /** #110: zählt hoch, wenn ein Auswahlwechsel abgebrochen wurde – der Editor zeigt dann wieder das Panel-Element. */
  const [selectionResync, setSelectionResync] = useState(0);
  const guardUnsaved = useUnsavedGuard();
  /**
   * #110: Auswahl wechseln, aber ungespeicherte Eingaben im Detail-Panel nicht stillschweigend verwerfen.
   * `alongside` (z. B. Diagramm öffnen) läuft nur mit, wenn der Wechsel tatsächlich stattfindet.
   */
  const changeSelection = useCallback((next: SidebarSelection | null, alongside?: () => void) => {
    const current = selectionRef.current;
    const same = current === next || (!!current && !!next && current.kind === next.kind &&
      ("id" in current ? current.id : null) === ("id" in next ? next.id : null));
    const apply = () => {
      alongside?.();
      setSidebarSelection(next);
    };
    if (same) {
      // Auswahl bleibt – ungespeicherte Entwürfe auf einer Seite (z. B. Rollen-Editor) trotzdem abfragen.
      void guardUnsaved(apply, { pageOnly: true });
      return;
    }
    void guardUnsaved(apply).then((changed) => {
      if (!changed) setSelectionResync((count) => count + 1);
    });
  }, [guardUnsaved]);
  const [activeDiagramId, setActiveDiagramId] = useState<string | null>(null);
  const [activeCatalogId, setActiveCatalogId] = useState<string | null>(null);
  const [workspaceView, setWorkspaceView] = useState<"diagrams" | "catalogs" | "metamodel" | "users" | "audit" | "integrations">("diagrams");
  const [creatingDiagram, setCreatingDiagram] = useState(false);
  const [error, setError] = useState("");
  const saveStatus = useSaveStatus();
  useWarnBeforeLeavingUnsaved(saveStatus);

  const activeDiagram = sidebarState.diagrams.find((d) => d.id === activeDiagramId) ?? null;
  // #116: Schritte im Diagramm gehören zum offenen Diagramm – beim Wechseln oder Schließen werden sie verworfen.
  // Ordner und Element-Änderungen bleiben rückgängig machbar.
  useEffect(() => {
    modelUndo.forgetMatching((target) => target.startsWith("diagram:"));
  }, [activeDiagramId]);
  useEffect(() => () => modelUndo.clear(), []);

  /* ── #116: Rückgängig (Diagramm, Detail-Panel und Ordner im Navigationsbaum) ── */
  const nextUndo = useNextUndo();
  const [undoNotice, setUndoNotice] = useState<{ text: string; tone: "default" | "danger"; key: number } | null>(null);
  const runUndo = useCallback(async () => {
    if (!canWrite) return;
    const outcome = await modelUndo.undo((update) => setSidebarState(update));
    // Ein Konflikt ist gewollt abgefangen (nichts wird überschrieben) und wird hier erklärt –
    // die allgemeine „Speichern fehlgeschlagen … überschreiben“-Meldung würde in die Irre führen.
    if (outcome.status === "conflict") saveTracker.dismiss();
    const message = undoMessage(outcome);
    if (message) setUndoNotice({ ...message, key: Date.now() });
  }, [canWrite]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isUndoShortcut(event) || event.defaultPrevented) return;
      // In Textfeldern gilt das Rückgängig des Browsers; in Dialogen passiert nichts.
      if (isTextEntryTarget(event.target) || document.querySelector('[role="alertdialog"], [role="dialog"]')) return;
      event.preventDefault();
      if (!event.repeat) void runUndo();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [runUndo]);
  useEffect(() => {
    if (!undoNotice) return;
    const timer = window.setTimeout(() => setUndoNotice(null), undoNotice.tone === "danger" ? 9000 : 5000);
    return () => window.clearTimeout(timer);
  }, [undoNotice]);
  const activeCatalog = sidebarState.catalogs.find((c) => c.id === activeCatalogId) ?? null;

  /* ── REQ-12: Deep Links ──────────────────────────────────────────────────── */
  const [loaded, setLoaded] = useState(false);
  /** Erst nach dem Auswerten des Start-Links wird die Adresszeile synchronisiert (sonst würde sie überschrieben). */
  const [linkReady, setLinkReady] = useState(false);
  /** Hat die Person schon selbst navigiert, bevor die Daten da waren? Dann gewinnt ihr Klick, nicht der Start-Link. */
  const navigatedBeforeLoadRef = useRef(false);
  /** Aktueller Ansichtsfilter im offenen Diagramm („“ = Alle Inhalte), gemeldet vom Editor. */
  const [currentFilterId, setCurrentFilterId] = useState("");
  const [focusRequest, setFocusRequest] = useState<{ target: FocusTarget; nonce: number } | null>(null);
  const [viewRequest, setViewRequest] = useState<{ filterId: string; nonce: number } | null>(null);
  const [linkMessage, setLinkMessage] = useState<{ kind: "error" | "notice"; text: string } | null>(null);
  const stateRef = useRef(sidebarState);
  stateRef.current = sidebarState;

  useEffect(() => {
    sidebarApi.getAll()
      .then((state) => { setSidebarState(state); setLoaded(true); })
      .catch((e) => setError(e instanceof Error ? e.message : "Daten konnten nicht geladen werden."));
  }, []);

  /** #117: after discarding unsaved changes, show what the server actually stored. */
  const reloadStoredState = useCallback(() => {
    sidebarApi.getAll()
      .then((state) => { setSidebarState(state); setError(""); })
      .catch((e) => setError(e instanceof Error ? e.message : "Daten konnten nicht geladen werden."));
  }, []);

  /** #157: nach einem ServiceNow-Abgleich das Modell neu laden (Fehler zeigt die Integrationsseite selbst). */
  const reloadAfterIntegration = useCallback(async () => {
    setSidebarState(await sidebarApi.getAll());
    await refreshIntegrationInfo();
  }, []);
  // Stand der Schnittstelle je angemeldeter Person (Schreibschutz im Detail-Panel, Hinweis am Reiter).
  useEffect(() => {
    void refreshIntegrationInfo();
    return () => resetIntegrationInfo();
  }, [currentUserId, user.id]);
  const serviceNow = useIntegrationInfo("servicenow");
  const jiraAssets = useIntegrationInfo("jira-assets");
  const restCmdb = useIntegrationInfo("rest");
  const integrationFailed = [serviceNow, jiraAssets, restCmdb].some((info) => !!info?.lastSyncSummary?.error || (info?.mappingIssues ?? []).length > 0);

  /** Öffnet, was ein Link beschreibt – oder erklärt verständlich, warum das nicht geht. */
  const applyLink = useCallback((link: DeepLink) => {
    const state = stateRef.current;
    const result = resolveDeepLink(link, state);
    const nonce = Date.now();
    setActiveCatalogId(null);
    setWorkspaceView("diagrams");
    if (result.error) {
      setActiveDiagramId(null);
      setSidebarSelection(null);
      setFocusRequest(null);
      setViewRequest(null);
      setLinkMessage({ kind: "error", text: `${result.error} Du siehst jetzt die Diagrammübersicht.` });
      // Den kaputten Link nicht in der Adresszeile stehen lassen.
      window.history.replaceState(null, "", "/");
      return;
    }
    // #115: Hauptbereich oder Katalog aus der Adresse – nur, wenn die Rolle ihn sehen darf.
    if (result.area || result.catalogId) {
      setActiveDiagramId(null);
      setFocusRequest(null);
      setViewRequest(null);
      setSidebarSelection(null);
      const allowed = !!result.catalogId || (!!result.area && canOpenArea(user, result.area));
      if (!allowed) {
        setLinkMessage({ kind: "error", text: "Für diesen Bereich fehlen dir die Rechte. Du siehst jetzt die Diagrammübersicht." });
        window.history.replaceState(null, "", "/");
        return;
      }
      setLinkMessage(null);
      if (result.catalogId) setActiveCatalogId(result.catalogId);
      else if (result.area) setWorkspaceView(result.area);
      return;
    }
    setLinkMessage(result.notice ? { kind: "notice", text: result.notice } : null);
    const selection = result.focus ? { kind: result.focus.kind, id: result.focus.id } as SidebarSelection : null;
    if (result.diagramId) {
      const diagram = state.diagrams.find((d) => d.id === result.diagramId);
      const filterId = filterIdFromView(result.viewId, diagram?.viewpointId);
      setActiveDiagramId(result.diagramId);
      setCurrentFilterId(filterId);
      setViewRequest({ filterId, nonce });
      setFocusRequest(result.focus ? { target: result.focus, nonce } : null);
    } else {
      setActiveDiagramId(null);
      setFocusRequest(null);
      setViewRequest(null);
    }
    setSidebarSelection(selection);
  }, [user]);

  // Start-Link auswerten, sobald die Daten da sind (auch nach dem Login: die Adresse bleibt erhalten).
  useEffect(() => {
    if (!loaded || linkReady) return;
    if (!navigatedBeforeLoadRef.current) applyLink(parseDeepLink(window.location.pathname, window.location.search));
    setLinkReady(true);
  }, [applyLink, linkReady, loaded]);

  // Zurück/Vorwärts im Browser führt wieder an die vorherige Stelle – #110: ungespeicherte Eingaben im
  // Detail-Panel werden vorher abgefragt. Bei „Abbrechen“ zeigt die Adresse wieder auf die bisherige Stelle.
  const shownPathRef = useRef(window.location.pathname + window.location.search);
  useEffect(() => {
    const onPop = () => {
      const target = window.location.pathname + window.location.search;
      void guardUnsaved(() => applyLink(parseDeepLink(window.location.pathname, window.location.search))).then((moved) => {
        if (moved) shownPathRef.current = target;
        else window.history.pushState(null, "", shownPathRef.current);
      });
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [applyLink, guardUnsaved]);

  const isInDiagram = (diagramId: string | null, selection: SidebarSelection | null): selection is { kind: "component" | "connection"; id: string } => {
    const diagram = sidebarState.diagrams.find((d) => d.id === diagramId);
    if (!diagram || !selection) return false;
    if (selection.kind === "component") return diagram.componentIds.includes(selection.id);
    if (selection.kind === "connection") return diagram.connectionIds.includes(selection.id);
    return false;
  };

  /** Was gerade zu sehen ist, als Link – Grundlage für Adresszeile und „Link kopieren“. */
  function currentLink(): DeepLink {
    if (activeDiagram) {
      return {
        kind: "diagram",
        diagramId: activeDiagram.id,
        viewId: viewParam(currentFilterId, activeDiagram.viewpointId),
        ...(isInDiagram(activeDiagram.id, sidebarSelection) ? { selectId: sidebarSelection.id } : {})
      };
    }
    // #115: Kataloge und alle Hauptbereiche haben eine eigene Adresse.
    if (activeCatalog) return { kind: "catalog", id: activeCatalog.id };
    if (workspaceView !== "diagrams") return { kind: "area", area: workspaceView };
    if (sidebarSelection?.kind === "component" || sidebarSelection?.kind === "connection") {
      return { kind: sidebarSelection.kind, id: sidebarSelection.id };
    }
    return { kind: "home" };
  }

  // Adresszeile mitführen: neuer Verlaufseintrag beim Wechsel des Orts (Diagramm, Bereich, Katalog), sonst ersetzen.
  const desiredPath = linkReady ? buildDeepLinkPath(currentLink()) : null;
  useEffect(() => {
    if (!desiredPath) return;
    shownPathRef.current = desiredPath;
    const { pathname, search } = window.location;
    if (desiredPath === pathname + search) return;
    const [nextPath, nextQuery = ""] = desiredPath.split("?");
    const switchesPlace = linkPlace(parseDeepLink(pathname, search)) !== linkPlace(parseDeepLink(nextPath, nextQuery ? `?${nextQuery}` : ""));
    if (switchesPlace) window.history.pushState(null, "", desiredPath);
    else window.history.replaceState(null, "", desiredPath);
  }, [desiredPath]);

  /** Link für das Eigenschaftenpanel: Element im offenen Diagramm, sonst direkt auf das Element. */
  function linkForSelection(selection: SidebarSelection): string | null {
    const origin = window.location.origin;
    if (selection.kind === "diagram") return absoluteLink({ kind: "diagram", diagramId: selection.id }, origin);
    if (selection.kind !== "component" && selection.kind !== "connection") return null;
    if (activeDiagram && isInDiagram(activeDiagram.id, selection)) {
      return absoluteLink({ kind: "diagram", diagramId: activeDiagram.id, viewId: viewParam(currentFilterId, activeDiagram.viewpointId), selectId: selection.id }, origin);
    }
    return absoluteLink({ kind: selection.kind, id: selection.id }, origin);
  }

  function openCatalog(id: string) {
    navigatedBeforeLoadRef.current = true;
    // #114: Elemente aus einem anderen Kontext nicht im Panel stehen lassen; der eigene Katalog bleibt gewählt.
    const selection = selectionRef.current;
    changeSelection(selection?.kind === "catalog" && selection.id === id ? selection : null, () => {
      setActiveDiagramId(null);
      setActiveCatalogId(id);
      setWorkspaceView("diagrams");
    });
  }

  /** #114: Hauptbereich wechseln – Detail-Panel gehört zum alten Bereich und wird geleert. */
  function switchArea(view: typeof workspaceView) {
    navigatedBeforeLoadRef.current = true;
    changeSelection(selectionAfterContextChange(selectionRef.current, { kind: "area" }), () => {
      setActiveDiagramId(null);
      setActiveCatalogId(null);
      setWorkspaceView(view);
    });
  }

  async function createCatalog() {
    // #110: erst nach Speichern/Verwerfen offener Eingaben anlegen – sonst entstünde ein Katalog, der nicht geöffnet wird.
    if (!await guardUnsaved(() => undefined)) return;
    const created = await sidebarApi.createCatalog({ name: "Neuer Katalog", kind: "elements", columns: ["type", "description"] });
    setSidebarState((s) => ({ ...s, catalogs: [...s.catalogs, created] }));
    setSidebarSelection({ kind: "catalog", id: created.id });
    openCatalog(created.id);
  }

  function openDiagram(id: string, known?: { viewpointId?: string }) {
    navigatedBeforeLoadRef.current = true;
    const diagram = known ?? sidebarState.diagrams.find((d) => d.id === id);
    // #114: Nur behalten, was im geöffneten Diagramm wirklich vorkommt.
    const target = sidebarState.diagrams.find((d) => d.id === id);
    changeSelection(selectionAfterContextChange(selectionRef.current, { kind: "diagram", diagram: target }), () => {
      setActiveCatalogId(null);
      setActiveDiagramId(id);
      setWorkspaceView("diagrams");
      // Normales Öffnen: keine Link-Aufträge eines früheren Links wiederverwenden.
      setFocusRequest(null);
      setViewRequest(null);
      setCurrentFilterId(diagram?.viewpointId ?? "");
      setLinkMessage(null);
    });
  }


  /** Aus dem Detail-Panel ein Diagramm öffnen: das Panel schließt sich dabei. */
  function openDiagramFromPanel(id: string) {
    const diagram = sidebarState.diagrams.find((d) => d.id === id);
    changeSelection(null, () => {
      setActiveCatalogId(null);
      setActiveDiagramId(id);
      setWorkspaceView("diagrams");
      setFocusRequest(null);
      setViewRequest(null);
      setCurrentFilterId(diagram?.viewpointId ?? "");
      setLinkMessage(null);
    });
  }

  // #113: the name is asked for first, so no „Neues Diagramm“ placeholder is ever stored.
  async function createDiagram(name: string, acknowledgePlaceholder: boolean) {
    const d = await sidebarApi.createDiagram({ name, description: "" }, acknowledgePlaceholder ? { acknowledgePlaceholder: true } : {});
    setCreatingDiagram(false);
    setSidebarState((s) => ({ ...s, diagrams: [...s.diagrams, d] }));
    openDiagram(d.id, d);
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <h1>EAM Prototype</h1>
          <p>Leichtgewichtige Architektur-Modellierung</p>
        </div>
        <nav className="tabs" aria-label="Workspace">
          <button
            className={`tabs-diagram-tab${!activeDiagram && !activeCatalog && workspaceView === "diagrams" ? " active" : ""}`}
            onClick={() => switchArea("diagrams")}
          >
            <LayoutDashboard size={14} /> Diagramme
          </button>
          <button
            className={`tabs-diagram-tab${!activeDiagram && !activeCatalog && workspaceView === "catalogs" ? " active" : ""}`}
            onClick={() => switchArea("catalogs")}
          >
            <Table2 size={14} /> Kataloge
          </button>
          {canManageMetamodel && <button
            className={`tabs-diagram-tab${!activeDiagram && workspaceView === "metamodel" ? " active" : ""}`}
            onClick={() => switchArea("metamodel")}
          >
            <GitBranch size={14} /> Metamodell
          </button>}
          {canManageUsers && <button className={`tabs-diagram-tab${workspaceView === "users" ? " active" : ""}`} onClick={() => switchArea("users")}>Nutzerverwaltung</button>}
          {canReadAudit && <button className={`tabs-diagram-tab${!activeDiagram && workspaceView === "audit" ? " active" : ""}`} onClick={() => switchArea("audit")}><ScrollText size={14} /> Protokoll</button>}
          {canOpenIntegrations && <button className={`tabs-diagram-tab${!activeDiagram && workspaceView === "integrations" ? " active" : ""}`} onClick={() => switchArea("integrations")}
            title={integrationFailed ? "Eine CMDB-Anbindung braucht Aufmerksamkeit (Abgleich fehlgeschlagen oder Zuordnung unvollständig)" : undefined}>
            <Plug size={14} /> CMDB Integration
            {integrationFailed && <span className="tab-alert-dot" role="img" aria-label="CMDB-Anbindung braucht Aufmerksamkeit" />}
          </button>}
        </nav>
        {activeDiagram && (
          <nav className="tabs" aria-label="Geöffnetes Diagramm">
            <button className="tabs-diagram-tab active">
              {activeDiagram.name}
              <span
                className="tabs-diagram-close"
                role="button"
                title="Diagramm schließen"
                onClick={(e) => { e.stopPropagation(); setActiveDiagramId(null); }}
              >×</span>
            </button>
          </nav>
        )}
        {activeCatalog && !activeDiagram && workspaceView === "diagrams" && (
          <nav className="tabs" aria-label="Geöffneter Katalog">
            <button className="tabs-diagram-tab active">
              {activeCatalog.name}
              <span
                className="tabs-diagram-close"
                role="button"
                title="Katalog schließen"
                onClick={(e) => { e.stopPropagation(); setActiveCatalogId(null); setWorkspaceView("catalogs"); }}
              >×</span>
            </button>
          </nav>
        )}
        <div className="account-menu">
          {canWrite && (
            // #116: global – macht den letzten Schritt rückgängig, egal ob im Diagramm, im Detail-Panel oder in den Ordnern.
            <button
              type="button"
              className="global-undo-btn"
              onClick={() => void runUndo()}
              disabled={!nextUndo}
              title={nextUndo ? `Rückgängig: ${nextUndo.label} (${UNDO_SHORTCUT})` : "Nichts rückgängig zu machen"}
              aria-label={nextUndo ? `Rückgängig: ${nextUndo.label}` : "Rückgängig – nichts rückgängig zu machen"}
            >
              <Undo2 size={16} aria-hidden="true" /> Rückgängig
            </button>
          )}
          <span className="account-identity"><strong>{user.name ?? user.email}</strong><small>{user.companyName}</small></span>
          <details className="account-role-info">
            <summary>{displayRoleName(user)}</summary>
            <div>
              <strong>Deine Rolle: {displayRoleName(user)}</strong>
              <p>{user.systemRole && isRole(user.role) ? ROLE_DESCRIPTIONS[user.role] : "Eigene Rolle deiner Firma mit individuell vergebenen Rechten."}</p>
              <p>{canOpenArea(user, "users") ? "Rollen vergibst du unter Nutzerverwaltung." : "Rollen werden von einem Admin unter Nutzerverwaltung vergeben."}</p>
            </div>
          </details>
          <button type="button" onClick={onLogout} title="Abmelden"><LogOut size={16} /> Abmelden</button>
        </div>
      </header>

      <div className="app-body">
        <ResizablePanel side="left" storageKey="eam.panel.sidebar" defaultWidth={240} minWidth={180} maxWidth={520} label="Navigationsbaum">
        <Sidebar
          selection={sidebarSelection}
          onSelect={(next) => {
            const prev = selectionRef.current;
            // Erneuter Klick auf das gewählte Element schließt das Panel.
            const toggled = !next || !prev || prev.kind !== next.kind ? next
              : 'id' in prev && 'id' in next ? (prev.id === next.id ? null : next)
              : null;
            changeSelection(toggled);
          }}
          sidebarState={sidebarState}
          onStateChange={setSidebarState}
          onOpenDiagram={openDiagram}
          activeDiagramId={activeDiagramId}
          onOpenCatalog={openCatalog}
          activeCatalogId={activeCatalog?.id ?? null}
        />
        </ResizablePanel>

        <main className="workspace workspace--full">
          {error && <div className="error-banner">{error}</div>}
          {linkMessage && (
            <div className={`link-banner${linkMessage.kind === "error" ? " link-banner--error" : ""}`} role={linkMessage.kind === "error" ? "alert" : "status"}>
              {linkMessage.kind === "error" ? <AlertTriangle size={16} /> : <Info size={16} />}
              <span>{linkMessage.text}</span>
              <button type="button" className="sb-close-btn" onClick={() => setLinkMessage(null)} aria-label="Hinweis schließen" title="Hinweis schließen"><X size={14} /></button>
            </div>
          )}

          {activeDiagram ? (
            <DiagramEditor
              diagram={activeDiagram}
              diagrams={sidebarState.diagrams}
              metamodel={sidebarState.metamodel}
              componentTypes={sidebarState.componentTypes}
              connectionTypes={sidebarState.connectionTypes}
              connectionRules={sidebarState.connectionRules}
              viewpointRules={sidebarState.viewpointRules}
              validationRules={sidebarState.validationRules}
              viewpoints={sidebarState.viewpoints}
              components={sidebarState.components}
              connections={sidebarState.connections}
              onDiagramChange={(updated) =>
                setSidebarState((s) => ({ ...s, diagrams: s.diagrams.map((d) => (d.id === updated.id ? updated : d)) }))
              }
              onConnectionCreated={(conn) =>
                setSidebarState((s) => ({ ...s, connections: [...s.connections, conn] }))
              }
              onComponentCreated={(comp) =>
                setSidebarState((s) => ({ ...s, components: [...s.components, comp] }))
              }
              onComponentDeleted={(id) => {
                setSidebarState((s) => removeComponentFromState(s, id));
                setSidebarSelection((selection) => (selection?.kind === "component" && selection.id === id ? null : selection));
              }}
              onSelectComponent={(id) => changeSelection({ kind: "component", id })}
              onSelectConnection={(id) => changeSelection({ kind: "connection", id })}
              selectionResync={selectionResync}
              ownedIds={sidebarState.ownedIds}
              onClose={() => setActiveDiagramId(null)}
              focusRequest={focusRequest}
              viewRequest={viewRequest}
              onViewChange={setCurrentFilterId}
              selectedElementId={sidebarSelection?.kind === "component" || sidebarSelection?.kind === "connection" ? sidebarSelection.id : null}
            />
          ) : activeCatalog && workspaceView === "diagrams" ? (
            <CatalogView
              key={activeCatalog.id}
              catalog={activeCatalog}
              sidebarState={sidebarState}
              onStateChange={setSidebarState}
              selection={sidebarSelection}
              onSelect={(next) => changeSelection(next)}
              onClose={() => { setActiveCatalogId(null); setWorkspaceView("catalogs"); }}
            />
          ) : workspaceView === "catalogs" ? (
            <CatalogOverview
              sidebarState={sidebarState}
              onOpenCatalog={openCatalog}
              onCreateCatalog={createCatalog}
              canWrite={canWrite}
            />
          ) : workspaceView === "audit" && canReadAudit ? (
            <AuditLogView />
          ) : workspaceView === "integrations" && canOpenIntegrations ? (
            <IntegrationsArea sidebarState={sidebarState} onModelChanged={reloadAfterIntegration} />
          ) : workspaceView === "users" && canManageUsers ? (
            <UserManagement onRoleChanged={onRoleChanged} onPreview={onPreview} currentUserId={currentUserId ?? user.id} componentTypes={sidebarState.componentTypes} connectionTypes={sidebarState.connectionTypes} />
          ) : workspaceView === "metamodel" && canManageMetamodel ? (
            <MetamodelView sidebarState={sidebarState} onStateChange={setSidebarState} />
          ) : (
            <HomeView
              sidebarState={sidebarState}
              onOpenDiagram={openDiagram}
              onCreateDiagram={() => setCreatingDiagram(true)}
              canWrite={canWrite}
            />
          )}
        </main>
        {creatingDiagram && (
          <CreateElementDialog
            title="Neues Diagramm anlegen"
            placeholder="z. B. Vertrieb – Anwendungslandschaft"
            duplicateWarning={(name) => {
              const existing = findDuplicatesByName(sidebarState.diagrams, name)[0];
              return existing ? `Mögliches Duplikat: „${existing.name}“ gibt es bereits.` : null;
            }}
            onSubmit={(name, _typeId, confirmations) => createDiagram(name, confirmations.acknowledgePlaceholder)}
            onCancel={() => setCreatingDiagram(false)}
          />
        )}

        {sidebarSelection && (
          <ResizablePanel side="right" storageKey="eam.panel.details" defaultWidth={380} minWidth={300} maxWidth={760} label="Eigenschaften">
          <div className="sidebar-detail-area sidebar-detail-area--right">
            <SidebarPanels
              selection={sidebarSelection}
              sidebarState={sidebarState}
              onStateChange={setSidebarState}
              onSelect={(next) => changeSelection(next)}
              onOpenDiagram={(id) => openDiagramFromPanel(id)}
              onOpenCatalog={openCatalog}
              onClose={() => changeSelection(null)}
              linkFor={linkForSelection}
            />
          </div>
          </ResizablePanel>
        )}
      </div>
      <SaveFailureBanner status={saveStatus} onDiscarded={reloadStoredState} />
      {undoNotice && (
        <div key={undoNotice.key} className={`undo-toast${undoNotice.tone === "danger" ? " undo-toast--danger" : ""}`} role="status">
          {undoNotice.tone === "danger" ? <AlertTriangle size={16} aria-hidden="true" /> : <Undo2 size={16} aria-hidden="true" />}
          <span>{undoNotice.text}</span>
          <button type="button" className="sb-close-btn" onClick={() => setUndoNotice(null)} aria-label="Meldung schließen"><X size={14} /></button>
        </div>
      )}
    </div>
  );
}

function AuthScreen({ onAuthenticated }: { onAuthenticated: (result: { token: string; user: AuthUser }) => void }) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [companyName, setCompanyName] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError("");
    setSubmitting(true);
    try {
      const result = mode === "login"
        ? await authApi.login({ email, password })
        : await authApi.register({ email, password, companyName, name: name || undefined });
      onAuthenticated(result);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Anmeldung fehlgeschlagen.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="auth-shell">
      <form className="auth-card" onSubmit={submit}>
        <div className="auth-brand"><GitBranch size={28} /><div><h1>EAM Prototype</h1><p>Leichtgewichtige Architektur-Modellierung</p></div></div>
        <div className="auth-tabs">
          <button type="button" className={mode === "login" ? "active" : ""} onClick={() => { setMode("login"); setError(""); }}>Anmelden</button>
          <button type="button" className={mode === "register" ? "active" : ""} onClick={() => { setMode("register"); setError(""); }}>Registrieren</button>
        </div>
        {mode === "register" && (
          <>
            <label>Unternehmen<input value={companyName} onChange={(event) => setCompanyName(event.target.value)} required autoComplete="organization" /></label>
            <label>Name (optional)<input value={name} onChange={(event) => setName(event.target.value)} autoComplete="name" /></label>
          </>
        )}
        <label>E-Mail<input type="email" value={email} onChange={(event) => setEmail(event.target.value)} required autoComplete="email" /></label>
        <label>Passwort<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} required minLength={8} autoComplete={mode === "login" ? "current-password" : "new-password"} /></label>
        {error && <div className="auth-error">{error}</div>}
        <button className="auth-submit" disabled={submitting}>{submitting ? "Bitte warten …" : mode === "login" ? "Anmelden" : "Unternehmen anlegen"}</button>
        {mode === "register" && <small className="auth-hint">Mit der Registrierung wird ein neues, getrenntes Unternehmen angelegt.</small>}
      </form>
    </div>
  );
}

/* ── Startansicht: Diagrammübersicht ───────────────────────────────────────── */

export function CatalogOverview({
  sidebarState,
  onOpenCatalog,
  onCreateCatalog,
  canWrite
}: {
  sidebarState: SidebarState;
  onOpenCatalog: (id: string) => void;
  onCreateCatalog: () => void;
  canWrite: boolean;
}) {
  const { catalogs } = sidebarState;
  return (
    <div className="home-view">
      <div className="home-header">
        <div>
          <h2>Kataloge</h2>
          <p className="muted">Gespeicherte Auswahlen aus Typen, Eigenschaften und Spalten. Jeder Katalog lässt sich als Excel oder CSV exportieren.</p>
        </div>
        {canWrite && <button className="home-create-btn" onClick={onCreateCatalog}>
          <Plus size={16} /> Neuer Katalog
        </button>}
      </div>
      {catalogs.length === 0 ? (
        <div className="home-empty">
          <Table2 size={36} />
          <strong>Noch keine Kataloge</strong>
          {canWrite && <button className="home-create-btn" onClick={onCreateCatalog}><Plus size={16} /> Ersten Katalog erstellen</button>}
        </div>
      ) : (
        <div className="home-grid">
          {catalogs.map((catalog) => (
            <button key={catalog.id} className="home-card" onClick={() => onOpenCatalog(catalog.id)}>
              <Table2 size={20} />
              <strong>{catalog.name}</strong>
              {catalog.description && <p>{catalog.description}</p>}
              <span className="muted">{catalog.kind === "elements" ? "Elemente" : "Verbindungen"}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function HomeView({
  sidebarState,
  onOpenDiagram,
  onCreateDiagram,
  canWrite
}: {
  sidebarState: SidebarState;
  onOpenDiagram: (id: string) => void;
  onCreateDiagram: () => void;
  canWrite: boolean;
}) {
  const { diagrams, components, connections } = sidebarState;

  return (
    <div className="home-view">
      <div className="home-header">
        <div>
          <h2>Diagramme</h2>
          <p className="muted">
            {components.length} Komponenten · {connections.length} Verbindungen im Modell
          </p>
        </div>
        {canWrite && <button className="home-create-btn" onClick={onCreateDiagram}>
          <Plus size={16} /> Neues Diagramm
        </button>}
      </div>

      {diagrams.length === 0 ? (
        <div className="home-empty">
          <LayoutDashboard size={36} />
          <strong>Noch keine Diagramme</strong>
          <span>
            Definiere links unter „Architekturregeln" deine Komponenten- und Verbindungs-Typen,
            lege Komponenten an und erstelle dann dein erstes Diagramm.
          </span>
          {canWrite && <button className="home-create-btn" onClick={onCreateDiagram}>
            <Plus size={16} /> Erstes Diagramm erstellen
          </button>}
        </div>
      ) : (
        <div className="home-grid">
          {diagrams.map((d) => (
            <button key={d.id} className="home-card" onClick={() => onOpenDiagram(d.id)}>
              <LayoutDashboard size={20} />
              <strong>{d.name}</strong>
              {d.description && <p>{d.description}</p>}
              <span className="muted">
                {d.componentIds.length} Komponenten · {d.connectionIds.length} Verbindungen
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
