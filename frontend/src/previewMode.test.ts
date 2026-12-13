import { afterEach, describe, expect, it, vi } from "vitest";
import { apiRequest, assertWritable, PREVIEW_READ_ONLY, setPreviewMode } from "./authApi";

afterEach(() => { setPreviewMode(null); vi.unstubAllGlobals(); });

describe("#155 „Ansicht als …“ is read-only", () => {
  it("blocks every writing request before it is sent, but allows reading and logging out", async () => {
    const fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("window", { localStorage: { removeItem: vi.fn() }, dispatchEvent: vi.fn() });
    setPreviewMode({ userId: "u1", ownedIds: [] });
    await expect(apiRequest("/api/sidebar/components", { method: "POST", body: "{}" })).rejects.toMatchObject({ status: 403, message: PREVIEW_READ_ONLY });
    await expect(apiRequest("/api/sidebar/folders", { method: "PUT" })).rejects.toMatchObject({ status: 403 });
    expect(fetch).not.toHaveBeenCalled();
    await apiRequest("/api/sidebar/");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(() => assertWritable("/api/auth/logout", "POST")).not.toThrow();
  });

  it("writes normally again once the preview ends", () => {
    setPreviewMode({ userId: "u1", ownedIds: [] });
    expect(() => assertWritable("/api/sidebar/diagrams", "POST")).toThrow(PREVIEW_READ_ONLY);
    setPreviewMode(null);
    expect(() => assertWritable("/api/sidebar/diagrams", "POST")).not.toThrow();
  });
});
