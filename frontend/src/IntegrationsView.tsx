import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, Plug, Plus, RefreshCw, Trash2, TriangleAlert } from "lucide-react";
import { ImportPlanPreview, describeImportResult } from "./ImportDialog";
import {
  CLASS_SUGGESTIONS,
  RELATION_SUGGESTIONS,
  integrationApi,
  type ServiceNowConfig,
  type ServiceNowForm,
  type ServiceNowPreview,
  type ServiceNowSettings
} from "./integrationApi";
import { usePendingEdit } from "./unsavedChanges";
import type { RowStatus } from "./transferApi";
import type { SidebarState } from "./Sidebar/sidebarTypes";

interface Props {
  sidebarState: Pick<SidebarState, "componentTypes" | "connectionTypes">;
  /** Nach einer Übernahme das Modell neu laden. */
  onModelChanged: () => Promise<void> | void;
}

const SHEET_LABELS = { elements: "Komponente", relations: "Verbindung" } as const;

const message = (cause: unknown, fallback: string) => (cause instanceof Error && cause.message ? cause.message : fallback);

function formatDate(value: string | null): string {
  if (!value) return "";
  return new Date(value).toLocaleString("de-DE", { dateStyle: "medium", timeStyle: "short" });
}

/** Unterschied zwischen Formular und gespeichertem Stand (Passwort zählt, sobald etwas eingegeben ist). */
export function integrationDirty(config: ServiceNowConfig | null, form: ServiceNowForm, settings: ServiceNowSettings | null): boolean {
  if (!config || !settings) return false;
  if (!config.configured) return form.instanceUrl.trim() !== "" || form.username.trim() !== "" || form.password !== "";
  return form.instanceUrl.trim() !== config.instanceUrl || form.username.trim() !== config.username || form.password !== ""
    || JSON.stringify(settings) !== JSON.stringify(config.settings);
}

/**
 * #157: ServiceNow-CMDB anbinden. Verwaltende hinterlegen Zugang und Zuordnung; wer importieren darf,
 * gleicht ab – immer erst als Vorschau, dann bewusst übernehmen.
 */
export default function IntegrationsView({ sidebarState, onModelChanged }: Props) {
  const [config, setConfig] = useState<ServiceNowConfig | null>(null);
  const [form, setForm] = useState<ServiceNowForm>({ instanceUrl: "", username: "", password: "" });
  const [settings, setSettings] = useState<ServiceNowSettings | null>(null);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<"" | "load" | "save" | "test" | "preview" | "commit">("load");
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [preview, setPreview] = useState<ServiceNowPreview | null>(null);
  const [result, setResult] = useState<(ServiceNowPreview & { applied: boolean; removed: number }) | null>(null);
  const [skipInvalid, setSkipInvalid] = useState(false);
  const [removeMissing, setRemoveMissing] = useState(false);
  const [statusFilter, setStatusFilter] = useState<RowStatus | "all">("all");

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
  }, [apply]);

  useEffect(() => { void load(); }, [load]);

  const componentTypes = useMemo(() => sidebarState.componentTypes.filter((type) => !type.isAbstract), [sidebarState.componentTypes]);
  const dirty = integrationDirty(config, form, settings);
  const canManage = !!config?.canManage;
  const oauth = settings?.authMode === "oauth";
  const secretLabel = oauth ? "Client-Secret" : "Passwort";
  const missingPassword = !!config && !!settings && (!config.hasPassword || form.instanceUrl.trim() !== config.instanceUrl
    || form.username.trim() !== config.username || settings.authMode !== config.settings.authMode) && !form.password;

  async function save(): Promise<boolean> {
    if (!config || !settings) return false;
    setBusy("save");
    setNotice(null);
    try {
      await integrationApi.save({ ...form, instanceUrl: form.instanceUrl.trim(), username: form.username.trim() }, settings, config.version);
      apply(await integrationApi.get());
      setPreview(null);
      setResult(null);
      setNotice({ tone: "ok", text: `Gespeichert. Das ${secretLabel} liegt verschlüsselt auf dem Server.` });
      return true;
    } catch (cause) {
      setNotice({ tone: "error", text: message(cause, "Speichern fehlgeschlagen.") });
      return false;
    } finally {
      setBusy("");
    }
  }

  usePendingEdit(dirty && canManage ? {
    label: "der ServiceNow-Einstellungen",
    canSave: !missingPassword,
    blockedReason: missingPassword ? `Bitte das ${secretLabel} eingeben.` : undefined,
    save,
    scope: "page"
  } : null);

  async function testConnection() {
    setBusy("test");
    setNotice(null);
    try {
      const response = await integrationApi.test({ ...form, instanceUrl: form.instanceUrl.trim(), username: form.username.trim() }, settings?.authMode ?? "basic");
      setNotice({ tone: "ok", text: response.message });
    } catch (cause) {
      setNotice({ tone: "error", text: message(cause, "Der Verbindungstest ist fehlgeschlagen.") });
    } finally {
      setBusy("");
    }
  }

  async function loadPreview() {
    setBusy("preview");
    setNotice(null);
    setPreview(null);
    setResult(null);
    setSkipInvalid(false);
    setRemoveMissing(false);
    setStatusFilter("all");
    try {
      setPreview(await integrationApi.preview());
    } catch (cause) {
      setNotice({ tone: "error", text: message(cause, "ServiceNow konnte nicht gelesen werden.") });
    } finally {
      setBusy("");
    }
  }

  async function commit() {
    if (!preview) return;
    setBusy("commit");
    setNotice(null);
    try {
      const committed = await integrationApi.commit(preview, skipInvalid, removeMissing && preview.removableCount > 0);
      setResult(committed);
      await onModelChanged();
      apply(await integrationApi.get());
    } catch (cause) {
      setNotice({ tone: "error", text: message(cause, "Die Übernahme ist fehlgeschlagen.") });
    } finally {
      setBusy("");
    }
  }

  const updateSettings = (change: Partial<ServiceNowSettings>) => setSettings((current) => (current ? { ...current, ...change } : current));

  if (loadError) return <section className="home-view integrations-view"><div className="error-banner" role="alert">{loadError}</div></section>;
  if (!config || !settings) return <section className="home-view integrations-view"><p className="muted">Lade Integrationen…</p></section>;

  const readOnly = !canManage;
  const canPreview = config.canSync && config.configured && !dirty && busy === "";
  const removing = !!preview && removeMissing && preview.removableCount > 0;
  const importReady = !!preview && (preview.canCommit || (preview.canCommitValidOnly && skipInvalid) || (preview.errorCount === 0 && removing));
  const canCommit = !!preview && !result && busy === "" && importReady && (preview.applicableRows > 0 || removing);
  const commitCount = (preview?.applicableRows ?? 0) + (removing ? preview!.removableCount : 0);
  const lastAttemptFailed = !!config.lastSyncSummary?.error;

  return (
    <section className="home-view integrations-view" aria-label="Integrationen">
      <header className="integrations-head">
        <div>
          <h2><Plug size={18} /> ServiceNow CMDB</h2>
          <p className="muted">
            Übernimmt Anwendungen, Server, Datenbanken und ihre Abhängigkeiten aus der CMDB ins Architekturmodell.
            Die Schnittstelle liest nur – in ServiceNow wird nichts verändert. Bereits übernommene Elemente werden über
            die ServiceNow-ID wiedererkannt und aktualisiert, nicht doppelt angelegt.
          </p>
        </div>
        <span className={`integrations-status${config.configured ? " integrations-status--ok" : ""}`}>
          {config.configured ? "Eingerichtet" : "Nicht eingerichtet"}
        </span>
      </header>
      {config.configured && (
        <p className="integrations-meta">
          {config.instanceUrl}
          {config.lastSyncAt ? ` · Letzter Abgleich ${formatDate(config.lastSyncAt)}` : " · Noch kein Abgleich"}
          {config.lastSyncSummary && !lastAttemptFailed ? ` (${config.lastSyncSummary.created ?? 0} neu, ${config.lastSyncSummary.changed ?? 0} geändert${config.lastSyncSummary.removed ? `, ${config.lastSyncSummary.removed} entfernt` : ""}${config.lastSyncSummary.automatic ? ", automatisch" : ""})` : ""}
          {config.settings.autoSync ? " · Täglicher Abgleich an" : ""}
        </p>
      )}
      {lastAttemptFailed && (
        <div className="import-warning-box" role="status"><TriangleAlert size={14} /><span>Letzter {config.lastSyncSummary?.automatic ? "automatischer " : ""}Abgleich fehlgeschlagen{config.lastSyncSummary?.attemptedAt ? ` (${formatDate(config.lastSyncSummary.attemptedAt)})` : ""}: {config.lastSyncSummary?.error}</span></div>
      )}

      {notice && (
        <div className={notice.tone === "ok" ? "user-notice" : "error-banner"} role={notice.tone === "ok" ? "status" : "alert"}>{notice.text}</div>
      )}

      <div className="integrations-grid">
        <fieldset className="integrations-card" disabled={readOnly || busy !== ""}>
          <legend>Zugang</legend>
          {readOnly && <p className="muted">Den Zugang richtet eine Person mit dem Recht „Integrationen verwalten“ ein.</p>}
          <label>Adresse der Instanz
            <input value={form.instanceUrl} placeholder="https://firma.service-now.com" onChange={(event) => setForm({ ...form, instanceUrl: event.target.value })} />
          </label>
          {!readOnly && (
            <>
              <div className="integrations-auth" role="radiogroup" aria-label="Anmeldeart">
                <label><input type="radio" name="sn-auth" checked={!oauth} onChange={() => updateSettings({ authMode: "basic" })} /> Benutzer &amp; Passwort</label>
                <label><input type="radio" name="sn-auth" checked={oauth} onChange={() => updateSettings({ authMode: "oauth" })} /> OAuth (Client Credentials)</label>
              </div>
              <label>{oauth ? "Client-ID (OAuth-Anwendung in ServiceNow)" : "Benutzer (Integrationskonto, nur Leserechte)"}
                <input value={form.username} autoComplete="off" onChange={(event) => setForm({ ...form, username: event.target.value })} />
              </label>
              <label>{secretLabel}
                <input
                  type="password"
                  value={form.password}
                  autoComplete="new-password"
                  placeholder={config.hasPassword ? "gespeichert – leer lassen zum Beibehalten" : ""}
                  onChange={(event) => setForm({ ...form, password: event.target.value })}
                />
              </label>
              <div className="integrations-actions">
                <button type="button" onClick={() => void testConnection()} disabled={missingPassword || !form.instanceUrl.trim() || !form.username.trim()}>
                  {busy === "test" ? "Teste…" : "Verbindung testen"}
                </button>
              </div>
            </>
          )}
        </fieldset>

        <fieldset className="integrations-card" disabled={readOnly || busy !== ""}>
          <legend>Zuordnung</legend>
          <table className="integrations-map">
            <thead><tr><th>CI-Klasse (Tabelle)</th><th>wird zu Komponententyp</th><th aria-label="Aktionen" /></tr></thead>
            <tbody>
              {settings.classMappings.map((mapping, index) => (
                <tr key={index}>
                  <td><input aria-label="CI-Klasse" list="sn-classes" value={mapping.className} onChange={(event) => updateSettings({ classMappings: settings.classMappings.map((item, i) => (i === index ? { ...item, className: event.target.value } : item)) })} /></td>
                  <td>
                    <select aria-label="Komponententyp" value={mapping.componentTypeId} onChange={(event) => updateSettings({ classMappings: settings.classMappings.map((item, i) => (i === index ? { ...item, componentTypeId: event.target.value } : item)) })}>
                      {!componentTypes.some((type) => type.id === mapping.componentTypeId) && <option value={mapping.componentTypeId}>– bitte wählen –</option>}
                      {componentTypes.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
                    </select>
                  </td>
                  <td><button type="button" className="integrations-remove" aria-label={`${mapping.className || "Zeile"} entfernen`} onClick={() => updateSettings({ classMappings: settings.classMappings.filter((_, i) => i !== index) })}><Trash2 size={14} /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
          {!readOnly && <button type="button" className="integrations-add" onClick={() => updateSettings({ classMappings: [...settings.classMappings, { className: "", componentTypeId: componentTypes[0]?.id ?? "" }] })}><Plus size={14} /> CI-Klasse</button>}

          <table className="integrations-map">
            <thead><tr><th>Beziehungstyp</th><th>wird zu Verbindungstyp</th><th aria-label="Aktionen" /></tr></thead>
            <tbody>
              {settings.relationMappings.map((mapping, index) => (
                <tr key={index}>
                  <td><input aria-label="Beziehungstyp" list="sn-relations" value={mapping.relationType} onChange={(event) => updateSettings({ relationMappings: settings.relationMappings.map((item, i) => (i === index ? { ...item, relationType: event.target.value } : item)) })} /></td>
                  <td>
                    <select aria-label="Verbindungstyp" value={mapping.connectionTypeId} onChange={(event) => updateSettings({ relationMappings: settings.relationMappings.map((item, i) => (i === index ? { ...item, connectionTypeId: event.target.value } : item)) })}>
                      {!sidebarState.connectionTypes.some((type) => type.id === mapping.connectionTypeId) && <option value={mapping.connectionTypeId}>– bitte wählen –</option>}
                      {sidebarState.connectionTypes.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
                    </select>
                  </td>
                  <td><button type="button" className="integrations-remove" aria-label={`${mapping.relationType || "Zeile"} entfernen`} onClick={() => updateSettings({ relationMappings: settings.relationMappings.filter((_, i) => i !== index) })}><Trash2 size={14} /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
          {!readOnly && <button type="button" className="integrations-add" onClick={() => updateSettings({ relationMappings: [...settings.relationMappings, { relationType: "", connectionTypeId: sidebarState.connectionTypes[0]?.id ?? "" }] })}><Plus size={14} /> Beziehungstyp</button>}

          <div className="integrations-row">
            <label>Filter (Encoded Query, optional)
              <input value={settings.filter} placeholder="z. B. operational_status=1" onChange={(event) => updateSettings({ filter: event.target.value })} />
            </label>
            <label>Höchstens CIs
              <input type="number" min={1} max={5000} value={settings.maxItems} onChange={(event) => updateSettings({ maxItems: Number(event.target.value) })} />
            </label>
          </div>
          <label className="integrations-check">
            <input type="checkbox" checked={settings.autoSync} onChange={(event) => updateSettings({ autoSync: event.target.checked })} />
            <span>Täglich automatisch abgleichen <span className="muted">– übernimmt nur gültige Einträge, entfernt nie etwas, steht im Protokoll als „ServiceNow-Abgleich (automatisch)“</span></span>
          </label>
          <datalist id="sn-classes">{CLASS_SUGGESTIONS.map((item) => <option key={item} value={item} />)}</datalist>
          <datalist id="sn-relations">{RELATION_SUGGESTIONS.map((item) => <option key={item} value={item} />)}</datalist>
        </fieldset>
      </div>

      {canManage && (
        <div className="integrations-actions integrations-save">
          <button type="button" className="catalog-primary" onClick={() => void save()} disabled={!dirty || missingPassword || busy !== ""}>
            {busy === "save" ? "Speichere…" : "Einstellungen speichern"}
          </button>
          {dirty && <button type="button" onClick={() => apply(config)} disabled={busy !== ""}>Verwerfen</button>}
          {dirty && missingPassword && <span className="muted">Bei neuer Adresse, neuer Anmeldeart oder neuem Benutzer bitte das {secretLabel} eingeben.</span>}
        </div>
      )}

      <section className="integrations-card integrations-sync" aria-label="Abgleich">
        <div className="um-section-head">
          <h3>Abgleich</h3>
          {config.canSync && (
            <button type="button" onClick={() => void loadPreview()} disabled={!canPreview}>
              <RefreshCw size={14} /> {busy === "preview" ? "Lese ServiceNow…" : preview ? "Vorschau neu laden" : "Vorschau laden"}
            </button>
          )}
        </div>
        {!config.canSync && <p className="muted">Für den Abgleich ist das Recht „Excel/CSV-Import ausführen“ nötig.</p>}
        {config.canSync && !config.configured && <p className="muted">Zuerst den Zugang einrichten und speichern.</p>}
        {config.canSync && config.configured && dirty && <p className="muted">Erst die geänderten Einstellungen speichern.</p>}
        {config.canSync && config.configured && !dirty && !preview && busy !== "preview" && (
          <p className="muted">Die Vorschau zeigt, was neu angelegt oder geändert würde. Übernommen wird erst nach Bestätigung.</p>
        )}

        {preview && (
          <>
            <p className="integrations-meta">In ServiceNow gelesen: {preview.source.items} CIs, {preview.source.relations} Beziehungen.</p>
            {preview.warnings.length > 0 && (
              <div className="import-warning-box"><TriangleAlert size={14} /><ul>{preview.warnings.map((item) => <li key={item}>{item}</li>)}</ul></div>
            )}
            {preview.fileErrors.map((item) => <div key={item} className="error-banner">{item}</div>)}
            <ImportPlanPreview preview={preview} statusFilter={statusFilter} onStatusFilter={setStatusFilter} sheetLabels={SHEET_LABELS} showRowNumbers={false} />
            {!preview.canCommit && !preview.canCommitValidOnly && preview.errorCount === 0 && preview.removals.length === 0 && !result && (
              <p className="import-note"><CheckCircle2 size={14} /> Alles aktuell: Das Modell entspricht dem Stand in ServiceNow.</p>
            )}
            {(preview.removals.length > 0 || preview.removalBlockedReason) && (
              <div className="integrations-removals">
                <h4>Nicht mehr in ServiceNow ({preview.removals.length})</h4>
                <p className="muted">Gelöscht, ausgefiltert oder Klasse nicht mehr zugeordnet. Diese Einträge bleiben im EAM, außer du entfernst sie hier bewusst.</p>
                {preview.removalBlockedReason && <p className="import-error">{preview.removalBlockedReason}</p>}
                {preview.removals.length > 0 && (
                  <ul>
                    {preview.removals.slice(0, 200).map((item) => (
                      <li key={item.id}>
                        <span className="import-chip">{item.kind === "component" ? "Komponente" : "Verbindung"}</span> {item.label}
                        {item.attachedConnections > 0 && <span className="muted"> – mit {item.attachedConnections} Verbindung{item.attachedConnections === 1 ? "" : "en"}</span>}
                        {item.error && <span className="import-error"> – {item.error}</span>}
                      </li>
                    ))}
                  </ul>
                )}
                {preview.removableCount > 0 && !result && (
                  <label className="import-skip">
                    <input type="checkbox" checked={removeMissing} onChange={(event) => setRemoveMissing(event.target.checked)} />
                    Diese {preview.removableCount} Einträge aus dem EAM entfernen (auch aus Diagrammen; angehängte Verbindungen werden mit entfernt)
                  </label>
                )}
              </div>
            )}
            {preview.canCommitValidOnly && !result && (
              <label className="import-skip">
                <input type="checkbox" checked={skipInvalid} onChange={(event) => setSkipInvalid(event.target.checked)} />
                Fehlerhafte Einträge überspringen und nur die {preview.applicableRows} gültigen übernehmen
              </label>
            )}
            {result && (
              <p className="import-success" role="status"><CheckCircle2 size={16} /> {result.applied ? `Abgleich übernommen: ${describeImportResult(result).replace("Zeilen", "Einträge").replace(/\.$/, "")}${result.removed > 0 ? `, ${result.removed} entfernt` : ""}.` : "Es gab nichts zu übernehmen."}</p>
            )}
            {!result && (preview.canCommit || preview.canCommitValidOnly || preview.removableCount > 0) && (
              <div className="integrations-actions">
                <button type="button" className="catalog-primary" onClick={() => void commit()} disabled={!canCommit}>
                  {busy === "commit" ? "Übernehme…" : `Übernehmen (${commitCount})`}
                </button>
              </div>
            )}
          </>
        )}
      </section>
    </section>
  );
}
