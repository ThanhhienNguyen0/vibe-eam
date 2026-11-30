import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./authApi";
import { createUndoStack, isUndoShortcut, undoMessage, type UndoEntry } from "./undoStack";

/** A tiny "server": one object with a version and a value, like a diagram with its positions. */
function fakeServer(initial: string) {
  const server = { version: 1, value: initial };
  return {
    server,
    /** An action of the user: changes the value and records how to undo it. */
    act(next: string, label = `auf ${next}`): UndoEntry<string[]> {
      const before = { version: server.version, value: server.value };
      server.version += 1;
      server.value = next;
      return {
        label,
        target: "diagram:d1",
        versionBefore: before.version,
        versionAfter: server.version,
        revert: async (expected) => {
          if (expected !== server.version) throw new ApiError(409, "conflict", { code: "OPTIMISTIC_LOCK_CONFLICT" });
          server.version += 1;
          server.value = before.value;
          return { version: server.version, apply: (log) => [...log, `zurück auf ${before.value}`] };
        }
      };
    },
    /** Somebody else changes the object. */
    foreignChange(next: string) {
      server.version += 1;
      server.value = next;
    }
  };
}

function harness() {
  let log: string[] = [];
  const apply = (update: (state: string[]) => string[]) => { log = update(log); };
  return { apply, log: () => log };
}

describe("undo stack (#116)", () => {
  it("undoes several successive actions one after another (move, move, remove)", async () => {
    const { server, act } = fakeServer("A");
    const stack = createUndoStack<string[]>();
    const state = harness();
    stack.push(act("B", "verschoben"));
    stack.push(act("C", "nochmal verschoben"));
    stack.push(act("D", "entfernt"));
    expect(stack.peek()?.label).toBe("entfernt");

    expect(await stack.undo(state.apply)).toEqual({ status: "undone", label: "entfernt" });
    expect(server.value).toBe("C");
    expect(await stack.undo(state.apply)).toEqual({ status: "undone", label: "nochmal verschoben" });
    expect(server.value).toBe("B");
    expect(await stack.undo(state.apply)).toEqual({ status: "undone", label: "verschoben" });
    expect(server.value).toBe("A");
    expect(await stack.undo(state.apply)).toEqual({ status: "empty" });
    expect(state.log()).toEqual(["zurück auf C", "zurück auf B", "zurück auf A"]);
  });

  it("never overwrites a change made elsewhere in the meantime", async () => {
    const { server, act, foreignChange } = fakeServer("A");
    const stack = createUndoStack<string[]>();
    const state = harness();
    stack.push(act("B"));
    stack.push(act("C"));
    foreignChange("X");

    expect(await stack.undo(state.apply)).toEqual({ status: "conflict", label: "auf C" });
    expect(server.value).toBe("X");
    // The older step on the same object is not offered any more either.
    expect(stack.peek()).toBeNull();
    expect(state.log()).toEqual([]);
  });

  it("only offers steps that are really ours (exactly one version ahead)", () => {
    const stack = createUndoStack<string[]>();
    stack.push({ label: "nach Überschreiben", target: "diagram:d1", versionBefore: 3, versionAfter: 6, revert: vi.fn() });
    expect(stack.size()).toBe(0);
  });

  it("keeps steps of other objects when one object conflicts", async () => {
    const stack = createUndoStack<string[]>();
    const other = fakeServer("1");
    const otherEntry = { ...other.act("2"), target: "component:c1" };
    const { act, foreignChange } = fakeServer("A");
    stack.push(otherEntry);
    stack.push(act("B"));
    foreignChange("X");
    expect((await stack.undo(harness().apply)).status).toBe("conflict");
    expect(stack.peek()?.target).toBe("component:c1");
  });

  it("reports other failures and drops the step", async () => {
    const stack = createUndoStack<string[]>();
    stack.push({ label: "verschoben", target: "diagram:d1", versionBefore: 1, versionAfter: 2, revert: async () => { throw new Error("Server nicht erreichbar"); } });
    expect(await stack.undo(harness().apply)).toEqual({ status: "failed", label: "verschoben", message: "Server nicht erreichbar" });
    expect(stack.size()).toBe(0);
  });

  it("ignores a second undo while one is running", async () => {
    const stack = createUndoStack<string[]>();
    let finish: () => void = () => undefined;
    stack.push({
      label: "verschoben", target: "diagram:d1", versionBefore: 1, versionAfter: 2,
      revert: () => new Promise((resolve) => { finish = () => resolve({ version: 3, apply: (state) => state }); })
    });
    const first = stack.undo(harness().apply);
    expect(await stack.undo(harness().apply)).toEqual({ status: "busy" });
    finish();
    expect((await first).status).toBe("undone");
  });

  it("forgets the history on clear and keeps a bounded number of steps", () => {
    const { act } = fakeServer("A");
    const stack = createUndoStack<string[]>(2);
    const listener = vi.fn();
    stack.subscribe(listener);
    stack.push(act("B"));
    stack.push(act("C"));
    stack.push(act("D"));
    expect(stack.size()).toBe(2);
    stack.clear();
    expect(stack.peek()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(4);
  });

  it("explains the result in German", () => {
    expect(undoMessage({ status: "undone", label: "„ERP System“ verschoben" })).toEqual({ text: "Rückgängig gemacht: „ERP System“ verschoben.", tone: "default" });
    expect(undoMessage({ status: "conflict", label: "„ERP System“ verschoben" })?.text).toContain("es wurde nichts überschrieben");
    expect(undoMessage({ status: "empty" })).toBeNull();
  });

  it("recognises Ctrl+Z / ⌘Z but not Shift (redo)", () => {
    const key = (overrides: Partial<{ key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }>) =>
      ({ key: "z", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...overrides });
    expect(isUndoShortcut(key({ ctrlKey: true }))).toBe(true);
    expect(isUndoShortcut(key({ metaKey: true, key: "Z" }))).toBe(true);
    expect(isUndoShortcut(key({ ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isUndoShortcut(key({}))).toBe(false);
  });
});
