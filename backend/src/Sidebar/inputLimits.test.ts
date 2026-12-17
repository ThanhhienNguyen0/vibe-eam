import { describe, expect, it } from "vitest";
import { inputProblem } from "./inputLimits.js";

describe("input limits for the sidebar API (test protocol 2026-12-16)", () => {
  it("accepts ordinary input", () => {
    for (const body of [
      { name: "CRM", description: "Mehrzeilig\nmit Tab\t", properties: { owner: "IT" } },
      { name: "Server", color: "#475569", icon: "server", shape: "box", category: "EAM", layer: "Technology", customPropertyKeys: ["os"] },
      { lineStyle: "dashed", severity: "warning" },
      undefined, null, []
    ]) expect(inputProblem(body)).toBeNull();
  });

  it.each([
    ["LG-09 long name", { name: "x".repeat(201) }, /höchstens 200/],
    ["LG-09 long description", { description: "x".repeat(20_001) }, /höchstens 20\.000/],
    ["LG-07 NUL in name", { name: "a\u0000b" }, /Steuerzeichen/],
    ["LG-07 NUL deep in properties", { properties: { owner: "x\u0000" } }, /Steuerzeichen/],
    ["LG-11 right-to-left override", { name: "abc‮txt.exe" }, /Richtungszeichen/],
    ["LG-11 control char", { name: "a\u0007b" }, /Steuer/],
    ["LG-10 CSS in color", { color: "red;background:url(javascript:alert(1))" }, /Hex-Wert/],
    ["LG-10 path as icon", { icon: "../../etc/passwd" }, /Symbol/],
    ["LG-10 script as shape", { shape: "<script>" }, /Form/],
    ["LG-06 unknown severity", { severity: "banana" }, /Schweregrad/],
    ["line style", { lineStyle: "wavy" }, /Linienart/],
    ["non-text property", { properties: { ram: 16 } }, /muss ein Text/],
    ["property list", { customPropertyKeys: [""] }, /Eigenschaftsnamen/]
  ])("rejects %s", (_label, body, message) => {
    expect(inputProblem(body)).toMatch(message);
  });
});
