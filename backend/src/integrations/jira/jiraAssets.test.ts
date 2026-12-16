import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildInitialSidebarStateForCompany } from "../../Sidebar/sidebarStore.js";
import { planImport } from "../../importExport/importPlan.js";
import { IntegrationInputError } from "../provider.js";
import { PROVIDERS, providerFor } from "../providers.js";
import { parseSettings } from "../settings.js";
import { integrationKindOf, snapshotToImportFile } from "../mapping.js";
import { planRemovals } from "../removals.js";
import { JiraAssetsClient } from "./jiraAssetsClient.js";
import { jiraAssetsProvider, jiraDefaultSettings, normalizeJiraUrl } from "./jiraAssetsProvider.js";
import { MOCK_JIRA, startMockJiraAssets, type MockJiraAssets } from "./mockJiraAssets.js";

const state = buildInitialSidebarStateForCompany("company-jira-test", false);
const propertyKeys = new Map(state.componentTypes.map((type) => [type.id, new Set(type.customPropertyKeys ?? [])]));

describe("Jira Assets site address (SSRF protection)", () => {
  const none = {} as NodeJS.ProcessEnv;
  it("accepts only https://<name>.atlassian.net and explicitly allowed origins", () => {
    expect(normalizeJiraUrl("https://Firma.atlassian.net/", none)).toBe("https://firma.atlassian.net");
    for (const bad of ["http://firma.atlassian.net", "https://firma.atlassian.net.evil.com", "https://api.atlassian.com", "https://firma.atlassian.net/jira", "https://localhost", "", 7]) {
      expect(() => normalizeJiraUrl(bad, none), String(bad)).toThrow(IntegrationInputError);
    }
    expect(normalizeJiraUrl("http://localhost:4998", { JIRA_ALLOWED_ORIGINS: "http://localhost:4998" } as NodeJS.ProcessEnv)).toBe("http://localhost:4998");
  });
});

describe("Jira Assets settings", () => {
  it("suggests object types, reference attributes and attributes that fit the standard metamodel", () => {
    const settings = jiraDefaultSettings(state);
    expect(settings.classMappings.map((item) => item.className)).toEqual(["Application", "Server"]);
    expect(settings.relationMappings.map((item) => item.relationType)).toEqual(["Depends on", "Runs on"]);
    expect(settings.fieldMappings.map((item) => `${item.field}→${item.property}`)).toEqual(["Owner→owner", "Version→version", "Environment→environment", "Operating System→platform"]);
    expect(() => parseSettings(settings, state, jiraAssetsProvider)).not.toThrow();
  });

  it("keeps names with spaces as they are, refuses quotes and OAuth", () => {
    const base = jiraDefaultSettings(state);
    const parsed = parseSettings({ ...base, classMappings: [{ className: "Linux Server", componentTypeId: base.classMappings[1].componentTypeId }, base.classMappings[0]] }, state, jiraAssetsProvider);
    expect(parsed.classMappings[0].className).toBe("Linux Server");
    for (const bad of [
      { ...base, classMappings: [{ className: "Server\" OR 1=1", componentTypeId: base.classMappings[1].componentTypeId }] },
      { ...base, fieldMappings: [{ field: "Name", property: "owner" }] },
      { ...base, authMode: "oauth" }
    ]) expect(() => parseSettings(bad, state, jiraAssetsProvider), JSON.stringify(bad).slice(0, 100)).toThrow(IntegrationInputError);
  });

  it("is registered as a provider with its own external id prefix", () => {
    expect(providerFor("jira-assets")).toBe(jiraAssetsProvider);
    expect(providerFor("constructor")).toBeUndefined();
    expect(Object.keys(PROVIDERS)).toEqual(["servicenow", "jira-assets", "rest"]);
    expect(integrationKindOf("jira-assets:101")).toBe("jira-assets");
    expect(integrationKindOf("servicenow:abc")).toBe("servicenow");
    expect(integrationKindOf("SAP-4711")).toBeUndefined();
  });
});

describe("Jira Assets client against a mock site", () => {
  let mock: MockJiraAssets;
  beforeAll(async () => {
    mock = await startMockJiraAssets();
  });
  afterAll(async () => mock.close());
  const client = (token = MOCK_JIRA.token) => new JiraAssetsClient({ instanceUrl: mock.url, username: MOCK_JIRA.email, password: token });

  it("tests the login via workspace discovery and explains a wrong token", async () => {
    await expect(client().test()).resolves.toBeUndefined();
    await expect(client("falsch").test()).rejects.toThrow(/API-Token prüfen/);
  });

  it("reads object types incl. children over several pages, resolves attribute names and keeps only references between imported objects", async () => {
    mock.requests.length = 0;
    const snapshot = await client().snapshot(jiraDefaultSettings(state));
    expect(snapshot.complete).toBe(true);
    expect(snapshot.warnings).toEqual([]);
    expect(snapshot.items.map((item) => item.name).sort()).toEqual(["SAP ERP", "Webshop", "srv-alt-07", "srv-erp-01", "srv-web-01"]);
    // „Linux Server“ ist ein Untertyp von „Server“.
    expect(snapshot.items.find((item) => item.name === "srv-erp-01")).toMatchObject({ className: "Linux Server", mappedClass: "Server", fields: { "Operating System": "RHEL 9", Environment: "Production" } });
    expect(snapshot.items.find((item) => item.name === "SAP ERP")).toMatchObject({ description: "Zentrales ERP", fields: { Owner: "Anna Becker", Version: "S/4HANA 2023" } });
    // ERP-DB (Database) ist nicht zugeordnet → SAP ERP „Depends on“ ERP-DB fällt weg.
    expect(snapshot.relations.map((relation) => `${relation.parent}>${relation.relationType}>${relation.child}`).sort()).toEqual(["101>Runs on>201", "102>Depends on>101", "102>Runs on>202"]);
    expect(mock.requests.filter((line) => line.includes("/object/aql")).length).toBeGreaterThan(2);
    expect(mock.requests.some((line) => line.includes("/objecttype/"))).toBe(true);
    expect(mock.requests.every((line) => line.startsWith("GET") || line.includes("/object/aql"))).toBe(true);
  });

  it("applies the AQL filter and reports unknown object types without aborting", async () => {
    const settings = { ...jiraDefaultSettings(state), filter: "Status = \"Aktiv\"" };
    const filtered = await client().snapshot(settings);
    expect(filtered.items.map((item) => item.name)).not.toContain("srv-alt-07");
    const unknown = await client().snapshot({ ...settings, classMappings: [...settings.classMappings, { className: "Gibt es nicht", componentTypeId: settings.classMappings[0].componentTypeId }] });
    expect(unknown.items.length).toBe(filtered.items.length);
    expect(unknown.complete).toBe(false);
    expect(unknown.warnings.join(" ")).toMatch(/Gibt es nicht/);
  });

  it("runs through the shared import pipeline with jira-assets external ids and plans removals", async () => {
    const settings = jiraDefaultSettings(state);
    const snapshot = await client().snapshot(settings);
    const plan = planImport(state, snapshotToImportFile(snapshot, settings, propertyKeys, jiraAssetsProvider.externalPrefix));
    expect(plan.fileErrors).toEqual([]);
    expect(plan.summary.elements).toEqual({ new: 5, changed: 0, unchanged: 0, error: 0 });
    expect(plan.summary.relations).toEqual({ new: 3, changed: 0, unchanged: 0, error: 0 });
    const erp = plan.nextState.components.find((item) => item.name === "SAP ERP");
    expect(erp).toMatchObject({ externalId: "jira-assets:101", properties: { owner: "Anna Becker", version: "S/4HANA 2023" } });
    expect(plan.nextState.components.find((item) => item.name === "srv-erp-01")?.properties).toEqual({ platform: "RHEL 9", environment: "Production" });

    // Objekt verschwindet in Assets → als „nicht mehr vorhanden“ geplant, ServiceNow-Elemente bleiben unberührt.
    const index = mock.data.objects.findIndex((item) => item.label === "srv-web-01");
    const [gone] = mock.data.objects.splice(index, 1);
    try {
      const after = await client().snapshot(settings);
      const removal = planRemovals(plan.nextState, after, () => null, jiraAssetsProvider);
      expect(removal.removals.map((item) => item.label)).toEqual(["srv-web-01"]);
      expect(removal.removals[0].attachedConnections).toBe(1);
    } finally {
      mock.data.objects.splice(index, 0, gone);
    }
  });
});
