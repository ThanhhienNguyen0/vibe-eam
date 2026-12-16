import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowRight, CheckCircle2, CircleAlert, History, Plug, Plus, RefreshCw, Trash2, TriangleAlert } from "lucide-react";
import { ImportPlanPreview, describeImportResult } from "./ImportDialog";
import {
  INTEGRATION_KINDS,
  PROVIDERS,
  integrationApiFor,
  refreshIntegrationInfo,
  useIntegrationInfo,
  type AuthMode,
  integrationStatus,
  isMappableComponentType,
  isMappableConnectionType,
  type IntegrationKind,
  type RestSourceConfig,
  type SyncHistoryEntry,
  type ServiceNowConfig,
  type ServiceNowForm,
  type ServiceNowPreview,
  type ServiceNowSettings
} from "./integrationApi";
import { usePendingEdit } from "./unsavedChanges";
import type { RowStatus } from "./transferApi";
import type { SidebarState } from "./Sidebar/sidebarTypes";

interface Props {
  kind: IntegrationKind;
  sidebarState: Pick<SidebarState, "componentTypes" | "connectionTypes">;
  /** Umschalter zwischen den Quellsystemen (oben auf der Seite). */
  switcher?: ReactNode;
  /** Nach einer Übernahme das Modell neu laden. */
  onModelChanged: () => Promise<void> | void;
}

type Notice = { tone: "ok" | "error"; text: string } | null;

const SHEET_LABELS = { elements: "Komponente", relations: "Verbindung" } as const;

const message = (cause: unknown, fallback: string) => (cause instanceof Error && cause.message ? cause.message : fallback);

function formatDate(value: string | null | undefined): string {
  if (!value) return "";
  return new Date(value).toLocaleString("de-DE", { dateStyle: "medium", timeStyle: "short" });
}

const AUTH_MODE_LABELS: Record<AuthMode, string> = { basic: "Benutzer & Passwort", oauth: "OAuth (Client Credentials)", token: "API-Schlüssel (Header)" };

/** Felder der Datenquelle („Andere CMDB“): Beschriftung, Beispiel, Pflicht? */
const SOURCE_FIELDS: Array<{ key: keyof RestSourceConfig; label: string; placeholder: string; group: "items" | "relations" }> = [
  { key: "itemsPath", label: "Pfad der Einträge", placeholder: "/api/cis", group: "items" },
  { key: "itemsList", label: "Liste im JSON", placeholder: "data (leer = Antwort ist die Liste)", group: "items" },
  { key: "idField", label: "Feld: ID", placeholder: "id", group: "items" },
  { key: "nameField", label: "Feld: Name", placeholder: "name", group: "items" },
  { key: "classField", label: "Feld: Klasse", placeholder: "type", group: "items" },
  { key: "descriptionField", label: "Feld: Beschreibung", placeholder: "description (optional)", group: "items" },
  { key: "nextField", label: "Feld: nächste Seite", placeholder: "links.next (optional)", group: "items" },
  { key: "relationsPath", label: "Pfad der Beziehungen", placeholder: "/api/relations (optional)", group: "relations" },
  { key: "relationsList", label: "Liste im JSON", placeholder: "data", group: "relations" },
  { key: "relationFromField", label: "Feld: Quelle (ID)", placeholder: "source", group: "relations" },
  { key: "relationToField", label: "Feld: Ziel (ID)", placeholder: "target", group: "relations" },
  { key: "relationTypeField", label: "Feld: Typ", placeholder: "type", group: "relations" }
];

/** Unterschied zwischen Formular und gespeichertem Stand (Passwort zählt, sobald etwas eingegeben ist). */
export function integrationDirty(config: ServiceNowConfig | null, form: ServiceNowForm, settings: ServiceNowSettings | null): boolean {
  if (!config || !settings) return false;
  if (!config.configured) return form.instanceUrl.trim() !== "" || form.username.trim() !== "" || form.password !== "";
  return form.instanceUrl.trim() !== config.instanceUrl || form.username.trim() !== config.username || form.password !== ""
    || JSON.stringify(settings) !== JSON.stringify(config.settings);
}

function InlineNotice({ notice }: { notice: Notice }) {
  if (!notice) return null;
  const ok = notice.tone === "ok";
  return (
    <p className={`int-inline-notice int-inline-notice--${notice.tone}`} role={ok ? "status" : "alert"}>
      {ok ? <CheckCircle2 size={15} aria-hidden="true" /> : <CircleAlert size={15} aria-hidden="true" />}
      <span>{notice.text}</span>
    </p>
  );
}

function describeRun(entry: SyncHistoryEntry): string {
  if (!entry.succeeded) return entry.error ?? "Fehlgeschlagen.";
  const parts = [
    entry.created ? `${entry.created} neu` : "",
    entry.changed ? `${entry.changed} geändert` : "",
    entry.removed ? `${entry.removed} entfernt` : "",
    entry.skipped ? `${entry.skipped} fehlerhafte übersprungen` : ""
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : "Keine Änderungen";
}

function SyncHistory({ entries }: { entries: SyncHistoryEntry[] }) {
  return (
    <section className="int-card" aria-label="Verlauf">
      <header className="int-card-head">
        <span className="int-step int-step--icon" aria-hidden="true"><History size={14} /></span>
        <div>
          <h3>Verlauf</h3>
          <p className="int-sub">Die letzten {entries.length} Abgleiche. Einzelheiten stehen im Audit-Log.</p>
        </div>
      </header>
      <div className="int-card-body">
        <div className="int-history-wrap">
          <table className="int-history">
            <thead><tr><th>Zeitpunkt</th><th>Ausgelöst von</th><th>Ergebnis</th></tr></thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.at} className={entry.succeeded ? undefined : "int-history-failed"}>
                  <td>{formatDate(entry.at)}</td>
                  <td>{entry.automatic ? "Automatisch" : entry.actor}</td>
                  <td>
                    {entry.succeeded
                      ? describeRun(entry)
                      : <span className="int-history-error"><CircleAlert size={13} aria-hidden="true" /> {describeRun(entry)}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

function StepCard({ step, title, hint, children, footer, label }: { step: number; title: string; hint?: ReactNode; children: ReactNode; footer?: ReactNode; label?: string }) {
  return (
    <section className="int-card" aria-label={label ?? title}>
      <header className="int-card-head">
        <span className="int-step" aria-hidden="true">{step}</span>
        <div>
          <h3>{title}</h3>
          {hint && <p className="int-sub">{hint}</p>}
        </div>
      </header>
      <div className="int-card-body">{children}</div>
      {footer && <footer className="int-card-foot">{footer}</footer>}
    </section>
  );
}

/**
 * #157: Eine CMDB (ServiceNow, Jira Assets) anbinden. Verwaltende hinterlegen Verbindung und Zuordnung; wer importieren darf,
 * gleicht ab – immer erst als Vorschau, dann bewusst übernehmen.
 */
export default function IntegrationsView({ kind, switcher, sidebarState, onModelChanged }: Props) {
  const meta = PROVIDERS[kind];
  const integrationApi = useMemo(() => integrationApiFor(kind), [kind]);
  const [config, setConfig] = useState<ServiceNowConfig | null>(null);
  const [form, setForm] = useState<ServiceNowForm>({ instanceUrl: "", username: "", password: "" });
  const [settings, setSettings] = useState<ServiceNowSettings | null>(null);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<"" | "load" | "save" | "test" | "preview" | "commit">("load");
  const [testNotice, setTestNotice] = useState<Notice>(null);
  const [saveNotice, setSaveNotice] = useState<Notice>(null);
  const [syncNotice, setSyncNotice] = useState<Notice>(null);
  const [preview, setPreview] = useState<ServiceNowPreview | null>(null);
  const [result, setResult] = useState<(ServiceNowPreview & { applied: boolean; removed: number }) | null>(null);
  const [skipInvalid, setSkipInvalid] = useState(false);
  const [removeMissing, setRemoveMissing] = useState(false);
  const [statusFilter, setStatusFilter] = useState<RowStatus | "all">("all");
  /** Zugang (Adresse, Benutzer, Anmeldeart, Datenquelle), mit dem der letzte Test in dieser Sitzung geklappt hat. */
  const [testedAccess, setTestedAccess] = useState<string | null>(null);

  const apply = useCallback((next: ServiceNowConfig) => {
    setConfig(next);
    setForm({ instanceUrl: next.instanceUrl, username: next.username, password: "" });
    setSettings(next.settings);
  }, []);

  const load = useCallback(async () => {
    setBusy("load");
    try {
      apply(await integrationApi.get());
      setLoadError("");
    } catch (cause) {
      setLoadError(message(cause, "Die Einstellungen konnten nicht geladen werden."));
    } finally {
      setBusy("");
    }
  }, [apply, integrationApi]);

  useEffect(() => { void load(); }, [load]);

  // „Gespeichert“ nach ein paar Sekunden ausblenden, Fehler bleiben stehen.
  useEffect(() => {
    if (saveNotice?.tone !== "ok") return;
    const timer = window.setTimeout(() => setSaveNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [saveNotice]);

  const componentTypes = useMemo(() => sidebarState.componentTypes.filter(isMappableComponentType), [sidebarState.componentTypes]);
  const connectionTypes = useMemo(() => sidebarState.connectionTypes.filter(isMappableConnectionType), [sidebarState.connectionTypes]);
  const typeName = (id: string) => componentTypes.find((type) => type.id === id)?.name ?? "– unbekannter Typ –";
  const connectionName = (id: string) => connectionTypes.find((type) => type.id === id)?.name ?? "– unbekannter Typ –";
  // Eigenschaften der zugeordneten Typen – nur dorthin kann ein Feld geschrieben werden.
  const propertyOptions = useMemo(() => {
    const mapped = new Set((settings?.classMappings ?? []).map((mapping) => mapping.componentTypeId));
    const owners = new Map<string, string[]>();
    for (const type of componentTypes.filter((item) => mapped.has(item.id))) {
      for (const key of type.customPropertyKeys ?? []) owners.set(key, [...(owners.get(key) ?? []), type.name]);
    }
    return [...owners].map(([key, types]) => ({ key, types })).sort((a, b) => a.key.localeCompare(b.key, "de"));
  }, [componentTypes, settings?.classMappings]);
  const dirty = integrationDirty(config, form, settings);
  const canManage = !!config?.canManage;
  const oauth = settings?.authMode === "oauth";
  const token = settings?.authMode === "token";
  const secret = oauth ? { label: "Client-Secret", nominative: "Das Client-Secret", accusative: "das Client-Secret" }
    : token ? { label: "API-Schlüssel", nominative: "Der API-Schlüssel", accusative: "den API-Schlüssel" } : meta.secret;
  const missingPassword = !!config && !!settings && (!config.hasPassword || form.instanceUrl.trim() !== config.instanceUrl
    || form.username.trim() !== config.username || settings.authMode !== config.settings.authMode) && !form.password;

  const accessKey = JSON.stringify([form.instanceUrl.trim(), form.username.trim(), form.password, settings?.authMode, settings?.source ?? null]);

  async function save(): Promise<boolean> {
    if (!config || !settings) return false;
    setBusy("save");
    setSaveNotice(null);
    try {
      const saved = await integrationApi.save({ ...form, instanceUrl: form.instanceUrl.trim(), username: form.username.trim() }, settings, config.version);
      apply(await integrationApi.get());
      void refreshIntegrationInfo(kind);
      setPreview(null);
      setResult(null);
      setTestNotice(null);
      setSaveNotice(saved.verificationError
        ? { tone: "error", text: `Gespeichert, aber die Verbindung funktioniert noch nicht: ${saved.verificationError}` }
        : { tone: "ok", text: `Gespeichert. ${secret.nominative} liegt verschlüsselt auf dem Server.` });
      return true;
    } catch (cause) {
      setSaveNotice({ tone: "error", text: message(cause, "Speichern fehlgeschlagen.") });
      return false;
    } finally {
      setBusy("");
    }
  }

  usePendingEdit(dirty && canManage ? {
    label: `der ${meta.compound}-Einstellungen`,
    canSave: !missingPassword,
    blockedReason: missingPassword ? `Bitte ${secret.accusative} eingeben.` : undefined,
    save,
    scope: "page"
  } : null);

  /** SN-04: Verwerfen lädt den aktuellen Serverstand – nach einem Versionskonflikt ist das die einzige Grundlage, die sich speichern lässt. */
  async function discard() {
    setSaveNotice(null);
    setTestNotice(null);
    setTestedAccess(null);
    await load();
    void refreshIntegrationInfo(kind);
  }

  async function testConnection() {
    setBusy("test");
    setTestNotice(null);
    try {
      const response = await integrationApi.test({ ...form, instanceUrl: form.instanceUrl.trim(), username: form.username.trim() }, settings?.authMode ?? "basic", settings?.source);
      setTestNotice({ tone: "ok", text: response.message });
      setTestedAccess(accessKey);
      if (response.verifiedAt) {
        const verifiedAt = response.verifiedAt;
        setConfig((current) => (current ? { ...current, settings: { ...current.settings, verifiedAt } } : current));
        setSettings((current) => (current ? { ...current, verifiedAt } : current));
        void refreshIntegrationInfo(kind);
      }
    } catch (cause) {
      setTestNotice({ tone: "error", text: message(cause, "Der Verbindungstest ist fehlgeschlagen.") });
      setTestedAccess(null);
    } finally {
      setBusy("");
    }
  }

  async function loadPreview() {
    setBusy("preview");
    setSyncNotice(null);
    setPreview(null);
    setResult(null);
    setSkipInvalid(false);
    setRemoveMissing(false);
    setStatusFilter("all");
    try {
      const next = await integrationApi.preview();
      setPreview(next);
      // Nichts zu tun außer dauerhaft ungültigen Einträgen: gleich diese zeigen statt der ganzen Liste.
      if (next.applicableRows === 0 && next.removals.length === 0 && next.errorCount > 0) setStatusFilter("error");
    } catch (cause) {
      setSyncNotice({ tone: "error", text: message(cause, `${meta.label} konnte nicht gelesen werden.`) });
    } finally {
      setBusy("");
    }
  }

  async function commit() {
    if (!preview) return;
    setBusy("commit");
    setSyncNotice(null);
    try {
      const committed = await integrationApi.commit(preview, skipInvalid, removeMissing && preview.removableCount > 0);
      setResult(committed);
      await onModelChanged();
      apply(await integrationApi.get());
    } catch (cause) {
      setSyncNotice({ tone: "error", text: message(cause, "Die Übernahme ist fehlgeschlagen.") });
    } finally {
      setBusy("");
    }
  }

  const updateSettings = (change: Partial<ServiceNowSettings>) => setSettings((current) => (current ? { ...current, ...change } : current));

  if (loadError) return <section className="home-view integrations-view"><div className="int-page">{switcher}<div className="error-banner" role="alert">{loadError}</div></div></section>;
  if (!config || !settings) return <section className="home-view integrations-view"><div className="int-page">{switcher}<p className="muted">Lade CMDB Integration…</p></div></section>;

  const locked = busy !== "";
  const status = integrationStatus(config);
  const mappingProblems = config.mappingIssues ?? [];
  const maxItemsError = !Number.isInteger(settings.maxItems) || settings.maxItems < 1 || settings.maxItems > 5000
    ? "Bitte eine ganze Zahl von 1 bis 5000 eingeben." : null;
  // Gleicher Zugang wie gespeichert und schon geprüft – oder gerade erfolgreich getestet.
  const sameAccess = form.instanceUrl.trim() === config.instanceUrl && form.username.trim() === config.username && !form.password
    && settings.authMode === config.settings.authMode;
  const connectionWorks = testedAccess === accessKey || (sameAccess && (!!config.settings.verifiedAt || !!config.lastSyncAt));
  const canPreview = config.canSync && config.configured && !dirty && !locked;
  const removing = !!preview && removeMissing && preview.removableCount > 0;
  const importReady = !!preview && (preview.canCommit || (preview.canCommitValidOnly && skipInvalid) || (preview.errorCount === 0 && removing));
  const canCommit = !!preview && !result && !locked && importReady && (preview.applicableRows > 0 || removing);
  const commitCount = (preview?.applicableRows ?? 0) + (removing ? preview!.removableCount : 0);
  const summary = config.lastSyncSummary;
  const lastAttemptFailed = !!summary?.error;
  // Aktuell = nichts Neues, nichts Geändertes, nichts zu entfernen. Dauerhaft ungültige Einträge (z. B. vom Metamodell
  // nicht erlaubte Beziehungen) ändern daran nichts, sie werden darunter genannt.
  const upToDate = !!preview && preview.applicableRows === 0 && preview.removals.length === 0 && preview.fileErrors.length === 0;

  const lastSyncText = config.lastSyncAt
    ? `${formatDate(config.lastSyncAt)}${summary && !lastAttemptFailed ? ` · ${summary.created ?? 0} neu, ${summary.changed ?? 0} geändert${summary.removed ? `, ${summary.removed} entfernt` : ""}${summary.automatic ? " (automatisch)" : ""}` : ""}`
    : "Noch kein Abgleich";

  return (
    <section className="home-view integrations-view" aria-label="CMDB Integration">
      <div className="int-page">
        {switcher}
        <header className="int-header">
          <span className="int-logo" aria-hidden="true"><Plug size={20} /></span>
          <div className="int-header-text">
            <h2>
              {meta.title}
              <span className={`int-pill${status.tone === "ok" ? " int-pill--ok" : status.tone === "warn" ? " int-pill--warn" : ""}`}>{status.label}</span>
            </h2>
            <p>
              {meta.description}
            </p>
          </div>
        </header>

        {config.configured && (
          <dl className="int-facts">
            <div><dt>{meta.instanceShort}</dt><dd title={config.instanceUrl}>{config.instanceUrl}</dd></div>
            <div><dt>Letzter Abgleich</dt><dd>{lastSyncText}</dd></div>
            <div><dt>Automatischer Abgleich</dt><dd>{config.settings.autoSync ? "Täglich" : "Aus"}</dd></div>
          </dl>
        )}
        {mappingProblems.length > 0 && (
          <div className="int-alert" role="status">
            <TriangleAlert size={16} aria-hidden="true" />
            <span>
              <strong>Zuordnung unvollständig – der Abgleich ruht.</strong>{" "}
              {mappingProblems.join(" ")} Bitte unten neu zuordnen und speichern.
            </span>
          </div>
        )}
        {config.configured && status.label === "Gespeichert, nicht geprüft" && mappingProblems.length === 0 && (
          <div className="int-alert" role="status">
            <TriangleAlert size={16} aria-hidden="true" />
            <span>Die Verbindung hat mit diesem Zugang noch nie funktioniert. Bitte „Verbindung testen“ – der tägliche Abgleich lässt sich erst danach einschalten.</span>
          </div>
        )}
        {lastAttemptFailed && (
          <div className="int-alert" role="status">
            <TriangleAlert size={16} aria-hidden="true" />
            <span>
              Letzter {summary?.automatic ? "automatischer " : ""}Abgleich fehlgeschlagen{summary?.attemptedAt ? ` (${formatDate(summary.attemptedAt)})` : ""}: {summary?.error}
            </span>
          </div>
        )}

        {canManage ? (
          <>
            <StepCard step={1} title="Verbindung" hint={meta.connectionHint}
              footer={(
                <>
                  <button type="button" className="int-btn" onClick={() => void testConnection()} disabled={locked || missingPassword || !form.instanceUrl.trim() || !form.username.trim()}>
                    {busy === "test" ? "Teste…" : "Verbindung testen"}
                  </button>
                  <InlineNotice notice={testNotice} />
                </>
              )}>
              <div className="int-form">
                <label className="int-field int-span-2">
                  <span className="int-label">{meta.instanceLabel}</span>
                  <input className="int-input" value={form.instanceUrl} placeholder={meta.urlPlaceholder} disabled={locked}
                    onChange={(event) => setForm({ ...form, instanceUrl: event.target.value })} />
                </label>
                {meta.authModes.length > 1 && (
                  <div className="int-field int-span-2">
                    <span className="int-label" id="sn-auth-label">Anmeldung</span>
                    <div className="int-segmented" role="radiogroup" aria-labelledby="sn-auth-label">
                      {meta.authModes.map((mode) => (
                        <label key={mode} className={settings.authMode === mode ? "active" : undefined}>
                          <input type="radio" name="sn-auth" checked={settings.authMode === mode} disabled={locked} onChange={() => updateSettings({ authMode: mode })} />
                          {AUTH_MODE_LABELS[mode]}
                        </label>
                      ))}
                    </div>
                  </div>
                )}
                <label className="int-field">
                  <span className="int-label">{oauth ? "Client-ID (OAuth-Anwendung in ServiceNow)" : token ? "Header-Name" : meta.accountLabel}</span>
                  <input className="int-input" value={form.username} autoComplete="off" disabled={locked} placeholder={token ? "Authorization oder X-API-Key" : undefined}
                    onChange={(event) => setForm({ ...form, username: event.target.value })} />
                  {token && <small className="int-help">Bei „Authorization“ wird „Bearer“ automatisch vorangestellt.</small>}
                </label>
                <label className="int-field">
                  <span className="int-label">{secret.label}</span>
                  <input
                    className="int-input"
                    type="password"
                    value={form.password}
                    autoComplete="new-password"
                    disabled={locked}
                    placeholder={config.hasPassword ? "gespeichert – leer lassen zum Beibehalten" : ""}
                    onChange={(event) => setForm({ ...form, password: event.target.value })}
                  />
                </label>
              </div>
              {settings.source && (
                <div className="int-source">
                  {(["items", "relations"] as const).map((group) => (
                    <fieldset key={group} className="int-source-group">
                      <legend>{group === "items" ? "Datenquelle: Einträge" : "Datenquelle: Beziehungen (optional)"}</legend>
                      <div className="int-form int-form--3">
                        {SOURCE_FIELDS.filter((field) => field.group === group).map((field) => (
                          <label className="int-field" key={field.key}>
                            <span className="int-label">{field.label}</span>
                            <input className="int-input int-input--mono" value={settings.source![field.key]} placeholder={field.placeholder} disabled={locked} spellCheck={false}
                              onChange={(event) => updateSettings({ source: { ...settings.source!, [field.key]: event.target.value } })} />
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  ))}
                  <p className="int-help">
                    Pfade hängen an die Basisadresse an. Felder sind Punkt-Pfade im JSON, z. B. <code>attributes.owner.name</code>.
                    Objekte wie <code>{"{ \"name\": \"Anna\" }"}</code> werden als Name übernommen. Seiten folgen dem Feld „nächste Seite“, solange es auf dieselbe Adresse zeigt.
                  </p>
                </div>
              )}
            </StepCard>

            <StepCard step={2} title="Zuordnung" hint={meta.mappingHint}>
              <div className="int-map-group">
                <div className="int-map-head"><span>{meta.classColumn}</span><span aria-hidden="true" /><span>Komponententyp im EAM</span><span aria-hidden="true" /></div>
                {settings.classMappings.map((mapping, index) => (
                  <div className="int-map-row" key={index}>
                    <input className="int-input" aria-label={meta.classAria} list="sn-classes" value={mapping.className} placeholder={meta.classPlaceholder} disabled={locked}
                      onChange={(event) => updateSettings({ classMappings: settings.classMappings.map((item, i) => (i === index ? { ...item, className: event.target.value } : item)) })} />
                    <ArrowRight size={16} className="int-map-arrow" aria-hidden="true" />
                    <select className="int-input" aria-label="Komponententyp" value={mapping.componentTypeId} disabled={locked}
                      onChange={(event) => updateSettings({ classMappings: settings.classMappings.map((item, i) => (i === index ? { ...item, componentTypeId: event.target.value } : item)) })}>
                      {!componentTypes.some((type) => type.id === mapping.componentTypeId) && <option value={mapping.componentTypeId}>– bitte wählen –</option>}
                      {componentTypes.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
                    </select>
                    <button type="button" className="int-icon-btn" title="Zeile entfernen" aria-label={`${mapping.className || "Zeile"} entfernen`} disabled={locked}
                      onClick={() => updateSettings({ classMappings: settings.classMappings.filter((_, i) => i !== index) })}><Trash2 size={15} /></button>
                  </div>
                ))}
                <button type="button" className="int-add-btn" disabled={locked}
                  onClick={() => updateSettings({ classMappings: [...settings.classMappings, { className: "", componentTypeId: componentTypes[0]?.id ?? "" }] })}>
                  <Plus size={14} /> {meta.addClass}
                </button>
              </div>

              <div className="int-map-group">
                <div className="int-map-head"><span>{meta.relationColumn}</span><span aria-hidden="true" /><span>Verbindungstyp im EAM</span><span aria-hidden="true" /></div>
                {settings.relationMappings.map((mapping, index) => (
                  <div className="int-map-row" key={index}>
                    <input className="int-input" aria-label={meta.relationAria} list="sn-relations" value={mapping.relationType} placeholder={meta.relationPlaceholder} disabled={locked}
                      onChange={(event) => updateSettings({ relationMappings: settings.relationMappings.map((item, i) => (i === index ? { ...item, relationType: event.target.value } : item)) })} />
                    <ArrowRight size={16} className="int-map-arrow" aria-hidden="true" />
                    <select className="int-input" aria-label="Verbindungstyp" value={mapping.connectionTypeId} disabled={locked}
                      onChange={(event) => updateSettings({ relationMappings: settings.relationMappings.map((item, i) => (i === index ? { ...item, connectionTypeId: event.target.value } : item)) })}>
                      {!connectionTypes.some((type) => type.id === mapping.connectionTypeId) && <option value={mapping.connectionTypeId}>– bitte wählen –</option>}
                      {connectionTypes.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
                    </select>
                    <button type="button" className="int-icon-btn" title="Zeile entfernen" aria-label={`${mapping.relationType || "Zeile"} entfernen`} disabled={locked}
                      onClick={() => updateSettings({ relationMappings: settings.relationMappings.filter((_, i) => i !== index) })}><Trash2 size={15} /></button>
                  </div>
                ))}
                <button type="button" className="int-add-btn" disabled={locked}
                  onClick={() => updateSettings({ relationMappings: [...settings.relationMappings, { relationType: "", connectionTypeId: connectionTypes[0]?.id ?? "" }] })}>
                  <Plus size={14} /> {meta.addRelation}
                </button>
              </div>

              <div className="int-map-group">
                <div className="int-map-head"><span>{meta.fieldColumn}</span><span aria-hidden="true" /><span>Eigenschaft im EAM</span><span aria-hidden="true" /></div>
                {settings.fieldMappings.map((mapping, index) => (
                  <div className="int-map-row" key={index}>
                    <input className="int-input" aria-label={meta.fieldAria} list="sn-fields" value={mapping.field} placeholder={meta.fieldPlaceholder} disabled={locked}
                      onChange={(event) => updateSettings({ fieldMappings: settings.fieldMappings.map((item, i) => (i === index ? { ...item, field: event.target.value } : item)) })} />
                    <ArrowRight size={16} className="int-map-arrow" aria-hidden="true" />
                    <select className="int-input" aria-label="Eigenschaft im EAM" value={mapping.property} disabled={locked}
                      onChange={(event) => updateSettings({ fieldMappings: settings.fieldMappings.map((item, i) => (i === index ? { ...item, property: event.target.value } : item)) })}>
                      {!propertyOptions.some((option) => option.key === mapping.property) && <option value={mapping.property}>– bitte wählen –</option>}
                      {propertyOptions.map((option) => <option key={option.key} value={option.key}>{option.key} ({option.types.join(", ")})</option>)}
                    </select>
                    <button type="button" className="int-icon-btn" title="Zeile entfernen" aria-label={`${mapping.field || "Zeile"} entfernen`} disabled={locked}
                      onClick={() => updateSettings({ fieldMappings: settings.fieldMappings.filter((_, i) => i !== index) })}><Trash2 size={15} /></button>
                  </div>
                ))}
                {propertyOptions.length === 0
                  ? <p className="int-help">Die zugeordneten Komponententypen haben keine Eigenschaften. Eigenschaften legst du im Metamodell an.</p>
                  : (
                    <button type="button" className="int-add-btn" disabled={locked}
                      onClick={() => updateSettings({ fieldMappings: [...settings.fieldMappings, { field: "", property: propertyOptions.find((option) => !settings.fieldMappings.some((item) => item.property === option.key))?.key ?? "" }] })}>
                      <Plus size={14} /> {meta.addField}
                    </button>
                  )}
                <p className="int-help">Gilt für jeden zugeordneten Typ mit dieser Eigenschaft. Referenzen wie owned_by kommen als Name. Zugeordnete Eigenschaften sind im EAM schreibgeschützt.</p>
              </div>

              <div className="int-options">
                <label className="int-field">
                  <span className="int-label">{meta.filterLabel}</span>
                  <input className="int-input" value={settings.filter} placeholder={meta.filterPlaceholder} disabled={locked} aria-describedby="sn-filter-help"
                    onChange={(event) => updateSettings({ filter: event.target.value })} />
                  <small id="sn-filter-help" className="int-help">{meta.filterHelp}</small>
                </label>
                <label className="int-field">
                  <span className="int-label">Höchstens {meta.itemsWord}</span>
                  <input className={`int-input${maxItemsError ? " int-input--error" : ""}`} type="number" min={1} max={5000} value={settings.maxItems} disabled={locked}
                    aria-invalid={maxItemsError ? true : undefined} aria-describedby="sn-max-help"
                    onChange={(event) => updateSettings({ maxItems: Number(event.target.value) })} />
                  <small id="sn-max-help" className={maxItemsError ? "int-help int-help--error" : "int-help"}>{maxItemsError ?? "1 bis 5000 je Abgleich"}</small>
                </label>
              </div>
              <label className="int-toggle">
                <input type="checkbox" checked={settings.autoSync} disabled={locked || (!settings.autoSync && !connectionWorks)} onChange={(event) => updateSettings({ autoSync: event.target.checked })} />
                <span>
                  <strong>Täglich automatisch abgleichen</strong>
                  <small>
                    Übernimmt nur gültige Einträge und entfernt nie etwas. Im Protokoll steht „{meta.compound}-Abgleich (automatisch)“.
                    {!connectionWorks && " Erst verfügbar, wenn der Verbindungstest erfolgreich war."}
                  </small>
                </span>
              </label>
              <datalist id="sn-classes">{meta.classSuggestions.map((item) => <option key={item} value={item} />)}</datalist>
              <datalist id="sn-fields">{meta.fieldSuggestions.map((item) => <option key={item} value={item} />)}</datalist>
              <datalist id="sn-relations">{meta.relationSuggestions.map((item) => <option key={item} value={item} />)}</datalist>
            </StepCard>

            {(dirty || saveNotice) && (
              <div className={`int-savebar${dirty ? " int-savebar--dirty" : ""}`}>
                {dirty ? (
                  <span className="int-savebar-text">
                    <strong>Ungespeicherte Änderungen</strong>
                    {missingPassword && <small>Bei neuer Adresse, neuer Anmeldeart oder neuem Benutzer bitte {secret.accusative} eingeben.</small>}
                  </span>
                ) : <span />}
                <InlineNotice notice={saveNotice} />
                {dirty && (
                  <div className="int-savebar-actions">
                    <button type="button" className="int-btn" onClick={() => void discard()} disabled={locked}>Verwerfen</button>
                    <button type="button" className="int-btn int-btn--primary" onClick={() => void save()} disabled={missingPassword || locked || !!maxItemsError}>
                      {busy === "save" ? "Speichere…" : "Einstellungen speichern"}
                    </button>
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          <section className="int-card" aria-label="Einstellungen">
            <header className="int-card-head">
              <div>
                <h3>Verbindung &amp; Zuordnung</h3>
                <p className="int-sub">Den Zugang richtet eine Person mit dem Recht „Integrationen verwalten“ ein.</p>
              </div>
            </header>
            <div className="int-card-body">
              {config.configured ? (
                <div className="int-readonly">
                  <div>
                    <h4>{meta.classHeading}</h4>
                    <ul>{settings.classMappings.map((item) => <li key={item.className}><code>{item.className}</code> <ArrowRight size={13} aria-hidden="true" /> {typeName(item.componentTypeId)}</li>)}</ul>
                  </div>
                  <div>
                    <h4>{meta.relationHeading}</h4>
                    <ul>{settings.relationMappings.length === 0 ? <li className="muted">keine</li> : settings.relationMappings.map((item) => <li key={item.relationType}><code>{item.relationType}</code> <ArrowRight size={13} aria-hidden="true" /> {connectionName(item.connectionTypeId)}</li>)}</ul>
                  </div>
                  {settings.fieldMappings.length > 0 && (
                    <div>
                      <h4>Felder</h4>
                      <ul>{settings.fieldMappings.map((item) => <li key={item.property}><code>{item.field}</code> <ArrowRight size={13} aria-hidden="true" /> {item.property}</li>)}</ul>
                    </div>
                  )}
                  {settings.filter && <p className="int-help">Filter: <code>{settings.filter}</code></p>}
                </div>
              ) : <p className="muted">Noch nicht eingerichtet.</p>}
            </div>
          </section>
        )}

        <StepCard step={canManage ? 3 : 2} title="Abgleich" label="Abgleich"
          hint={config.canSync ? "Erst Vorschau ansehen, dann bewusst übernehmen. Ohne Bestätigung ändert sich nichts." : "Für den Abgleich ist das Recht „Excel/CSV-Import ausführen“ nötig."}>
          {config.canSync && (
            <div className="int-sync-bar">
              <button type="button" className="int-btn int-btn--primary" onClick={() => void loadPreview()} disabled={!canPreview}>
                <RefreshCw size={15} className={busy === "preview" ? "int-spin" : undefined} />
                {busy === "preview" ? `Lese ${meta.label}…` : preview ? "Vorschau neu laden" : "Vorschau laden"}
              </button>
              {!config.configured && <span className="int-help">Zuerst die Verbindung einrichten und speichern.</span>}
              {config.configured && dirty && <span className="int-help">Erst die geänderten Einstellungen speichern.</span>}
              {preview && <span className="int-help">In {meta.label} gelesen: {preview.source.items} {meta.itemsWord}, {preview.source.relations} Beziehungen.</span>}
            </div>
          )}
          <InlineNotice notice={syncNotice} />

          {preview && (
            <div className="int-preview">
              {preview.warnings.length > 0 && (
                <div className="int-alert"><TriangleAlert size={16} aria-hidden="true" /><ul>{preview.warnings.map((item) => <li key={item}>{item}</li>)}</ul></div>
              )}
              {preview.fileErrors.map((item) => <div key={item} className="error-banner">{item}</div>)}
              {upToDate && !result && (
                <p className="int-uptodate"><CheckCircle2 size={18} aria-hidden="true" /> Alles aktuell: Das Modell entspricht dem Stand in {meta.label}.</p>
              )}
              {upToDate && !result && preview.errorCount > 0 && (
                <p className="int-help">
                  {preview.errorCount === 1 ? "1 Eintrag passt" : `${preview.errorCount} Einträge passen`} nicht zum Metamodell und {preview.errorCount === 1 ? "wird" : "werden"} bei jedem Abgleich übersprungen.
                  Abhilfe: Zuordnung oder Metamodell anpassen.
                </p>
              )}
              {(!upToDate || result || preview.errorCount > 0) && (
                <ImportPlanPreview preview={preview} statusFilter={statusFilter} onStatusFilter={setStatusFilter} sheetLabels={SHEET_LABELS} showRowNumbers={false} />
              )}

              {(preview.removals.length > 0 || preview.removalBlockedReason) && (
                <div className="int-removals">
                  <h4><TriangleAlert size={15} aria-hidden="true" /> Nicht mehr in {meta.label} ({preview.removals.length})</h4>
                  <p>Gelöscht, ausgefiltert oder Klasse nicht mehr zugeordnet. Diese Einträge bleiben im EAM, außer du entfernst sie hier bewusst.</p>
                  {preview.removalBlockedReason && <p className="import-error">{preview.removalBlockedReason}</p>}
                  {preview.removals.length > 0 && (
                    <ul>
                      {preview.removals.slice(0, 200).map((item) => (
                        <li key={item.id}>
                          <span className="import-chip">{item.kind === "component" ? "Komponente" : "Verbindung"}</span>
                          <span>{item.label}</span>
                          {item.attachedConnections > 0 && <span className="muted">mit {item.attachedConnections} Verbindung{item.attachedConnections === 1 ? "" : "en"}</span>}
                          {item.error && <span className="import-error">{item.error}</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                  {preview.removableCount > 0 && !result && (
                    <label className="int-check">
                      <input type="checkbox" checked={removeMissing} onChange={(event) => setRemoveMissing(event.target.checked)} />
                      <span>Diese {preview.removableCount} Einträge aus dem EAM entfernen (auch aus Diagrammen; angehängte Verbindungen werden mit entfernt)</span>
                    </label>
                  )}
                </div>
              )}

              {preview.canCommitValidOnly && !result && (
                <label className="int-check">
                  <input type="checkbox" checked={skipInvalid} onChange={(event) => setSkipInvalid(event.target.checked)} />
                  <span>Fehlerhafte Einträge überspringen und nur die {preview.applicableRows} gültigen übernehmen</span>
                </label>
              )}
              {result && (
                <p className="int-inline-notice int-inline-notice--ok" role="status">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  <span>{result.applied ? `Abgleich übernommen: ${describeImportResult(result).replace("Zeilen", "Einträge").replace(/\.$/, "")}${result.removed > 0 ? `, ${result.removed} entfernt` : ""}.` : "Es gab nichts zu übernehmen."}</span>
                </p>
              )}
              {!result && (preview.canCommit || preview.canCommitValidOnly || preview.removableCount > 0) && (
                <div className="int-commit-bar">
                  <span className="int-help">{commitCount === 0 ? "Wähle oben, was übernommen werden soll." : `${commitCount} Änderung${commitCount === 1 ? "" : "en"} werden ins Modell übernommen.`}</span>
                  <button type="button" className="int-btn int-btn--primary" onClick={() => void commit()} disabled={!canCommit}>
                    {busy === "commit" ? "Übernehme…" : `Übernehmen (${commitCount})`}
                  </button>
                </div>
              )}
            </div>
          )}
        </StepCard>

        {config.syncHistory.length > 0 && <SyncHistory entries={config.syncHistory} />}
      </div>
    </section>
  );
}

/** Integrationsseite mit Umschalter zwischen den angebundenen Quellsystemen. */
export function IntegrationsArea({ sidebarState, onModelChanged }: Omit<Props, "kind" | "switcher">) {
  const [kind, setKind] = useState<IntegrationKind>("servicenow");
  const switcher = (
    <nav className="int-provider-switch" aria-label="Quellsystem">
      {INTEGRATION_KINDS.map((item) => (
        <ProviderTab key={item} kind={item} active={item === kind} onSelect={() => setKind(item)} />
      ))}
    </nav>
  );
  return <IntegrationsView key={kind} kind={kind} switcher={switcher} sidebarState={sidebarState} onModelChanged={onModelChanged} />;
}

function ProviderTab({ kind, active, onSelect }: { kind: IntegrationKind; active: boolean; onSelect: () => void }) {
  const info = useIntegrationInfo(kind);
  const failed = !!info?.lastSyncSummary?.error;
  const status = integrationStatus(info);
  return (
    <button type="button" className={active ? "active" : undefined} aria-pressed={active} onClick={onSelect} title={info?.configured ? status.label : undefined}>
      {PROVIDERS[kind].tabLabel}
      {status.tone === "ok" && <span className="int-provider-state" aria-label="eingerichtet" role="img" />}
      {status.tone === "warn" && <span className="int-provider-state int-provider-state--warn" aria-label={status.label} role="img" />}
      {failed && <span className="tab-alert-dot" role="img" aria-label="Letzter Abgleich fehlgeschlagen" />}
    </button>
  );
}
