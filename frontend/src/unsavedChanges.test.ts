import { describe, expect, it, vi } from "vitest";
import { confirmLeave, type LeaveChoice, type PendingEdit } from "./unsavedChanges";

const edit = (overrides: Partial<PendingEdit> = {}): PendingEdit => ({
  label: "„ERP System“",
  canSave: true,
  save: vi.fn(async () => true),
  ...overrides
});
const answer = (choice: LeaveChoice) => vi.fn(async () => choice);

describe("unsaved changes on selection change (#110)", () => {
  it("changes the selection directly when nothing is unsaved", async () => {
    const ask = answer("cancel");
    expect(await confirmLeave(null, ask)).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks and saves first when the user chooses „Speichern“", async () => {
    const pending = edit();
    expect(await confirmLeave(pending, answer("save"))).toBe(true);
    expect(pending.save).toHaveBeenCalledOnce();
  });

  it("stays when saving fails or needs another step (e.g. placeholder confirmation)", async () => {
    expect(await confirmLeave(edit({ save: async () => false }), answer("save"))).toBe(false);
    expect(await confirmLeave(edit({ save: async () => { throw new Error("offline"); } }), answer("save"))).toBe(false);
  });

  it("discards without saving", async () => {
    const pending = edit();
    expect(await confirmLeave(pending, answer("discard"))).toBe(true);
    expect(pending.save).not.toHaveBeenCalled();
  });

  it("keeps selection and input on „Abbrechen“", async () => {
    const pending = edit();
    expect(await confirmLeave(pending, answer("cancel"))).toBe(false);
    expect(pending.save).not.toHaveBeenCalled();
  });

  it("never saves input that cannot be saved (e.g. empty name)", async () => {
    const pending = edit({ canSave: false, blockedReason: "Der Name fehlt." });
    expect(await confirmLeave(pending, answer("save"))).toBe(false);
    expect(pending.save).not.toHaveBeenCalled();
  });
});
