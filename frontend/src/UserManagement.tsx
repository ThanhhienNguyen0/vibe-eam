import { useEffect, useMemo, useState } from "react";
import { Copy, Eye, KeyRound, Pencil, Plus, ShieldCheck, Trash2, UserCheck, UserX } from "lucide-react";
import { API_ROOT, apiRequest, type AuthUser } from "./authApi";
import { ROLES, ROLE_DESCRIPTIONS, ROLE_LABELS, displayRoleName, useAccess, type Role } from "./access";
import { systemRoleGrants, type Grant } from "../../backend/src/auth/policy";
import { MATRIX_COLUMNS, grantState, matrixGroups, summarizeGrants, toggleGrant, toggleRow, type MatrixRow } from "./roleMatrix";
import { useConfirm } from "./ConfirmDialog";
import { usePendingEdit } from "./unsavedChanges";

/** #152: eigene Rolle der Firma, wie sie die API liefert. */
export interface CustomRole {
  id: string;
  name: string;
  description: string;
  grants: Grant[];
  version: number;
  userCount?: number;
}

interface TypeRef { id: string; name: string }

interface Props {
  onRoleChanged: () => void;
  /** #155: „Ansicht als …“ starten. */
  onPreview?: (target: AuthUser) => Promise<void>;
  /** Die angemeldete Person (sich selbst kann man nicht deaktivieren). */
  currentUserId?: string;
  componentTypes?: TypeRef[];
  connectionTypes?: TypeRef[];
}

interface Draft {
  /** Bearbeitete Rolle oder null für eine neue. */
  role: CustomRole | null;
  name: string;
  description: string;
  grants: Grant[];
}

const systemLabel = (role: Role) => ROLE_LABELS[role].replace(" (nur lesen)", "");

export default function UserManagement({ onRoleChanged, onPreview, currentUserId, componentTypes = [], connectionTypes = [] }: Props) {
  const { canManageUsers } = useAccess();
  const confirm = useConfirm();
  const [users, setUsers] = useState<AuthUser[]>([]);
  const [roles, setRoles] = useState<CustomRole[]>([]);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<string>("Viewer");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  /** #155: Nutzer, dessen effektive Rechte aufgeklappt sind. */
  const [openRights, setOpenRights] = useState<string | null>(null);

  useEffect(() => {
    if (!canManageUsers) return;
    apiRequest<AuthUser[]>(`${API_ROOT}/users`).then(setUsers).catch((e) => setError(e.message));
    apiRequest<CustomRole[]>(`${API_ROOT}/roles`).then(setRoles).catch((e) => setError(e.message));
  }, [canManageUsers]);
  if (!canManageUsers) return null;

  const roleName = (value: string) => ROLES.includes(value as Role) ? systemLabel(value as Role) : roles.find((item) => item.id === value)?.name ?? "Unbekannte Rolle";

  async function reloadRoles() {
    setRoles(await apiRequest<CustomRole[]>(`${API_ROOT}/roles`));
  }

  async function create(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try {
      const created = await apiRequest<AuthUser>(`${API_ROOT}/users`, { method: "POST", body: JSON.stringify({ email, name, password, role }) });
      setUsers((previous) => [...previous, created]); setEmail(""); setName(""); setRole("Viewer");
      setNotice(`Nutzer ${created.email} mit Rolle „${displayRoleName(created)}“ angelegt.`);
      await reloadRoles();
    } catch (e) { setError(e instanceof Error ? e.message : "Nutzer konnte nicht angelegt werden."); }
    finally { setPassword(""); setBusy(false); }
  }

  async function changeRole(user: AuthUser, next: string) {
    setBusy(true); setError(""); setNotice("");
    try {
      const updated = await apiRequest<AuthUser>(`${API_ROOT}/users/${encodeURIComponent(user.id)}/role`, { method: "PATCH", body: JSON.stringify({ role: next }) });
      setUsers((previous) => previous.map((entry) => entry.id === updated.id ? updated : entry));
      setNotice(`${updated.email} hat jetzt die Rolle „${displayRoleName(updated)}“.`);
      await reloadRoles();
      onRoleChanged();
    } catch (e) { setError(e instanceof Error ? e.message : "Rolle konnte nicht geändert werden."); }
    finally { setBusy(false); }
  }

  async function setActive(user: AuthUser, active: boolean) {
    if (!active && !await confirm({
      title: `${user.name ?? user.email} deaktivieren?`,
      message: "Die Person kann sich danach nicht mehr anmelden, eine laufende Sitzung endet sofort. Ihre bisherigen Änderungen bleiben im Protokoll erhalten. Du kannst das Konto jederzeit wieder aktivieren.",
      confirmLabel: "Deaktivieren",
      tone: "danger"
    })) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const updated = await apiRequest<AuthUser>(`${API_ROOT}/users/${encodeURIComponent(user.id)}/status`, { method: "PATCH", body: JSON.stringify({ active }) });
      setUsers((previous) => previous.map((entry) => entry.id === updated.id ? updated : entry));
      setNotice(`${updated.email} ist ${active ? "wieder aktiv" : "deaktiviert"}.`);
    } catch (e) { setError(e instanceof Error ? e.message : "Status konnte nicht geändert werden."); }
    finally { setBusy(false); }
  }

  async function preview(user: AuthUser) {
    if (!onPreview) return;
    setBusy(true); setError("");
    try { await onPreview(user); } catch (e) { setError(e instanceof Error ? e.message : "„Ansicht als …“ konnte nicht geöffnet werden."); setBusy(false); }
  }

  async function saveRole(next: Draft): Promise<boolean> {
    setBusy(true); setError(""); setNotice("");
    try {
      const body = JSON.stringify({ name: next.name, description: next.description, grants: next.grants });
      const saved = next.role
        ? await apiRequest<CustomRole>(`${API_ROOT}/roles/${encodeURIComponent(next.role.id)}`, { method: "PATCH", headers: { "If-Match": String(next.role.version) }, body })
        : await apiRequest<CustomRole>(`${API_ROOT}/roles`, { method: "POST", body });
      setNotice(next.role ? `Rolle „${saved.name}“ gespeichert.` : `Rolle „${saved.name}“ angelegt. Du kannst sie jetzt Nutzern zuweisen.`);
      setDraft(null);
      await reloadRoles();
      if (next.role) onRoleChanged();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Rolle konnte nicht gespeichert werden.");
      return false;
    } finally { setBusy(false); }
  }

  async function deleteRole(target: CustomRole) {
    const assigned = target.userCount ?? 0;
    if (assigned > 0) {
      setError(`Die Rolle „${target.name}“ ist noch ${assigned === 1 ? "1 Nutzer" : `${assigned} Nutzern`} zugewiesen. Weise zuerst eine andere Rolle zu.`);
      return;
    }
    if (!await confirm({
      title: `Rolle „${target.name}“ löschen?`,
      message: "Die Rolle ist keinem Nutzer zugewiesen. Das Löschen wird im Protokoll festgehalten.",
      confirmLabel: "Rolle löschen",
      tone: "danger"
    })) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await apiRequest<void>(`${API_ROOT}/roles/${encodeURIComponent(target.id)}`, { method: "DELETE", headers: { "If-Match": String(target.version) } });
      setNotice(`Rolle „${target.name}“ gelöscht.`);
      await reloadRoles();
    } catch (e) { setError(e instanceof Error ? e.message : "Rolle konnte nicht gelöscht werden."); }
    finally { setBusy(false); }
  }

  const startNew = (from?: { name: string; grants: readonly Grant[] }) => setDraft({
    role: null,
    name: from ? `${from.name} (Kopie)` : "",
    description: "",
    grants: [...(from?.grants ?? [])]
  });

  const roleOptions = (
    <>
      <optgroup label="Systemrollen">
        {ROLES.map((value) => <option key={value} value={value}>{systemLabel(value)}</option>)}
      </optgroup>
      {roles.length > 0 && (
        <optgroup label="Eigene Rollen">
          {roles.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </optgroup>
      )}
    </>
  );

  return <section className="home-view user-management" aria-label="Nutzerverwaltung">
    <h2>Nutzerverwaltung</h2>
    <p className="muted">Nutzer anlegen, Rollen zuweisen und eigene Rollen mit genau den Rechten anlegen, die ein Team braucht. Lesen dürfen alle Rollen; geprüft wird jede Änderung auf dem Server.</p>
    {error && <div role="alert" className="error-banner">{error}</div>}
    {notice && <div role="status" className="user-notice">{notice}</div>}

    <div className="um-section-head">
      <h3>Rollen</h3>
      {!draft && <button type="button" className="um-primary" onClick={() => startNew()} disabled={busy}><Plus size={14} /> Neue Rolle</button>}
    </div>

    {draft ? (
      <RoleEditor
        draft={draft}
        busy={busy}
        componentTypes={componentTypes}
        connectionTypes={connectionTypes}
        templates={[
          ...ROLES.map((value) => ({ key: value, label: `Systemrolle ${systemLabel(value)}`, grants: systemRoleGrants(value) })),
          ...roles.filter((item) => item.id !== draft.role?.id).map((item) => ({ key: item.id, label: `Eigene Rolle ${item.name}`, grants: item.grants }))
        ]}
        onSave={saveRole}
        onCancel={() => setDraft(null)}
      />
    ) : (
      <div className="role-guide" aria-label="Rollen und Rechte">
        {ROLES.map((value) => <div key={value} className="role-guide-card">
          <strong><ShieldCheck size={14} aria-hidden="true" /> {systemLabel(value)} <span className="um-badge">Systemrolle</span></strong>
          <span>{ROLE_DESCRIPTIONS[value]}</span>
          <span className="um-count">{users.filter((user) => user.role === value).length} Nutzer</span>
          <div className="um-card-actions">
            <button type="button" onClick={() => startNew({ name: systemLabel(value), grants: systemRoleGrants(value) })} title="Neue Rolle mit diesen Rechten als Ausgangspunkt anlegen"><Copy size={13} /> Als Vorlage</button>
          </div>
        </div>)}
        {roles.map((item) => <div key={item.id} className="role-guide-card role-guide-card--custom">
          <strong>{item.name} <span className="um-badge um-badge--custom">Eigene Rolle</span></strong>
          {item.description && <span>{item.description}</span>}
          <ul className="um-summary">
            {summarizeGrants(item.grants).map((line) => <li key={line}>{line}</li>)}
            {item.grants.length === 0 && <li>Nur lesen</li>}
          </ul>
          <span className="um-count">{item.userCount ?? 0} Nutzer</span>
          <div className="um-card-actions">
            <button type="button" onClick={() => setDraft({ role: item, name: item.name, description: item.description, grants: [...item.grants] })} disabled={busy}><Pencil size={13} /> Bearbeiten</button>
            <button type="button" onClick={() => startNew(item)} disabled={busy}><Copy size={13} /> Kopieren</button>
            <button type="button" className="um-danger" onClick={() => void deleteRole(item)} disabled={busy} title={(item.userCount ?? 0) > 0 ? "Noch zugewiesen – zuerst eine andere Rolle vergeben" : "Rolle löschen"}><Trash2 size={13} /> Löschen</button>
          </div>
        </div>)}
      </div>
    )}

    <h3>Nutzer</h3>
    <div className="um-table-wrap">
    <table className="um-users"><thead><tr><th>Name</th><th>E-Mail</th><th>Rolle</th><th>Status</th><th><span className="sb-sr-only">Aktionen</span></th></tr></thead><tbody>
      {users.map((user) => {
        const inactive = user.active === false;
        const self = user.id === currentUserId;
        const rights = summarizeGrants(user.permissions);
        return [
          <tr key={user.id} className={inactive ? "um-inactive" : undefined}>
            <td>{user.name ?? "—"}{self && <span className="um-badge um-self">Du</span>}</td>
            <td>{user.email}</td>
            <td>
              <select aria-label={`Rolle für ${user.email}`} disabled={busy || self} value={user.role} onChange={(e) => void changeRole(user, e.target.value)}
                title={self ? "Die eigene Rolle kann nur eine andere Person mit Admin-Rechten ändern." : undefined}>
                {roleOptions}
              </select>
            </td>
            <td><span className={`um-status${inactive ? " um-status--off" : ""}`}>{inactive ? "Deaktiviert" : "Aktiv"}</span></td>
            <td className="um-actions">
              <button type="button" aria-expanded={openRights === user.id} onClick={() => setOpenRights(openRights === user.id ? null : user.id)}><KeyRound size={13} /> Rechte</button>
              {!self && onPreview && <button type="button" disabled={busy || inactive} onClick={() => void preview(user)} title="Die App so sehen wie diese Person – nur lesend"><Eye size={13} /> Ansicht als</button>}
              {!self && (inactive
                ? <button type="button" disabled={busy} onClick={() => void setActive(user, true)}><UserCheck size={13} /> Aktivieren</button>
                : <button type="button" className="um-danger" disabled={busy} onClick={() => void setActive(user, false)}><UserX size={13} /> Deaktivieren</button>)}
            </td>
          </tr>,
          openRights === user.id && (
            <tr key={`${user.id}-rights`} className="um-rights-row">
              <td colSpan={5}>
                <strong>Effektive Rechte von {user.name ?? user.email}</strong>
                <span className="muted"> · über {user.systemRole ? "die Systemrolle" : "die eigene Rolle"} „{displayRoleName(user)}“ · lesen darf jede Rolle alles</span>
                {rights.length > 0
                  ? <ul className="um-summary">{rights.map((line) => <li key={line}>{line}</li>)}</ul>
                  : <p className="muted">Nur lesen.</p>}
              </td>
            </tr>
          )
        ];
      })}
    </tbody></table>
    </div>
    <form className="sb-form um-create" onSubmit={create}>
      <h3>Lokalen Nutzer anlegen</h3>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" /></label>
      <label>E-Mail<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="off" /></label>
      <label>Initiales Passwort<input type="password" minLength={8} required value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" /></label>
      <label>Rolle<select aria-label="Rolle des neuen Nutzers" value={role} onChange={(e) => setRole(e.target.value)}>{roleOptions}</select></label>
      <p className="muted um-hint">Gewählt: {roleName(role)}</p>
      <button disabled={busy}>Nutzer anlegen</button>
    </form>
  </section>;
}

/** #152: Rollen-Editor mit CRUD-Matrix je Komponenten- und Verbindungstyp. */
function RoleEditor({ draft, busy, componentTypes, connectionTypes, templates, onSave, onCancel }: {
  draft: Draft;
  busy: boolean;
  componentTypes: TypeRef[];
  connectionTypes: TypeRef[];
  templates: Array<{ key: string; label: string; grants: readonly Grant[] }>;
  onSave: (draft: Draft) => Promise<boolean>;
  onCancel: () => void;
}) {
  const { can } = useAccess();
  const [name, setName] = useState(draft.name);
  const [description, setDescription] = useState(draft.description);
  const [grants, setGrants] = useState<Grant[]>(draft.grants);
  const groups = useMemo(() => matrixGroups(componentTypes, connectionTypes), [componentTypes, connectionTypes]);
  const dirty = name !== draft.name || description !== draft.description || grants.join() !== draft.grants.join();
  const nameError = name.trim() ? null : "Bitte einen Namen für die Rolle eingeben.";
  const current = { ...draft, name: name.trim(), description: description.trim(), grants };

  usePendingEdit(dirty ? {
    label: draft.role ? `der Rolle „${draft.role.name}“` : "der neuen Rolle",
    canSave: !nameError,
    blockedReason: nameError ?? undefined,
    save: () => onSave(current),
    scope: "page"
  } : null);

  // Keine Rechteausweitung: was man selbst nicht darf, kann man auch nicht vergeben (prüft auch der Server).
  const attainable = (row: MatrixRow, action: MatrixRow["actions"][number]) => can(row.resource, action, row.typeId === "*" ? undefined : row.typeId)
    && (row.typeId !== "*" || can(row.resource, action, "*"));

  const cell = (row: MatrixRow, action: MatrixRow["actions"][number]) => {
    const state = grantState(grants, row.resource, action, row.typeId);
    const allowed = attainable(row, action);
    return (
      <input
        type="checkbox"
        checked={state.checked}
        disabled={busy || state.viaAll || state.implied || !allowed}
        title={state.implied ? "In „Löschen“ enthalten" : state.viaAll ? "Über „Alle Typen“ erlaubt" : !allowed ? "Dieses Recht hast du selbst nicht" : undefined}
        aria-label={`${row.label}: ${MATRIX_COLUMNS.find((column) => column.action === action)?.label ?? "Erlaubt"}`}
        onChange={(event) => setGrants(toggleGrant(grants, row.resource, action, row.typeId, event.target.checked))}
      />
    );
  };

  return (
    <form className="role-editor" onSubmit={(event) => { event.preventDefault(); if (!nameError) void onSave(current); }}>
      <div className="role-editor-head">
        <h4>{draft.role ? `Rolle „${draft.role.name}“ bearbeiten` : "Neue Rolle"}</h4>
        <label className="role-editor-template">Rechte übernehmen von
          <select value="" onChange={(event) => {
            const template = templates.find((item) => item.key === event.target.value);
            if (template) setGrants([...template.grants]);
          }}>
            <option value="">– Vorlage wählen –</option>
            {templates.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
          </select>
        </label>
      </div>
      <div className="role-editor-fields">
        <label>Name<input value={name} maxLength={60} onChange={(event) => setName(event.target.value)} aria-invalid={nameError ? true : undefined} placeholder="z. B. Applikationsarchitekt" /></label>
        <label>Beschreibung<input value={description} maxLength={300} onChange={(event) => setDescription(event.target.value)} placeholder="Wofür ist die Rolle da?" /></label>
      </div>
      {nameError && dirty && <p className="sb-field-error" role="alert">{nameError}</p>}
      <p className="muted role-editor-note">Lesen dürfen alle Rollen. Hier legst du fest, was die Rolle <strong>anlegen, bearbeiten und löschen</strong> darf. <strong>Eigene löschen</strong> erlaubt nur das Löschen von Elementen, die die Person selbst angelegt hat; „Löschen“ schließt das ein.</p>

      <table className="role-matrix">
        <thead>
          <tr><th scope="col">Bereich</th>{MATRIX_COLUMNS.map((column) => <th key={column.action} scope="col" title={column.hint}>{column.label}</th>)}<th scope="col"><span className="sb-sr-only">Ganze Zeile</span></th></tr>
        </thead>
        {groups.map((group) => (
          <tbody key={group.title}>
            <tr className="role-matrix-group"><th colSpan={MATRIX_COLUMNS.length + 2} scope="rowgroup">{group.title}{group.hint && <span className="muted"> · {group.hint}</span>}</th></tr>
            {group.rows.map((row) => {
              const single = row.actions.length === 1 && !["update"].includes(row.actions[0]);
              const rowOn = row.actions.every((action) => grantState(grants, row.resource, action, row.typeId).checked);
              return (
                <tr key={row.key} className={row.nested ? "role-matrix-nested" : row.typeId === "*" ? "role-matrix-all" : undefined}>
                  <th scope="row">{row.label}</th>
                  {single
                    ? <td colSpan={MATRIX_COLUMNS.length} className="role-matrix-single">{cell(row, row.actions[0])} <span className="muted">erlaubt</span></td>
                    : MATRIX_COLUMNS.map((column) => <td key={column.action}>{row.actions.includes(column.action) ? cell(row, column.action) : <span className="muted" aria-hidden="true">–</span>}</td>)}
                  <td>
                    {!single && (
                      <button type="button" className="role-matrix-row-btn" disabled={busy || !row.actions.every((action) => attainable(row, action))} onClick={() => setGrants(toggleRow(grants, row, !rowOn))}>
                        {rowOn ? "Keine" : "Alle"}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        ))}
      </table>

      <div className="role-editor-summary" aria-live="polite">
        <strong>Zusammenfassung:</strong>
        {summarizeGrants(grants).length > 0
          ? <ul>{summarizeGrants(grants).map((line) => <li key={line}>{line}</li>)}</ul>
          : <span className="muted"> nur lesen</span>}
      </div>
      <div className="role-editor-actions">
        <button type="button" onClick={onCancel} disabled={busy}>Abbrechen</button>
        <button type="submit" className="um-primary" disabled={busy || !!nameError || (!dirty && !!draft.role)}>{draft.role ? "Rolle speichern" : "Rolle anlegen"}</button>
      </div>
    </form>
  );
}
