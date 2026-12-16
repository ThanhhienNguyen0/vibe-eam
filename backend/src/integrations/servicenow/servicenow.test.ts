import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildInitialSidebarStateForCompany } from "../../Sidebar/sidebarStore.js";
import { planImport } from "../../importExport/importPlan.js";
import { SecretUnreadableError, createSecretBox, integrationSecret } from "../secretBox.js";
import { ServiceNowClient, ServiceNowError, type FetchLike } from "./servicenowClient.js";
import { IntegrationInputError, defaultSettings, normalizeInstanceUrl, parseSettings } from "./servicenowConfig.js";
import { ciExternalId, isServiceNowExternalId, snapshotHash, snapshotToImportFile } from "../mapping.js";
import { MOCK_OAUTH, startMockServiceNow, sysId, type MockServiceNow } from "./mockServiceNow.js";
import { planRemovals } from "../removals.js";
import { isAutoSyncDue } from "../sync.js";
import { lockedComponentFields, lockedConnectionFields } from "../ownership.js";

const state = buildInitialSidebarStateForCompany("company-sn-test", false);

describe("ServiceNow instance address (SSRF protection)", () => {
  const none = {} as NodeJS.ProcessEnv;
  it("accepts only https://<name>.service-now.com and normalizes it", () => {
    expect(normalizeInstanceUrl("https://Dev12345.service-now.com/", none)).toBe("https://dev12345.service-now.com");
    for (const bad of [
      "http://dev1.service-now.com", "https://dev1.service-now.com:8443", "https://dev1.service-now.com.evil.com",
      "https://evil.com/?x=.service-now.com", "https://user:pw@dev1.service-now.com", "https://dev1.service-now.com/api/now",
      "https://localhost", "https://127.0.0.1", "https://169.254.169.254", "file:///etc/passwd", "kein url", "", 42
    ]) {
      expect(() => normalizeInstanceUrl(bad, none), String(bad)).toThrow(IntegrationInputError);
    }
  });

  it("allows extra origins only when they are listed explicitly", () => {
    const env = { SERVICENOW_ALLOWED_ORIGINS: "http://localhost:4999, https://proxy.intern/" } as NodeJS.ProcessEnv;
    expect(normalizeInstanceUrl("http://localhost:4999", env)).toBe("http://localhost:4999");
    expect(normalizeInstanceUrl("https://proxy.intern", env)).toBe("https://proxy.intern");
    expect(() => normalizeInstanceUrl("http://localhost:5000", env)).toThrow(IntegrationInputError);
  });
});

describe("credential encryption", () => {
  it("round-trips, never stores plain text and uses a fresh IV each time", () => {
    const box = createSecretBox("a-very-long-test-secret-value");
    const sealed = box.seal("geheim-123");
    expect(sealed).not.toContain("geheim");
    expect(box.seal("geheim-123")).not.toBe(sealed);
    expect(box.open(sealed)).toBe("geheim-123");
  });

  it("refuses tampered data or a different key instead of returning garbage", () => {
    const sealed = createSecretBox("a-very-long-test-secret-value").seal("geheim-123");
    expect(() => createSecretBox("another-long-test-secret-value").open(sealed)).toThrow(SecretUnreadableError);
    const parts = sealed.split(".");
    parts[3] = Buffer.from("manipuliert").toString("base64url");
    expect(() => createSecretBox("a-very-long-test-secret-value").open(parts.join("."))).toThrow(SecretUnreadableError);
    expect(() => createSecretBox("kurz")).toThrow();
  });

  it("prefers INTEGRATION_SECRET_KEY over the JWT secret", () => {
    expect(integrationSecret("jwt-secret", { INTEGRATION_SECRET_KEY: " eigener-schluessel " } as NodeJS.ProcessEnv)).toBe("eigener-schluessel");
    expect(integrationSecret("jwt-secret", {} as NodeJS.ProcessEnv)).toBe("jwt-secret");
  });
});

describe("mapping settings", () => {
  it("suggests defaults that only use existing types", () => {
    const settings = defaultSettings(state);
    expect(settings.classMappings.map((item) => item.className)).toEqual(["cmdb_ci_business_app", "cmdb_ci_appl", "cmdb_ci_server", "cmdb_ci_db_instance"]);
    const typeIds = new Set(state.componentTypes.map((type) => type.id));
    expect(settings.classMappings.every((item) => typeIds.has(item.componentTypeId))).toBe(true);
    expect(settings.relationMappings.length).toBeGreaterThan(0);
    expect(() => parseSettings(settings, state)).not.toThrow();
  });

  it("rejects unknown types, odd table names, duplicates and filters with line breaks", () => {
    const base = defaultSettings(state);
    const bad = [
      { ...base, classMappings: [] },
      { ...base, classMappings: [{ className: "cmdb_ci_server", componentTypeId: "gibt-es-nicht" }] },
      { ...base, classMappings: [{ className: "cmdb_ci_server; drop", componentTypeId: base.classMappings[0].componentTypeId }] },
      { ...base, classMappings: [base.classMappings[0], base.classMappings[0]] },
      { ...base, relationMappings: [{ relationType: "Depends on", connectionTypeId: base.relationMappings[0].connectionTypeId }] },
      { ...base, relationMappings: [{ relationType: "Depends on::Used by", connectionTypeId: "x" }] },
      { ...base, filter: "a=b\nc=d" },
      { ...base, maxItems: 0 },
      { ...base, maxItems: 999999 }
    ];
    for (const item of bad) expect(() => parseSettings(item, state), JSON.stringify(item).slice(0, 120)).toThrow(IntegrationInputError);
  });
});

describe("ServiceNow client against a mock instance", () => {
  let mock: MockServiceNow;
  beforeAll(async () => {
    mock = await startMockServiceNow();
  });
  afterAll(async () => mock.close());
  const client = (password = "geheim-123") => new ServiceNowClient({ instanceUrl: mock.url, username: "eam.integration", password });

  it("tests the login and explains a wrong password", async () => {
    await expect(client().test()).resolves.toBeUndefined();
    await expect(client("falsch").test()).rejects.toThrow(/Anmeldung abgelehnt/);
  });

  it("reads mapped classes incl. subclasses, applies the filter and keeps only relations between imported CIs", async () => {
    const settings = { ...defaultSettings(state), filter: "operational_status=1" };
    const snapshot = await client().snapshot(settings);
    expect(snapshot.items.map((item) => item.name).sort()).toEqual(["CRM Online", "SAP ERP", "Webshop", "erpdb-prod", "srv-erp-01", "srv-web-01"]);
    // „Members::Member of“ ist nicht zugeordnet, srv-alt-07 ist ausgefiltert → beide Beziehungen fehlen.
    expect(snapshot.relations).toHaveLength(5);
    expect(snapshot.warnings).toEqual([]);
    expect(mock.requests.every((line) => line.startsWith("GET /api/now/table/"))).toBe(true);
  });

  it("respects the item limit and reports what was cut", async () => {
    const snapshot = await client().snapshot({ ...defaultSettings(state), maxItems: 2 });
    expect(snapshot.items).toHaveLength(2);
    expect(snapshot.warnings.join(" ")).toMatch(/Obergrenze von 2/);
  });

  it("reports unknown relation types and unknown tables clearly", async () => {
    const settings = defaultSettings(state);
    const unknownType = await client().snapshot({ ...settings, relationMappings: [{ relationType: "Gibt es::nicht", connectionTypeId: settings.relationMappings[0].connectionTypeId }] });
    expect(unknownType.warnings.join(" ")).toMatch(/„Gibt es::nicht“/);
    await expect(client().snapshot({ ...settings, classMappings: [{ className: "cmdb_ci_gibtsnicht", componentTypeId: settings.classMappings[0].componentTypeId }] }))
      .rejects.toThrow(/kennt die Tabelle/);
  });

  it("pages through large tables", async () => {
    for (let index = 0; index < 1200; index += 1) {
      mock.data.cis.push({ sys_id: sysId(`bulk:${index}`), name: `bulk-${index}`, short_description: "", sys_class_name: "cmdb_ci_appl", operational_status: "1" });
    }
    const settings = defaultSettings(state);
    const snapshot = await client().snapshot({ ...settings, classMappings: [{ className: "cmdb_ci_appl", componentTypeId: settings.classMappings[0].componentTypeId }], maxItems: 5000 });
    expect(snapshot.items).toHaveLength(1201);
    mock.data.cis.splice(-1200);
  });
});

describe("ServiceNow client protections", () => {
  const credentials = { instanceUrl: "https://dev1.service-now.com", username: "u", password: "p" };
  const respond = (response: Response): FetchLike => async () => response;

  it("never follows redirects and refuses HTML (sleeping developer instance)", async () => {
    let init: RequestInit | undefined;
    const capture: FetchLike = async (_url, requestInit) => {
      init = requestInit;
      return new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/" } });
    };
    await expect(new ServiceNowClient(credentials, capture).test()).rejects.toThrow(/leitet weiter/);
    expect(init?.redirect).toBe("manual");
    await expect(new ServiceNowClient(credentials, respond(new Response("<html>Instance hibernating</html>", { status: 200 }))).test())
      .rejects.toThrow(/kein JSON/);
  });

  it("maps network failures and missing read rights to readable errors", async () => {
    const offline: FetchLike = async () => { throw new TypeError("fetch failed"); };
    await expect(new ServiceNowClient(credentials, offline).test()).rejects.toThrow(ServiceNowError);
    await expect(new ServiceNowClient(credentials, respond(new Response("{}", { status: 403 }))).test()).rejects.toThrow(/cmdb_read/);
  });
});

describe("mapping into the import pipeline", () => {
  it("creates components and connections with stable external ids and updates them on the next sync", async () => {
    const mock = await startMockServiceNow();
    try {
      const settings = { ...defaultSettings(state), filter: "operational_status=1" };
      const client = new ServiceNowClient({ instanceUrl: mock.url, username: "eam.integration", password: "geheim-123" });
      const file = snapshotToImportFile(await client.snapshot(settings), settings);
      const first = planImport(state, file);
      expect(first.fileErrors).toEqual([]);
      expect(first.summary.elements).toEqual({ new: 6, changed: 0, unchanged: 0, error: 0 });
      expect(first.summary.relations).toEqual({ new: 5, changed: 0, unchanged: 0, error: 0 });
      const erp = first.nextState.components.find((item) => item.name === "SAP ERP");
      expect(erp?.externalId).toBe(ciExternalId(sysId("ci:SAP ERP")));
      expect(isServiceNowExternalId(erp?.externalId)).toBe(true);
      expect(first.nextState.connections.filter((item) => item.externalId?.startsWith("servicenow:rel:"))).toHaveLength(5);

      // Zweiter Lauf ohne Änderungen: nichts zu tun. Umbenennung in ServiceNow → Aktualisierung statt Dublette.
      const again = planImport(first.nextState, snapshotToImportFile(await client.snapshot(settings), settings));
      expect(again.hasChanges).toBe(false);
      mock.data.cis.find((item) => item.name === "SAP ERP")!.name = "SAP S/4HANA";
      const renamedFile = snapshotToImportFile(await client.snapshot(settings), settings);
      expect(snapshotHash(renamedFile)).not.toBe(snapshotHash(file));
      const renamed = planImport(first.nextState, renamedFile);
      expect(renamed.summary.elements).toEqual({ new: 0, changed: 1, unchanged: 5, error: 0 });
      expect(renamed.nextState.components.filter((item) => item.externalId === erp?.externalId).map((item) => item.name)).toEqual(["SAP S/4HANA"]);
    } finally {
      await mock.close();
    }
  });

  it("shows CIs without a name as errors instead of dropping them silently", () => {
    const settings = defaultSettings(state);
    const file = snapshotToImportFile({ items: [{ id: sysId("x"), name: "", description: "", className: "cmdb_ci_appl", mappedClass: "cmdb_ci_appl" }], relations: [], warnings: [], complete: true }, settings);
    const plan = planImport(state, file);
    expect(plan.summary.elements.error).toBe(1);
    expect(plan.rows[0].errors.join(" ")).toMatch(/Name fehlt/);
  });
});

describe("OAuth client credentials", () => {
  it("fetches a token once, uses it as Bearer and explains rejected clients", async () => {
    const mock = await startMockServiceNow();
    try {
      const oauth = new ServiceNowClient({ instanceUrl: mock.url, username: MOCK_OAUTH.clientId, password: MOCK_OAUTH.clientSecret, authMode: "oauth" });
      await oauth.test();
      const snapshot = await oauth.snapshot(defaultSettings(state));
      expect(snapshot.items.length).toBeGreaterThan(0);
      expect(mock.requests.filter((line) => line.startsWith("POST /oauth_token.do"))).toHaveLength(1);
      const wrong = new ServiceNowClient({ instanceUrl: mock.url, username: MOCK_OAUTH.clientId, password: "falsch", authMode: "oauth" });
      await expect(wrong.test()).rejects.toThrow(/Client-ID oder Client-Secret/);
    } finally {
      await mock.close();
    }
  });

  it("names the system property when client credentials are disabled", async () => {
    const disabled: FetchLike = async () => new Response(JSON.stringify({ error: "unsupported_grant_type" }), { status: 400 });
    await expect(new ServiceNowClient({ instanceUrl: "https://dev1.service-now.com", username: "c", password: "s", authMode: "oauth" }, disabled).test())
      .rejects.toThrow(/glide\.oauth\.inbound\.client\.credential\.grant_type\.enabled/);
  });

  it("accepts authMode and autoSync in the settings", () => {
    expect(parseSettings({ ...defaultSettings(state), authMode: "oauth", autoSync: true }, state)).toMatchObject({ authMode: "oauth", autoSync: true });
    expect(() => parseSettings({ ...defaultSettings(state), authMode: "kerberos" }, state)).toThrow(IntegrationInputError);
  });
});

describe("CIs that are gone in ServiceNow", () => {
  const settings = defaultSettings(state);
  const allowAll = () => null;
  async function synced() {
    const mock = await startMockServiceNow();
    const client = new ServiceNowClient({ instanceUrl: mock.url, username: "eam.integration", password: "geheim-123" });
    const first = planImport(state, snapshotToImportFile(await client.snapshot(settings), settings)).nextState;
    // Eine Komponente aus ServiceNow liegt in einem Diagramm und hat eine selbst angelegte Verbindung.
    const erp = first.components.find((item) => item.name === "SAP ERP")!;
    const own = { id: "own-app", name: "Eigene Fachanwendung", componentTypeId: erp.componentTypeId, description: "", properties: {} };
    const withDiagram = {
      ...first,
      components: [...first.components, own],
      connections: [...first.connections, { id: "own-conn", name: "", connectionTypeId: settings.relationMappings[0].connectionTypeId, sourceComponentId: own.id, targetComponentId: erp.id, description: "" }],
      diagrams: [...first.diagrams, { id: "d-sn", name: "SN", description: "", componentIds: [erp.id, own.id], connectionIds: ["own-conn"], positions: { [erp.id]: { x: 1, y: 1 }, [own.id]: { x: 2, y: 2 } } }]
    };
    return { mock, client, state: withDiagram, erp };
  }

  it("lists missing components and relations and removes them incl. attached connections and diagram entries", async () => {
    const { mock, client, state: current, erp } = await synced();
    try {
      mock.data.cis.splice(mock.data.cis.findIndex((item) => item.name === "SAP ERP"), 1);
      const snapshot = await client.snapshot(settings);
      const plan = planRemovals(current, snapshot, allowAll);
      expect(plan.blockedReason).toBeUndefined();
      expect(plan.removals.map((item) => `${item.kind}:${item.label}`)).toEqual(["component:SAP ERP"]);
      // 3 Beziehungen aus ServiceNow + 1 selbst angelegte hängen an SAP ERP.
      expect(plan.removals[0].attachedConnections).toBe(4);
      expect(plan.nextState.components.some((item) => item.id === erp.id)).toBe(false);
      expect(plan.nextState.connections.some((item) => item.sourceComponentId === erp.id || item.targetComponentId === erp.id)).toBe(false);
      const diagram = plan.nextState.diagrams.find((item) => item.id === "d-sn")!;
      expect(diagram.componentIds).not.toContain(erp.id);
      expect(diagram.connectionIds).toEqual([]);
      expect(diagram.positions[erp.id]).toBeUndefined();
    } finally {
      await mock.close();
    }
  });

  it("keeps entries without delete right and refuses to remove after incomplete or empty reads", async () => {
    const { mock, client, state: current } = await synced();
    try {
      mock.data.relations.splice(0, 1);
      const snapshot = await client.snapshot(settings);
      const denied = planRemovals(current, snapshot, () => "Keine Berechtigung");
      expect(denied.removals).toHaveLength(1);
      expect(denied.removals[0]).toMatchObject({ kind: "connection", error: "Keine Berechtigung" });
      expect(denied.nextState.connections).toHaveLength(current.connections.length);
      expect(planRemovals(current, { ...snapshot, complete: false }, allowAll).blockedReason).toMatch(/nicht vollständig/);
      const empty = planRemovals(current, { items: [], relations: [], complete: true }, allowAll);
      expect(empty.blockedReason).toMatch(/keine Einträge/);
      expect(empty.nextState).toBe(current);
    } finally {
      await mock.close();
    }
  });
});

describe("daily automatic sync schedule", () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  const on = { ...defaultSettings(state), autoSync: true };
  it("runs only when switched on, a day after the last success and not right after a failed attempt", () => {
    expect(isAutoSyncDue({ settings: { ...on, autoSync: false }, lastSyncAt: null, lastSyncSummary: null }, now)).toBe(false);
    expect(isAutoSyncDue({ settings: on, lastSyncAt: null, lastSyncSummary: null }, now)).toBe(true);
    expect(isAutoSyncDue({ settings: on, lastSyncAt: new Date(now - 2 * 3600_000), lastSyncSummary: null }, now)).toBe(false);
    expect(isAutoSyncDue({ settings: on, lastSyncAt: new Date(now - 25 * 3600_000), lastSyncSummary: null }, now)).toBe(true);
    expect(isAutoSyncDue({ settings: on, lastSyncAt: null, lastSyncSummary: { error: "x", attemptedAt: new Date(now - 10 * 60_000).toISOString() } }, now)).toBe(false);
    expect(isAutoSyncDue({ settings: on, lastSyncAt: null, lastSyncSummary: { error: "x", attemptedAt: new Date(now - 2 * 3600_000).toISOString() } }, now)).toBe(true);
  });
});

describe("field mappings (CI field → EAM property)", () => {
  const propertyKeys = new Map(state.componentTypes.map((type) => [type.id, new Set(type.customPropertyKeys ?? [])]));

  it("reads mapped fields as display values, fills only types that have the property and tracks changes", async () => {
    const mock = await startMockServiceNow();
    try {
      const settings = { ...defaultSettings(state), filter: "operational_status=1" };
      expect(settings.fieldMappings.map((item) => `${item.field}→${item.property}`)).toEqual(["owned_by→owner", "version→version", "environment→environment", "os→platform"]);
      const client = new ServiceNowClient({ instanceUrl: mock.url, username: "eam.integration", password: "geheim-123" });
      const snapshot = await client.snapshot(settings);
      // Referenzfeld als Name, nicht als sys_id; Klasse weiterhin als Tabellenname.
      const erpItem = snapshot.items.find((item) => item.name === "SAP ERP");
      expect(erpItem).toMatchObject({ className: "cmdb_ci_business_app", fields: { owned_by: "Anna Becker", version: "S/4HANA 2023" } });
      expect(mock.requests.some((line) => line.includes("sysparm_display_value=all"))).toBe(true);

      const plan = planImport(state, snapshotToImportFile(snapshot, settings, propertyKeys));
      expect(plan.fileErrors).toEqual([]);
      expect(plan.fileWarnings).toEqual([]);
      expect(plan.rows.flatMap((row) => row.warnings).filter((text) => text.includes("Eigenschaft"))).toEqual([]);
      expect(plan.nextState.components.find((item) => item.name === "SAP ERP")?.properties).toEqual({ owner: "Anna Becker", version: "S/4HANA 2023" });
      expect(plan.nextState.components.find((item) => item.name === "srv-erp-01")?.properties).toEqual({ platform: "Linux Red Hat", environment: "Production" });

      // Neuer Owner in ServiceNow → genau diese Änderung im EAM.
      mock.data.cis.find((item) => item.name === "SAP ERP")!.extra!.owned_by = { value: sysId("user:Jonas Weber"), display: "Jonas Weber" };
      const again = planImport(plan.nextState, snapshotToImportFile(await client.snapshot(settings), settings, propertyKeys));
      expect(again.summary.elements.changed).toBe(1);
      expect(again.rows.find((row) => row.status === "changed")?.changes).toEqual([{ field: "owner", from: "Anna Becker", to: "Jonas Weber" }]);
    } finally {
      await mock.close();
    }
  });

  it("validates field mappings against the mapped component types", () => {
    const base = defaultSettings(state);
    expect(parseSettings({ ...base, fieldMappings: undefined }, state).fieldMappings).toEqual([]);
    const bad = [
      [{ field: "Owned By", property: "owner" }],
      [{ field: "name", property: "owner" }],
      [{ field: "owned_by", property: "gibt-es-nicht" }],
      [{ field: "owned_by", property: "owner" }, { field: "managed_by", property: "owner" }],
      // Eigenschaft eines Typs, der gar nicht zugeordnet ist (Business Capability hat „criticality“).
      [{ field: "business_criticality", property: "criticality" }]
    ];
    for (const fieldMappings of bad) expect(() => parseSettings({ ...base, fieldMappings }, state), JSON.stringify(fieldMappings)).toThrow(IntegrationInputError);
  });
});

describe("fields owned by ServiceNow", () => {
  const managed = new Map([["ct-app", ["owner"]]]);
  const component = { id: "c1", name: "SAP ERP", componentTypeId: "ct-app", description: "ERP", externalId: ciExternalId(sysId("ci:SAP ERP")), properties: { owner: "Anna", notiz: "x" } };

  it("refuses changes to name, type, description, external id and mapped properties – everything else stays free", () => {
    expect(lockedComponentFields(component, { ...component }, managed)).toEqual([]);
    expect(lockedComponentFields(component, { name: "Neu", description: "anders", componentTypeId: "ct-x", externalId: "" }, managed)).toEqual(["Name", "Typ", "Beschreibung", "Externe ID"]);
    expect(lockedComponentFields(component, { properties: { owner: "Bob", notiz: "x" } }, managed)).toEqual(["owner"]);
    expect(lockedComponentFields(component, { properties: { owner: "Anna", notiz: "eigene Notiz" } }, managed)).toEqual([]);
    expect(lockedComponentFields({ ...component, externalId: "sap:4711" }, { name: "Neu" }, managed)).toEqual([]);
  });

  it("protects type and endpoints of imported connections", () => {
    const connection = { id: "r1", name: "", connectionTypeId: "dep", sourceComponentId: "a", targetComponentId: "b", description: "", externalId: "servicenow:rel:abc" };
    expect(lockedConnectionFields(connection, { name: "frei", description: "frei" })).toEqual([]);
    expect(lockedConnectionFields(connection, { sourceComponentId: "c", connectionTypeId: "x" })).toEqual(["Typ", "Quelle"]);
  });
});
