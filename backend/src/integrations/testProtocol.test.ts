import { describe, expect, it } from "vitest";
import { buildInitialSidebarStateForCompany } from "../Sidebar/sidebarStore.js";
import { validatePassword } from "../auth/authService.js";
import { ServiceNowClient, type FetchLike } from "./servicenow/servicenowClient.js";
import { IntegrationInputError, defaultSettings, normalizeInstanceUrl, parseSettings } from "./servicenow/servicenowConfig.js";
import { mappingIssues } from "./settings.js";

/** Befunde aus dem Testprotokoll vom 16.12.2026 (SN-xx, SEC-01). */
const state = buildInitialSidebarStateForCompany("test-company");
const none = {} as NodeJS.ProcessEnv;

describe("SN-09: instance address input", () => {
  it("adds https:// when only the host is given", () => {
    expect(normalizeInstanceUrl("firma.service-now.com", none)).toBe("https://firma.service-now.com");
    expect(normalizeInstanceUrl("  Firma.service-now.com/  ", none)).toBe("https://firma.service-now.com");
  });

  it("explains a non-http scheme instead of complaining about a path", () => {
    expect(() => normalizeInstanceUrl("javascript:alert(1)", none)).toThrow(/muss mit https:\/\/ beginnen/);
    expect(() => normalizeInstanceUrl("ftp://firma.service-now.com", none)).toThrow(/muss mit https:\/\/ beginnen/);
  });
});

describe("SN-05/SN-06: only sensible mappings", () => {
  const base = defaultSettings(state);
  const typeId = (name: string) => state.componentTypes.find((type) => type.name === name)?.id;
  const connectionId = (name: string) => state.connectionTypes.find((type) => type.name === name)?.id;

  it("accepts the default mapping", () => {
    expect(() => parseSettings(base, state)).not.toThrow();
  });

  it("rejects tables outside the CMDB (e.g. sys_user with personal data)", () => {
    for (const className of ["sys_user", "incident", "cmdb", "cmdb_cix"]) {
      expect(() => parseSettings({ ...base, classMappings: [{ className, componentTypeId: base.classMappings[0].componentTypeId }] }, state), className).toThrow(IntegrationInputError);
    }
  });

  it("rejects BPMN element types as targets", () => {
    const gateway = state.componentTypes.find((type) => type.category === "BPMN" || type.layer === "BPMN");
    expect(gateway).toBeDefined();
    expect(() => parseSettings({ ...base, classMappings: [{ className: "cmdb_ci_server", componentTypeId: gateway!.id }] }, state)).toThrow(/kein gültiger Komponententyp/);
  });

  it("rejects a relation mapping that no connection rule allows between the mapped types", () => {
    const reportsTo = connectionId("reports_to");
    expect(reportsTo).toBeDefined();
    expect(() => parseSettings({ ...base, relationMappings: [{ relationType: "Runs on::Runs", connectionTypeId: reportsTo! }] }, state))
      .toThrow(/Connection Rules/);
    expect(typeId("Application")).toBeDefined();
  });
});

describe("SN-03: incomplete mapping after a metamodel change", () => {
  it("lists class, relation and field mappings that point to something that no longer exists", () => {
    const settings = defaultSettings(state);
    expect(mappingIssues(settings, state)).toEqual([]);
    const removed = settings.classMappings[0].componentTypeId;
    const without = { ...state, componentTypes: state.componentTypes.filter((type) => type.id !== removed), connectionTypes: [] };
    const issues = mappingIssues(settings, without);
    expect(issues.join(" ")).toMatch(/cmdb_ci_business_app.*Komponententyp, den es nicht mehr gibt/);
    expect(issues.join(" ")).toMatch(/Depends on::Used by.*Verbindungstyp/);
  });
});

describe("SN-11: the filter is sent only as the value of sysparm_query", () => {
  it("encodes & so no extra parameter (e.g. sysparm_limit) can be smuggled in", async () => {
    const urls: string[] = [];
    const fetchImpl: FetchLike = async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ result: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const client = new ServiceNowClient({ instanceUrl: "https://dev1.service-now.com", username: "u", password: "p" }, fetchImpl);
    await client.snapshot({ ...defaultSettings(state), filter: "operational_status=1&sysparm_limit=100000", relationMappings: [] });
    const first = new URL(urls[0]);
    expect(first.searchParams.getAll("sysparm_limit")).toHaveLength(1);
    expect(first.searchParams.get("sysparm_limit")).not.toBe("100000");
    expect(first.searchParams.get("sysparm_query")).toContain("operational_status=1&sysparm_limit=100000");
  });
});

describe("SEC-01: password rule", () => {
  it("rejects trivial and very common passwords", () => {
    for (const weak of ["aaaaaaaa", "abababab", "password", "Passwort123", "12345678", "qwertzuiop"]) {
      expect(() => validatePassword(weak), weak).toThrow(/zu leicht/);
    }
  });

  it("still accepts reasonable passwords", () => {
    for (const ok of ["correct horse battery staple", "geheim-123", "integration-local-test-only-password"]) {
      expect(() => validatePassword(ok), ok).not.toThrow();
    }
  });
});
