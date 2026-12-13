import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, X } from "lucide-react";

/**
 * #110: Unsaved edits in the detail panel must not get lost when the selection changes.
 * The open editor registers its pending edit; every selection change goes through `guard`.
 * With pending edits the user decides: save, discard or cancel (keeps selection and input).
 */

export interface PendingEdit {
  /** What is being edited, e.g. „ERP System“. */
  label: string;
  /** False while the input cannot be saved (e.g. name missing); then only discard/cancel are offered. */
  canSave: boolean;
  /** Why saving is not possible right now (shown in the dialog). */
  blockedReason?: string;
  /** Saves the edit. Resolves true only if it was saved; false keeps the user in the editor. */
  save: () => Promise<boolean>;
  /**
   * Wo der Entwurf liegt: im Detail-Panel (Standard – zählt nur, wenn sich die Auswahl ändert) oder auf
   * einer eigenen Seite wie dem Rollen-Editor (zählt bei jedem Wegnavigieren).
   */
  scope?: "panel" | "page";
}

export interface GuardOptions {
  /** Nur Entwürfe auf Seiten berücksichtigen (z. B. Bereichswechsel ohne Auswahländerung). */
  pageOnly?: boolean;
}

export type LeaveChoice = "save" | "discard" | "cancel";

/** Decides whether a selection change may happen. Pure, so it can be tested without a DOM. */
export async function confirmLeave(
  pending: PendingEdit | null,
  ask: (pending: PendingEdit) => Promise<LeaveChoice>
): Promise<boolean> {
  if (!pending) return true;
  const choice = await ask(pending);
  if (choice === "discard") return true;
  if (choice === "cancel" || !pending.canSave) return false;
  try {
    return await pending.save();
  } catch {
    return false;
  }
}

interface UnsavedChangesApi {
  register: (token: symbol, edit: PendingEdit | null) => void;
  /** Runs `action` right away without pending edits, otherwise only after save/discard. Resolves whether it ran. */
  guard: (action: () => void, options?: GuardOptions) => Promise<boolean>;
}

const passThrough: UnsavedChangesApi = {
  register: () => undefined,
  guard: async (action) => {
    action();
    return true;
  }
};

const UnsavedChangesContext = createContext<UnsavedChangesApi>(passThrough);

/** Guard for selection changes: `guard(() => select(next))`. */
export function useUnsavedGuard(): UnsavedChangesApi["guard"] {
  return useContext(UnsavedChangesContext).guard;
}

/** Called by an editor with its pending edit, or `null` when nothing is unsaved. */
export function usePendingEdit(edit: PendingEdit | null): void {
  const { register } = useContext(UnsavedChangesContext);
  const token = useRef(Symbol("pending-edit")).current;
  const latest = useRef(edit);
  latest.current = edit;
  const active = edit !== null;
  const label = edit?.label ?? "";
  const canSave = edit?.canSave ?? false;
  const blockedReason = edit?.blockedReason;
  const scope = edit?.scope ?? "panel";

  useEffect(() => {
    register(token, active
      ? { label, canSave, blockedReason, scope, save: () => latest.current?.save() ?? Promise.resolve(true) }
      : null);
  }, [register, token, active, label, canSave, blockedReason, scope]);

  useEffect(() => () => register(token, null), [register, token]);
}

function LeaveDialog({ pending, onChoose }: { pending: PendingEdit; onChoose: (choice: LeaveChoice) => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    cancelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onChoose("cancel");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onChoose]);

  return (
    <div className="diagram-suggestion-overlay" onPointerDown={(event) => event.target === event.currentTarget && !saving && onChoose("cancel")}>
      <div
        className="diagram-suggestion-card confirm-dialog unsaved-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="unsaved-dialog-title"
        aria-describedby="unsaved-dialog-message"
      >
        <div className="diagram-suggestion-header">
          <strong id="unsaved-dialog-title" className="confirm-dialog-title">
            <AlertTriangle size={18} className="unsaved-dialog-icon" aria-hidden="true" />
            Ungespeicherte Änderungen
          </strong>
          <button className="sb-close-btn" aria-label="Abbrechen" disabled={saving} onClick={() => onChoose("cancel")}><X size={14} /></button>
        </div>
        <p id="unsaved-dialog-message" className="confirm-dialog-message">
          Deine Änderungen an {pending.label} sind noch nicht gespeichert. Was soll damit passieren?
        </p>
        {!pending.canSave && pending.blockedReason && (
          <p className="sb-field-error unsaved-dialog-blocked">Speichern geht gerade nicht: {pending.blockedReason}</p>
        )}
        <div className="diagram-suggestion-actions confirm-dialog-actions">
          <button ref={cancelRef} disabled={saving} onClick={() => onChoose("cancel")}>Abbrechen</button>
          <button className="unsaved-dialog-discard-btn" disabled={saving} onClick={() => onChoose("discard")}>Verwerfen</button>
          <button
            className="sb-save-btn confirm-dialog-primary-btn"
            disabled={!pending.canSave || saving}
            aria-busy={saving || undefined}
            onClick={() => { setSaving(true); onChoose("save"); }}
          >
            {saving ? "Speichern …" : "Speichern"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function UnsavedChangesProvider({ children }: { children: React.ReactNode }) {
  const edits = useRef(new Map<symbol, PendingEdit>());
  const [question, setQuestion] = useState<{ pending: PendingEdit; resolve: (choice: LeaveChoice) => void } | null>(null);
  const busy = useRef(false);

  const register = useCallback((token: symbol, edit: PendingEdit | null) => {
    if (edit) edits.current.set(token, edit);
    else edits.current.delete(token);
  }, []);

  const guard = useCallback(async (action: () => void, options: GuardOptions = {}) => {
    // A second click while the question is open must not open a second dialog or slip through.
    if (busy.current) return false;
    const pending = [...edits.current.values()].find((edit) => !options.pageOnly || edit.scope === "page") ?? null;
    if (!pending) {
      action();
      return true;
    }
    busy.current = true;
    try {
      const proceed = await confirmLeave(pending, (edit) => new Promise<LeaveChoice>((resolve) => {
        setQuestion({
          pending: edit,
          resolve: (choice) => {
            // Saving keeps the dialog open (button shows progress) until the result is known.
            if (choice !== "save") setQuestion(null);
            resolve(choice);
          }
        });
      }));
      setQuestion(null);
      if (proceed) action();
      return proceed;
    } finally {
      busy.current = false;
    }
  }, []);

  const api = useMemo(() => ({ register, guard }), [register, guard]);

  return (
    <UnsavedChangesContext.Provider value={api}>
      {children}
      {question && <LeaveDialog pending={question.pending} onChoose={question.resolve} />}
    </UnsavedChangesContext.Provider>
  );
}
