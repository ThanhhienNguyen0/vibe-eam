import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildInitialSidebarStateForCompany } from "../../Sidebar/sidebarStore.js";
import { planImport } from "../../importExport/importPlan.js";
import { BlockedAddressError, createGuardedFetch, isBlockedAddress } from "../guardedFetch.js";
import { integrationKindOf, snapshotToImportFile } from "../mapping.js";
import { IntegrationInputError, type IntegrationSettings } from "../provider.js";
import { providerFor } from "../providers.js";
import { parseSettings } from "../settings.js";
import { RestCmdbClient, displayText, valueAt } from "./restClient.js";
import { checkRestCredentials, normalizeRestUrl, parseRestSource, restDefaultSettings, restProvider, REST_DEFAULT_SOURCE } from "./restProvider.js";
import { MOCK_REST, startMockRestCmdb, type MockRestCmdb } from "./mockRestCmdb.js";

const state = buildInitialSidebarStateForCompany("company-rest-test", false);
const propertyKeys = new Map(state.componentTypes.map((type) => [type.id, new Set(type.customPropertyKeys ?? [])]));
const none = {} as NodeJS.ProcessEnv;

describe("REST CMDB address (SSRF protection)", () => {
  it("accepts any public https address with a base path", () => {
    expect(normalizeRestUrl("https://cmdb.firma.de/api/", none)).toBe("https://cmdb.firma.de/api");
    expect(normalizeRestUrl("https://cmdb.firma.de:8443", none)).toBe("https://cmdb.firma.de:8443");
  });

  it("refuses http, internal hosts, private and metadata IPs, credentials and query strings", () => {
    for (const bad of [
      "http://cmdb.firma.de", "https://localhost", "https://intranet", "https://cmdb.internal", "https://drucker.local",
      "https://127.0.0.1", "https://10.1.2.3", "https://172.20.0.5", "https://192.168.1.1", "https://169.254.169.254", "https://100.64.0.1",
      "https://0.0.0.0", "https://[::1]", "https://[fd00::1]", "https://[fe80::1]", "https://[::ffff:127.0.0.1]", "https://[::ffff:a9fe:a9fe]",
      "https://user:pw@cmdb.firma.de", "https://cmdb.firma.de/api?x=1", "https://cmdb.firma.de/a/../b", "ftp://cmdb.firma.de", "", 5
    ]) expect(() => normalizeRestUrl(bad, none), String(bad)).toThrow(IntegrationInputError);
  });

  it("lets operations allow an internal CMDB explicitly", () => {
    const env = { REST_CMDB_ALLOWED_ORIGINS: "http://127.0.0.1:4997" } as NodeJS.ProcessEnv;
    expect(normalizeRestUrl("http://127.0.0.1:4997/", env)).toBe("http://127.0.0.1:4997");
  });

  it("knows which addresses are internal", () => {
    for (const blocked of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "::1", "::ffff:10.0.0.1", "::ffff:7f00:1", "fc00::1", "224.0.0.1", "not-an-ip"]) {
      expect(isBlockedAddress(blocked), blocked).toBe(true);
    }
    for (const open of ["8.8.8.8", "140.82.121.4", "2606:4700::1111"]) expect(isBlockedAddress(open), open).toBe(false);
  });

  it("checks the resolved address at connect time and never follows redirects", async () => {
    const guarded = createGuardedFetch(none);
    await expect(guarded("https://127.0.0.1/", { method: "GET" })).rejects.toBeInstanceOf(BlockedAddressError);
    // Name, der auf Loopback zeigt – erst die DNS-Auflösung verrät das.
    await expect(guarded("https://localhost:1/", { method: "GET" })).rejects.toBeInstanceOf(BlockedAddressError);
    await expect(guarded("http://example.com/", { method: "GET" })).rejects.toBeInstanceOf(BlockedAddressError);
  });
});

describe("REST CMDB settings", () => {
  it("suggests a common JSON layout and validates paths and fields", () => {
    const settings = restDefaultSettings(state);
    expect(settings.authMode).toBe("token");
    expect(settings.source).toEqual(REST_DEFAULT_SOURCE);
    expect(settings.classMappings.map((item) => item.className)).toEqual(["Application", "Server"]);
    expect(parseSettings(settings, state, restProvider).source).toEqual(REST_DEFAULT_SOURCE);
    for (const source of [
      { ...REST_DEFAULT_SOURCE, itemsPath: "api/cis" },
      { ...REST_DEFAULT_SOURCE, itemsPath: "//evil.example/x" },
      { ...REST_DEFAULT_SOURCE, itemsPath: "/api/../admin" },
      { ...REST_DEFAULT_SOURCE, itemsPath: "/api/c is" },
      { ...REST_DEFAULT_SOURCE, itemsPath: "" },
      { ...REST_DEFAULT_SOURCE, idField: "__proto__.polluted" },
      { ...REST_DEFAULT_SOURCE, nameField: "a..b" },
      { ...REST_DEFAULT_SOURCE, relationFromField: "" }
    ]) expect(() => parseRestSource(source), JSON.stringify(source).slice(0, 120)).toThrow(IntegrationInputError);
    expect(parseRestSource({ ...REST_DEFAULT_SOURCE, relationsPath: "", relationFromField: "" }).relationsPath).toBe("");
    expect(() => parseSettings({ ...settings, authMode: "oauth" }, state, restProvider)).toThrow(IntegrationInputError);
    expect(() => parseSettings({ ...settings, fieldMappings: [{ field: "constructor", property: "owner" }] }, state, restProvider)).toThrow(IntegrationInputError);
  });

  it("only allows harmless header names for token login", () => {
    expect(() => checkRestCredentials({ username: "X-API-Key", authMode: "token" })).not.toThrow();
    expect(() => checkRestCredentials({ username: "Authorization", authMode: "token" })).not.toThrow();
    for (const bad of ["Host", "Cookie", "X Key", "X-Key\r\nEvil: 1", ""]) {
      expect(() => checkRestCredentials({ username: bad, authMode: "token" }), bad).toThrow(IntegrationInputError);
    }
  });

  it("is registered with its own prefix", () => {
    expect(providerFor("rest")).toBe(restProvider);
    expect(integrationKindOf("rest-cmdb:app-1")).toBe("rest");
  });

  it("reads values along dot paths without touching prototypes", () => {
    const row = { a: { b: [{ c: 1 }] }, owner: { name: "Anna" }, tags: ["x", { label: "y" }] };
    expect(valueAt(row, "a.b.0.c")).toBe(1);
    expect(valueAt(row, "a.toString")).toBeUndefined();
    expect(displayText(valueAt(row, "owner"))).toBe("Anna");
    expect(displayText(valueAt(row, "tags"))).toBe("x, y");
  });
});

describe("REST CMDB client against a mock", () => {
  let mock: MockRestCmdb;
  let settings: IntegrationSettings;
  beforeAll(async () => {
    mock = await startMockRestCmdb();
    const defaults = restDefaultSettings(state);
    settings = {
      ...defaults,
      fieldMappings: [...defaults.fieldMappings.filter((item) => item.field !== "environment"), { field: "attributes.environment", property: "environment" }]
    };
  });
  afterAll(async () => mock.close());
  const client = (options: { token?: string; header?: string; basic?: boolean } = {}) => new RestCmdbClient(
    options.basic
      ? { instanceUrl: mock.url, username: MOCK_REST.user, password: MOCK_REST.password, authMode: "basic" }
      : { instanceUrl: mock.url, username: options.header ?? "Authorization", password: options.token ?? MOCK_REST.token, authMode: "token" },
    createGuardedFetch({ REST_CMDB_ALLOWED_ORIGINS: mock.url } as NodeJS.ProcessEnv)
  );

  it("tests login (bearer, API key header, basic) and the configured list", async () => {
    await expect(client().test({ source: REST_DEFAULT_SOURCE })).resolves.toBeUndefined();
    await expect(client({ header: "X-API-Key" }).test({ source: REST_DEFAULT_SOURCE })).resolves.toBeUndefined();
    await expect(client({ basic: true }).test({ source: REST_DEFAULT_SOURCE })).resolves.toBeUndefined();
    await expect(client({ token: "falsch" }).test({ source: REST_DEFAULT_SOURCE })).rejects.toThrow(/Anmeldung abgelehnt/);
    await expect(client().test({ source: { ...REST_DEFAULT_SOURCE, itemsList: "result" } })).rejects.toThrow(/keine Liste/);
    await expect(client().test({ source: { ...REST_DEFAULT_SOURCE, idField: "sys_id" } })).rejects.toThrow(/sys_id/);
    await expect(client().test({ source: { ...REST_DEFAULT_SOURCE, itemsPath: "/api/redirect" } })).rejects.toThrow(/leitet weiter/);
    await expect(client().test({ source: { ...REST_DEFAULT_SOURCE, itemsPath: "/api/missing" } })).rejects.toThrow(/404/);
    await expect(client().test()).rejects.toThrow(/Datenquelle/);
  });

  it("follows next links, maps classes case-insensitively, reads nested fields and keeps relations between imported items only", async () => {
    mock.requests.length = 0;
    const snapshot = await client().snapshot(settings);
    expect(snapshot.complete).toBe(true);
    expect(snapshot.warnings).toEqual([]);
    expect(snapshot.items.map((item) => item.name).sort()).toEqual(["SAP ERP", "Webshop", "srv-alt-07", "srv-erp-01", "srv-web-01"]);
    expect(snapshot.items.find((item) => item.id === "srv-1")).toMatchObject({ className: "server", mappedClass: "Server", fields: { "attributes.environment": "Production" } });
    expect(snapshot.items.find((item) => item.id === "app-1")).toMatchObject({ description: "Zentrales ERP", fields: { owner: "Anna Becker", version: "S/4HANA 2023" } });
    expect(snapshot.relations.map((relation) => `${relation.parent}>${relation.child}`).sort()).toEqual(["app-1>srv-1", "app-2>app-1", "app-2>srv-2"]);
    expect(mock.requests.filter((request) => request.path.startsWith("/api/cis")).length).toBe(3);
  });

  it("appends the filter as query parameters and stops at the limit without allowing removals", async () => {
    const filtered = await client().snapshot({ ...settings, filter: "status=active" });
    expect(filtered.items.map((item) => item.name)).not.toContain("srv-alt-07");
    const limited = await client().snapshot({ ...settings, maxItems: 2 });
    expect(limited.items).toHaveLength(2);
    expect(limited.complete).toBe(false);
    expect(limited.warnings.join(" ")).toMatch(/Obergrenze/);
  });

  it("refuses next links that leave the configured address", async () => {
    const foreign: typeof fetch = async () => new Response(JSON.stringify({ data: [], links: { next: "https://evil.example/steal" } }), { status: 200 });
    const restClient = new RestCmdbClient({ instanceUrl: "https://cmdb.firma.de/api", username: "Authorization", password: "x", authMode: "token" }, foreign);
    await expect(restClient.snapshot(settings)).rejects.toThrow(/andere Adresse/);
    expect(() => restClient.resolve("/other/path", "", "https://cmdb.firma.de/api/cis")).toThrow(/andere Adresse/);
    expect(restClient.resolve("/api/cis", "status=active")).toBe("https://cmdb.firma.de/api/cis?status=active");
    expect(restClient.resolve("?page=2", "", "https://cmdb.firma.de/api/cis?page=1")).toBe("https://cmdb.firma.de/api/cis?page=2");
  });

  it("runs through the shared import pipeline with rest-cmdb external ids", async () => {
    const snapshot = await client().snapshot(settings);
    const plan = planImport(state, snapshotToImportFile(snapshot, settings, propertyKeys, restProvider.externalPrefix));
    expect(plan.fileErrors).toEqual([]);
    expect(plan.summary.elements).toEqual({ new: 5, changed: 0, unchanged: 0, error: 0 });
    expect(plan.summary.relations).toEqual({ new: 3, changed: 0, unchanged: 0, error: 0 });
    expect(plan.nextState.components.find((item) => item.name === "SAP ERP")).toMatchObject({ externalId: "rest-cmdb:app-1", properties: { owner: "Anna Becker", version: "S/4HANA 2023" } });
    expect(plan.nextState.components.find((item) => item.name === "srv-erp-01")?.properties).toEqual({ environment: "Production" });
  });
});
