import { ApiError } from "./authApi";

/**
 * #116: Undo for modelling actions.
 *
 * Every undoable action remembers the version its object had *after* the action. Undo sends the old
 * values with exactly that version (optimistic lock): if somebody else – or another tab – changed the
 * object in the meantime, the server refuses and nothing is overwritten. Several own actions on the same
 * object can be undone one after another: after each undo the next entry continues from the new version.
 */

export type StateUpdate<S> = (state: S) => S;

export interface UndoRevertResult<S> {
  /** Version of the target object after the undo. */
  version: number;
  apply: StateUpdate<S>;
}

export interface UndoEntry<S> {
  /** Shown as „Rückgängig: …“, e.g. „„ERP System“ verschoben“. */
  label: string;
  /** Object whose version guards the undo, e.g. `diagram:<id>` or `component:<id>`. */
  target: string;
  versionBefore: number;
  versionAfter: number;
  revert: (expectedVersion: number) => Promise<UndoRevertResult<S>>;
}

export type UndoOutcome =
  | { status: "empty" }
  | { status: "busy" }
  | { status: "undone"; label: string }
  | { status: "conflict"; label: string }
  | { status: "failed"; label: string; message: string };

/** Changed (409) or deleted (404) in the meantime: then undo must not touch the object. */
export function isVersionConflict(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 409 || error.status === 404);
}

export interface UndoStack<S> {
  push: (entry: UndoEntry<S>) => void;
  peek: () => UndoEntry<S> | null;
  size: () => number;
  clear: () => void;
  /** Drops all entries of one object, e.g. after it was deleted for good. */
  forget: (target: string) => void;
  /** Drops all entries whose target matches, e.g. all steps of a diagram that was closed. */
  forgetMatching: (matches: (target: string) => boolean) => void;
  undo: (applyState: (update: StateUpdate<S>) => void) => Promise<UndoOutcome>;
  subscribe: (listener: () => void) => () => void;
}

export function createUndoStack<S>(limit = 30): UndoStack<S> {
  let entries: UndoEntry<S>[] = [];
  let running = false;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  const forgetMatching = (matches: (target: string) => boolean) => {
    const kept = entries.filter((entry) => !matches(entry.target));
    if (kept.length === entries.length) return;
    entries = kept;
    notify();
  };

  return {
    push(entry) {
      // Only an action that moved its object exactly one version ahead is ours alone and safe to revert.
      if (entry.versionAfter !== entry.versionBefore + 1) return;
      entries = [...entries, entry].slice(-limit);
      notify();
    },
    peek: () => entries[entries.length - 1] ?? null,
    size: () => entries.length,
    clear() {
      if (entries.length === 0) return;
      entries = [];
      notify();
    },
    forget(target) {
      forgetMatching((candidate) => candidate === target);
    },
    forgetMatching,
    async undo(applyState) {
      if (running) return { status: "busy" };
      const entry = entries[entries.length - 1];
      if (!entry) return { status: "empty" };
      running = true;
      try {
        const result = await entry.revert(entry.versionAfter);
        applyState(result.apply);
        entries = entries.slice(0, -1).map((older) =>
          // The older action ended where this one started: it continues from the version after the undo.
          older.target === entry.target && older.versionAfter === entry.versionBefore
            ? { ...older, versionAfter: result.version }
            : older
        );
        return { status: "undone", label: entry.label };
      } catch (error) {
        if (isVersionConflict(error)) {
          // Changed elsewhere: this and all older steps on the object can no longer be undone safely.
          entries = entries.filter((older) => older.target !== entry.target);
          return { status: "conflict", label: entry.label };
        }
        entries = entries.slice(0, -1);
        return { status: "failed", label: entry.label, message: error instanceof Error ? error.message : "Unbekannter Fehler." };
      } finally {
        running = false;
        notify();
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
}

/** Text shown after an undo attempt. */
export function undoMessage(outcome: UndoOutcome): { text: string; tone: "default" | "danger" } | null {
  switch (outcome.status) {
    case "undone":
      return { text: `Rückgängig gemacht: ${outcome.label}.`, tone: "default" };
    case "conflict":
      return {
        text: `Nicht rückgängig gemacht: ${outcome.label}. Das Element wurde inzwischen anderweitig geändert – es wurde nichts überschrieben.`,
        tone: "danger"
      };
    case "failed":
      return { text: `Rückgängig machen fehlgeschlagen (${outcome.label}): ${outcome.message}`, tone: "danger" };
    default:
      return null;
  }
}

/** Strg+Z (Windows/Linux) bzw. ⌘Z (macOS) – ohne Umschalt (das wäre Wiederholen). */
export function isUndoShortcut(event: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  return (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "z";
}

/** Shortcut as shown in tooltips and hints. */
export const UNDO_SHORTCUT = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘Z" : "Strg+Z";
