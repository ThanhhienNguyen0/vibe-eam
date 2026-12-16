import { randomUUID } from "node:crypto";
import request from "supertest";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../server.js";
import { PrismaAuthRepository } from "../auth/prismaAuthRepository.js";
import type { Role } from "../auth/policy.js";
import type { SidebarState } from "../Sidebar/sidebarTypes.js";
import { MOCK_OAUTH, startMockServiceNow, type MockServiceNow } from "./servicenow/mockServiceNow.js";
import { createSecretBox, integrationSecret } from "./secretBox.js";
import { runDueAutoSyncs } from "./sync.js";
import { MOCK_JIRA, startMockJiraAssets, type MockJiraAssets } from "./jira/mockJiraAssets.js";
import { MOCK_REST, startMockRestCmdb, type MockRestCmdb } from "./rest/mockRestCmdb.js";

// Runs only against an isolated req24_test_ database.
const url = process.env.TEST_DATABASE_URL;
if (url && !new URL(url).pathname.startsWith("/req24_test_")) throw new Error("Only isolated req24_test_ databases are permitted.");
const secret = "integration-database-test-only-signing-secret-32";
const prisma = new PrismaClient(url ? { datasourceUrl: url } : undefined);
const repository = new PrismaAuthRepository(prisma);
const app = createApp({ jwtSecret: secret, authRepository: repository, userRepository: repository });
const password = "integration-local-test-only-password";
const SN_PASSWORD = "geheim-123";
let mock: MockServiceNow;
let jira: MockJiraAssets;
let rest: MockRestCmdb;
const previousAllowed = process.env.SERVICENOW_ALLOWED_ORIGINS;
const previousJiraAllowed = process.env.JIRA_ALLOWED_ORIGINS;
const previousRestAllowed = process.env.REST_CMDB_ALLOWED_ORIGINS;

beforeAll(async () => {
  mock = await startMockServiceNow();
  jira = await startMockJiraAssets();
  process.env.SERVICENOW_ALLOWED_ORIGINS = mock.url;
  process.env.JIRA_ALLOWED_ORIGINS = jira.url;
  rest = await startMockRestCmdb();
  process.env.REST_CMDB_ALLOWED_ORIGINS = rest.url;
});
afterAll(async () => {
  process.env.SERVICENOW_ALLOWED_ORIGINS = previousAllowed;
  process.env.JIRA_ALLOWED_ORIGINS = previousJiraAllowed;
  process.env.REST_CMDB_ALLOWED_ORIGINS = previousRestAllowed;
  await rest.close();
  await mock.close();
  await jira.close();
  await prisma.$disconnect();
});

async function registerCompany() {
  const email = `${randomUUID()}@example.invalid`;
  const result = await request(app).post("/api/auth/register").send({ email, password, companyName: `SN Test ${email}` });
  expect(result.status).toBe(201);
  return { token: result.body.token as string, companyId: result.body.user.companyId as string };
}

async function addUser(adminToken: string, role: Role) {
  const email = `${randomUUID()}@example.invalid`;
  expect((await request(app).post("/api/users").set("Authorization", `Bearer ${adminToken}`).send({ email, password, role })).status).toBe(201);
  const login = await request(app).post("/api/auth/login").send({ email, password });
  return login.body.token as string;
}

const api = (token: string) => ({
  get: () => request(app).get("/api/integrations/servicenow").set("Authorization", `Bearer ${token}`),
  put: (body: Record<string, unknown>) => request(app).put("/api/integrations/servicenow").set("Authorization", `Bearer ${token}`).send(body),
  test: (body: Record<string, unknown>) => request(app).post("/api/integrations/servicenow/test").set("Authorization", `Bearer ${token}`).send(body),
  preview: () => request(app).post("/api/integrations/servicenow/preview").set("Authorization", `Bearer ${token}`),
  commit: (query: string) => request(app).post(`/api/integrations/servicenow/commit?${query}`).set("Authorization", `Bearer ${token}`)
});
const sidebar = async (token: string) => (await request(app).get("/api/sidebar").set("Authorization", `Bearer ${token}`)).body as SidebarState;

// Unter voller Parallel-Last brauchen die Ende-zu-Ende-Abläufe mehr als die Standard-5-Sekunden.
describe.skipIf(!url)("#157 ServiceNow CMDB interface against real PostgreSQL", { timeout: 60_000 }, () => {
  it("stores the connection encrypted, enforces rights and syncs CIs and relations with preview, audit and conflict checks", async () => {
    const admin = await registerCompany();
    const architect = await addUser(admin.token, "Architect");
    const modeler = await addUser(admin.token, "Modeler");
    const viewer = await addUser(admin.token, "Viewer");

    // Noch nicht eingerichtet: Vorschlag für die Zuordnung, Abgleich nicht möglich.
    const initial = await api(admin.token).get();
    expect(initial.status).toBe(200);
    expect(initial.body).toMatchObject({ configured: false, version: 0, hasPassword: false, canManage: true, canSync: true });
    const settings = { ...initial.body.settings, filter: "operational_status=1" };
    expect((await api(architect).preview()).status).toBe(409);

    // Nur „Integrationen verwalten“ darf den Zugang ändern oder testen.
    const form = { instanceUrl: mock.url, username: "eam.integration", password: SN_PASSWORD, settings, version: 0 };
    for (const token of [architect, modeler, viewer]) {
      expect((await api(token).put(form)).status).toBe(403);
      expect((await api(token).test(form)).status).toBe(403);
    }
    expect((await api(viewer).preview()).status).toBe(403);
    expect((await api(modeler).preview()).status).toBe(403);

    // Eingaben werden geprüft, fremde Ziele abgelehnt.
    expect((await api(admin.token).put({ ...form, password: "" })).body.error).toMatch(/Passwort/);
    expect((await api(admin.token).put({ ...form, instanceUrl: "http://169.254.169.254" })).status).toBe(400);
    expect((await api(admin.token).test({ ...form, password: "falsch" })).status).toBe(502);
    const tested = await api(admin.token).test(form);
    expect(tested.status).toBe(200);

    const saved = await api(admin.token).put(form);
    expect(saved.status).toBe(200);
    expect(saved.body.version).toBe(1);
    expect(JSON.stringify(saved.body)).not.toContain(SN_PASSWORD);
    const row = await prisma.integrationConnection.findFirstOrThrow({ where: { companyId: admin.companyId } });
    expect(row.secretCipher).toMatch(/^v1\./);
    expect(row.secretCipher).not.toContain(SN_PASSWORD);
    expect((await api(admin.token).put(form)).status).toBe(409); // veraltete Version

    // Lesen: Passwort nie, Benutzername nur für Verwaltende.
    const asAdmin = await api(admin.token).get();
    expect(asAdmin.body).toMatchObject({ configured: true, version: 1, username: "eam.integration", hasPassword: true });
    const asViewer = await api(viewer).get();
    expect(asViewer.body).toMatchObject({ configured: true, username: "", canManage: false, canSync: false });
    expect(JSON.stringify(asViewer.body) + JSON.stringify(asAdmin.body)).not.toContain(SN_PASSWORD);

    // Gespeichertes Passwort darf nicht an ein anderes Ziel/einen anderen Benutzer gehen.
    expect((await api(admin.token).test({ ...form, password: "", username: "anderer" })).body.error).toMatch(/neu eingeben/);
    expect((await api(admin.token).test({ ...form, password: "" })).status).toBe(200);

    const configAudit = await prisma.auditLogEntry.findFirstOrThrow({ where: { companyId: admin.companyId, action: "integration.create" } });
    expect(JSON.stringify(configAudit)).not.toContain(SN_PASSWORD);
    expect(configAudit.details).toMatchObject({ passwordChanged: true, instanceUrl: mock.url });

    // Vorschau schreibt nichts.
    const before = await sidebar(architect);
    const preview = await api(architect).preview();
    expect(preview.status).toBe(200);
    expect(preview.body.summary.elements).toEqual({ new: 6, changed: 0, unchanged: 0, error: 0 });
    expect(preview.body.summary.relations).toEqual({ new: 5, changed: 0, unchanged: 0, error: 0 });
    expect(preview.body.canCommit).toBe(true);
    expect((await sidebar(architect)).components).toHaveLength(before.components.length);

    expect((await api(architect).commit(`expectedRevision=${preview.body.dataRevision}`)).status).toBe(428);
    expect((await api(architect).commit(`expectedRevision=${preview.body.dataRevision}&sourceHash=anders`)).body.code).toBe("SERVICENOW_SOURCE_CHANGED");
    const commit = await api(architect).commit(`expectedRevision=${preview.body.dataRevision}&sourceHash=${preview.body.sourceHash}`);
    expect(commit.status).toBe(200);
    expect(commit.body.applied).toBe(true);
    const after = await sidebar(architect);
    const imported = after.components.filter((item) => item.externalId?.startsWith("servicenow:"));
    expect(imported.map((item) => item.name).sort()).toEqual(["CRM Online", "SAP ERP", "Webshop", "erpdb-prod", "srv-erp-01", "srv-web-01"]);
    expect(after.connections.filter((item) => item.externalId?.startsWith("servicenow:rel:"))).toHaveLength(5);
    const syncAudit = await prisma.auditLogEntry.findFirstOrThrow({ where: { companyId: admin.companyId, action: "import.servicenow" } });
    expect(syncAudit.summary).toMatch(/11 neu/);
    expect((await api(viewer).get()).body.lastSyncSummary).toMatchObject({ created: 11 });

    // Zweiter Lauf: nichts zu tun. Änderung in ServiceNow zwischen Vorschau und Übernahme wird erkannt.
    const again = await api(architect).preview();
    expect(again.body.applicableRows).toBe(0);
    const erp = mock.data.cis.find((item) => item.name === "SAP ERP")!;
    erp.name = "SAP S/4HANA";
    const renamedPreview = await api(architect).preview();
    expect(renamedPreview.body.summary.elements).toMatchObject({ new: 0, changed: 1 });
    erp.name = "SAP S/4HANA Cloud";
    const stale = await api(architect).commit(`expectedRevision=${renamedPreview.body.dataRevision}&sourceHash=${renamedPreview.body.sourceHash}`);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("SERVICENOW_SOURCE_CHANGED");
    const fresh = await api(architect).preview();
    expect((await api(architect).commit(`expectedRevision=${fresh.body.dataRevision}&sourceHash=${fresh.body.sourceHash}`)).status).toBe(200);
    const renamed = (await sidebar(viewer)).components.filter((item) => item.externalId === `servicenow:${erp.sys_id}`);
    expect(renamed.map((item) => item.name)).toEqual(["SAP S/4HANA Cloud"]);
    erp.name = "SAP ERP";

    // Andere Firma sieht nichts davon.
    const other = await registerCompany();
    expect((await api(other.token).get()).body).toMatchObject({ configured: false, instanceUrl: "" });
  });

  it("removes CIs that are gone only on request and with delete rights, and runs the daily sync as system without removing", async () => {
    const admin = await registerCompany();
    const architect = await addUser(admin.token, "Architect");
    const settings = { ...(await api(admin.token).get()).body.settings, filter: "operational_status=1" };
    // OAuth statt Benutzer/Passwort.
    const form = { instanceUrl: mock.url, username: MOCK_OAUTH.clientId, password: MOCK_OAUTH.clientSecret, settings: { ...settings, authMode: "oauth" }, version: 0 };
    expect((await api(admin.token).test({ ...form, authMode: "oauth" })).status).toBe(200);
    expect((await api(admin.token).test({ ...form, authMode: "oauth", password: "falsch" })).body.error).toMatch(/Client-Secret/);
    expect((await api(admin.token).put(form)).status).toBe(200);
    // Anmeldeart wechseln ohne neues Geheimnis ist nicht erlaubt.
    expect((await api(admin.token).put({ ...form, password: "", settings: { ...settings, authMode: "basic" }, version: 1 })).body.error).toMatch(/neu eingeben/);

    let preview = await api(admin.token).preview();
    expect(preview.body.removals).toEqual([]);
    expect((await api(admin.token).commit(`expectedRevision=${preview.body.dataRevision}&sourceHash=${preview.body.sourceHash}`)).status).toBe(200);
    let model = await sidebar(admin.token);
    const web = model.components.find((item) => item.name === "srv-web-01")!;
    // In ein Diagramm legen, damit das Entfernen auch die Diagramm-Einträge bereinigen muss.
    const diagram = model.diagrams[0];
    await prisma.diagramComponentMembership.create({ data: { diagramId: diagram.id, componentId: web.id, position: { x: 10, y: 10 } } });
      expect((await sidebar(admin.token)).diagrams.find((item) => item.id === diagram.id)?.componentIds).toContain(web.id);

    // CI verschwindet in ServiceNow.
    const index = mock.data.cis.findIndex((item) => item.name === "srv-web-01");
    const [gone] = mock.data.cis.splice(index, 1);
    try {
      preview = await api(architect).preview();
      expect(preview.body.removals.map((item: { label: string }) => item.label)).toEqual(["srv-web-01"]);
      expect(preview.body.removableCount).toBe(1);
      // Ohne ausdrücklichen Wunsch bleibt es stehen.
      const keep = await api(architect).commit(`expectedRevision=${preview.body.dataRevision}&sourceHash=${preview.body.sourceHash}`);
      expect(keep.body.removed).toBe(0);
      expect((await sidebar(admin.token)).components.some((item) => item.id === web.id)).toBe(true);

      // Mit ausdrücklichem Wunsch: Komponente, ihre Verbindungen und Diagramm-Einträge verschwinden.
      preview = await api(architect).preview();
      const removed = await api(architect).commit(`expectedRevision=${preview.body.dataRevision}&sourceHash=${preview.body.sourceHash}&removeMissing=true`);
      expect(removed.status).toBe(200);
      expect(removed.body.removed).toBe(1);
      model = await sidebar(admin.token);
      expect(model.components.some((item) => item.id === web.id)).toBe(false);
      expect(model.connections.some((item) => item.sourceComponentId === web.id || item.targetComponentId === web.id)).toBe(false);
      expect(model.diagrams.every((item) => !item.componentIds.includes(web.id))).toBe(true);
      const audit = await prisma.auditLogEntry.findFirstOrThrow({ where: { companyId: admin.companyId, action: "import.servicenow", summary: { contains: "1 entfernt" } } });
      expect(JSON.stringify(audit.details)).toContain("srv-web-01");
    } finally {
      mock.data.cis.splice(index, 0, gone);
    }

    // Täglicher Abgleich: erst einschalten, dann läuft er als System und entfernt nie etwas.
    const current = await api(admin.token).get();
    expect((await api(admin.token).put({ ...form, password: "", settings: { ...current.body.settings, autoSync: true }, version: current.body.version })).status).toBe(200);
    await prisma.integrationConnection.updateMany({ where: { companyId: admin.companyId }, data: { lastSyncAt: new Date(Date.now() - 25 * 3600_000), lastSyncSummary: {} } });
    mock.data.cis.find((item) => item.name === "CRM Online")!.name = "CRM Cloud";
    const goneAgain = mock.data.cis.splice(mock.data.cis.findIndex((item) => item.name === "erpdb-prod"), 1)[0];
    try {
      const box = createSecretBox(integrationSecret(secret, {}));
      expect(await runDueAutoSyncs({ box })).toBeGreaterThanOrEqual(1);
      model = await sidebar(admin.token);
      expect(model.components.some((item) => item.name === "CRM Cloud")).toBe(true);
      expect(model.components.some((item) => item.name === "erpdb-prod")).toBe(true); // nicht entfernt
      const auto = await prisma.auditLogEntry.findFirstOrThrow({ where: { companyId: admin.companyId, summary: { contains: "(automatisch)" } }, orderBy: { createdAt: "desc" } });
      expect(auto).toMatchObject({ actorType: "system", actorLabel: "ServiceNow-Abgleich (automatisch)", userId: null });
      expect((await api(admin.token).get()).body.lastSyncSummary).toMatchObject({ automatic: true, changed: 1, removed: 0 });
      // Verlauf: neueste zuerst, mit Auslöser.
      const history = (await api(admin.token).get()).body.syncHistory as Array<{ actor: string; automatic: boolean; succeeded: boolean; changed?: number; removed?: number }>;
      expect(history[0]).toMatchObject({ actor: "ServiceNow-Abgleich (automatisch)", automatic: true, succeeded: true, changed: 1 });
      expect(history.some((entry) => !entry.automatic && entry.removed === 1)).toBe(true);
      expect(history.every((entry) => entry.actor)).toBe(true);
      // Gleich danach ist nichts fällig.
      const before = await prisma.auditLogEntry.count({ where: { companyId: admin.companyId } });
      await runDueAutoSyncs({ box });
      expect(await prisma.auditLogEntry.count({ where: { companyId: admin.companyId } })).toBe(before);
    } finally {
      mock.data.cis.find((item) => item.name === "CRM Cloud")!.name = "CRM Online";
      mock.data.cis.push(goneAgain);
    }

    // Was aus ServiceNow kommt, wird dort gepflegt: Name und zugeordnete Eigenschaften sind gesperrt, eigene Eigenschaften frei.
    model = await sidebar(admin.token);
    const erp = model.components.find((item) => item.name === "SAP ERP")!;
    expect(erp.properties.owner).toBe("Anna Becker");
    const patch = (body: Record<string, unknown>) => request(app).patch(`/api/sidebar/components/${erp.id}`)
      .set("Authorization", `Bearer ${admin.token}`).set("If-Match", String(erp.version ?? 1)).send(body);
    const renamed = await patch({ name: "Mein ERP" });
    expect(renamed.status).toBe(409);
    expect(renamed.body).toMatchObject({ code: "MANAGED_BY_SOURCE_SYSTEM", fields: ["Name"] });
    expect((await patch({ properties: { ...erp.properties, owner: "Jemand" } })).body.fields).toEqual(["owner"]);
    expect((await patch({ properties: { ...erp.properties, notiz: "eigene Notiz" } })).status).toBe(200);
    // Manuelle Fehler beim Verbindungstest bleiben außen vor; ein fehlgeschlagener automatischer Lauf landet im Verlauf.
    const failing = await prisma.integrationConnection.findFirstOrThrow({ where: { companyId: admin.companyId } });
    await prisma.integrationConnection.update({ where: { id: failing.id }, data: { secretCipher: createSecretBox(integrationSecret(secret, {})).seal("falsch"), lastSyncAt: new Date(Date.now() - 25 * 3600_000), lastSyncSummary: {} } });
    await runDueAutoSyncs({ box: createSecretBox(integrationSecret(secret, {})) });
    const afterFailure = (await api(admin.token).get()).body;
    expect(afterFailure.syncHistory[0]).toMatchObject({ automatic: true, succeeded: false });
    expect(afterFailure.syncHistory[0].error).toMatch(/abgelehnt/);
    expect(afterFailure.lastSyncSummary.error).toMatch(/abgelehnt/);
  });

  it("connects Jira Assets next to ServiceNow with the same preview, commit, lock and history", async () => {
    const admin = await registerCompany();
    const jiraApi = (token: string) => ({
      get: () => request(app).get("/api/integrations/jira-assets").set("Authorization", `Bearer ${token}`),
      put: (body: Record<string, unknown>) => request(app).put("/api/integrations/jira-assets").set("Authorization", `Bearer ${token}`).send(body),
      test: (body: Record<string, unknown>) => request(app).post("/api/integrations/jira-assets/test").set("Authorization", `Bearer ${token}`).send(body),
      preview: () => request(app).post("/api/integrations/jira-assets/preview").set("Authorization", `Bearer ${token}`),
      commit: (query: string) => request(app).post(`/api/integrations/jira-assets/commit?${query}`).set("Authorization", `Bearer ${token}`)
    });
    expect((await request(app).get("/api/integrations/gibt-es-nicht").set("Authorization", `Bearer ${admin.token}`)).status).toBe(404);

    const initial = await jiraApi(admin.token).get();
    expect(initial.body).toMatchObject({ configured: false });
    expect(initial.body.settings.classMappings.map((item: { className: string }) => item.className)).toEqual(["Application", "Server"]);
    const form = { instanceUrl: jira.url, username: MOCK_JIRA.email, password: MOCK_JIRA.token, settings: initial.body.settings, version: 0 };
    expect((await jiraApi(admin.token).test({ ...form, password: "falsch" })).body.error).toMatch(/API-Token/);
    expect((await jiraApi(admin.token).put({ ...form, settings: { ...form.settings, authMode: "oauth" } })).status).toBe(400);
    expect((await jiraApi(admin.token).put(form)).status).toBe(200);
    const stored = await prisma.integrationConnection.findFirstOrThrow({ where: { companyId: admin.companyId, kind: "jira-assets" } });
    expect(stored.secretCipher).not.toContain(MOCK_JIRA.token);

    // ServiceNow daneben: getrennte Einstellungen, getrennte Elemente.
    const snSettings = (await api(admin.token).get()).body.settings;
    expect((await api(admin.token).put({ instanceUrl: mock.url, username: "eam.integration", password: SN_PASSWORD, settings: { ...snSettings, filter: "operational_status=1" }, version: 0 })).status).toBe(200);

    const preview = await jiraApi(admin.token).preview();
    expect(preview.status).toBe(200);
    expect(preview.body.source).toEqual({ items: 5, relations: 3 });
    const commit = await jiraApi(admin.token).commit(`expectedRevision=${preview.body.dataRevision}&sourceHash=${preview.body.sourceHash}`);
    expect(commit.status).toBe(200);
    const snPreview = await api(admin.token).preview();
    expect((await api(admin.token).commit(`expectedRevision=${snPreview.body.dataRevision}&sourceHash=${snPreview.body.sourceHash}`)).status).toBe(200);

    const model = await sidebar(admin.token);
    expect(model.components.filter((item) => item.externalId?.startsWith("jira-assets:"))).toHaveLength(5);
    expect(model.components.filter((item) => item.externalId?.startsWith("servicenow:"))).toHaveLength(6);
    // Beide Systeme liefern ein „SAP ERP“ – es sind verschiedene Elemente (verschiedene Externe IDs).
    const jiraErp = model.components.find((item) => item.externalId === "jira-assets:101")!;
    expect(jiraErp.properties).toMatchObject({ owner: "Anna Becker" });

    // Entfernen in Jira plant nur Jira-Elemente, nie die aus ServiceNow.
    const index = jira.data.objects.findIndex((item) => item.label === "Webshop");
    const [gone] = jira.data.objects.splice(index, 1);
    try {
      const again = await jiraApi(admin.token).preview();
      expect(again.body.removals.map((item: { label: string }) => item.label)).toEqual(["Webshop"]);
    } finally {
      jira.data.objects.splice(index, 0, gone);
    }

    const locked = await request(app).patch(`/api/sidebar/components/${jiraErp.id}`).set("Authorization", `Bearer ${admin.token}`)
      .set("If-Match", String(jiraErp.version ?? 1)).send({ name: "Mein ERP" });
    expect(locked.status).toBe(409);
    expect(locked.body).toMatchObject({ code: "MANAGED_BY_SOURCE_SYSTEM", source: "jira-assets" });
    expect(locked.body.error).toMatch(/Jira Assets/);

    const audit = await prisma.auditLogEntry.findFirstOrThrow({ where: { companyId: admin.companyId, action: "import.jira-assets" } });
    expect(audit.summary).toMatch(/^Jira-Assets-Abgleich/);
    expect((await jiraApi(admin.token).get()).body.syncHistory[0]).toMatchObject({ succeeded: true, created: 8 });
  });

  it("lets the model and all integration settings load in parallel on the very first visit of a new company", async () => {
    for (let round = 0; round < 3; round += 1) {
      const admin = await registerCompany();
      const paths = ["/api/sidebar", "/api/integrations/servicenow", "/api/integrations/jira-assets", "/api/integrations/rest", "/api/sidebar"];
      const responses = await Promise.all(paths.map((path) => request(app).get(path).set("Authorization", `Bearer ${admin.token}`)));
      expect(responses.map((response) => response.status)).toEqual(paths.map(() => 200));
    }
  });

  it("connects any other CMDB via REST/JSON with token login, refusing internal addresses", async () => {
    const admin = await registerCompany();
    const restApi = (token: string) => ({
      get: () => request(app).get("/api/integrations/rest").set("Authorization", `Bearer ${token}`),
      put: (body: Record<string, unknown>) => request(app).put("/api/integrations/rest").set("Authorization", `Bearer ${token}`).send(body),
      test: (body: Record<string, unknown>) => request(app).post("/api/integrations/rest/test").set("Authorization", `Bearer ${token}`).send(body),
      preview: () => request(app).post("/api/integrations/rest/preview").set("Authorization", `Bearer ${token}`),
      commit: (query: string) => request(app).post(`/api/integrations/rest/commit?${query}`).set("Authorization", `Bearer ${token}`)
    });
    const initial = await restApi(admin.token).get();
    expect(initial.body).toMatchObject({ configured: false, settings: { authMode: "token", source: { itemsPath: "/api/cis" } } });
    const settings = { ...initial.body.settings, fieldMappings: [...initial.body.settings.fieldMappings.filter((item: { field: string }) => item.field !== "environment"), { field: "attributes.environment", property: "environment" }] };
    const form = { instanceUrl: rest.url, username: "Authorization", password: MOCK_REST.token, settings, version: 0 };

    // Interne Adressen und unsichere Header sind gesperrt.
    for (const instanceUrl of ["https://169.254.169.254", "https://localhost", "http://cmdb.example.com"]) {
      const refused = await restApi(admin.token).test({ ...form, instanceUrl, authMode: "token", source: settings.source });
      expect(refused.status, instanceUrl).toBe(400);
    }
    expect((await restApi(admin.token).test({ ...form, username: "Host", authMode: "token", source: settings.source })).status).toBe(400);
    expect((await restApi(admin.token).test({ ...form, password: "falsch", authMode: "token", source: settings.source })).body.error).toMatch(/Anmeldung abgelehnt/);
    const tested = await restApi(admin.token).test({ ...form, authMode: "token", source: settings.source });
    expect(tested.status).toBe(200);
    expect((await restApi(admin.token).put({ ...form, settings: { ...settings, source: { ...settings.source, itemsPath: "//evil" } } })).status).toBe(400);
    expect((await restApi(admin.token).put(form)).status).toBe(200);
    const stored = await prisma.integrationConnection.findFirstOrThrow({ where: { companyId: admin.companyId, kind: "rest" } });
    expect(stored.secretCipher).not.toContain(MOCK_REST.token);

    const preview = await restApi(admin.token).preview();
    expect(preview.status).toBe(200);
    expect(preview.body.source).toEqual({ items: 5, relations: 3 });
    expect((await restApi(admin.token).commit(`expectedRevision=${preview.body.dataRevision}&sourceHash=${preview.body.sourceHash}`)).status).toBe(200);
    const model = await sidebar(admin.token);
    const erp = model.components.find((item) => item.externalId === "rest-cmdb:app-1")!;
    expect(erp.properties).toMatchObject({ owner: "Anna Becker", version: "S/4HANA 2023" });
    expect(model.components.find((item) => item.externalId === "rest-cmdb:srv-1")?.properties).toMatchObject({ environment: "Production" });

    const locked = await request(app).patch(`/api/sidebar/components/${erp.id}`).set("Authorization", `Bearer ${admin.token}`)
      .set("If-Match", String(erp.version ?? 1)).send({ name: "Mein ERP" });
    expect(locked.status).toBe(409);
    expect(locked.body).toMatchObject({ code: "MANAGED_BY_SOURCE_SYSTEM", source: "rest" });
    const audit = await prisma.auditLogEntry.findFirstOrThrow({ where: { companyId: admin.companyId, action: "import.rest" } });
    expect(audit.summary).toMatch(/^REST-CMDB-Abgleich/);
  });
});
