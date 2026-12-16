import { randomUUID } from "node:crypto";
import request from "supertest";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../server.js";
import { PrismaAuthRepository } from "../auth/prismaAuthRepository.js";
import type { SidebarState } from "./sidebarTypes.js";
import { startMockServiceNow, type MockServiceNow } from "../integrations/servicenow/mockServiceNow.js";

/** Befunde aus dem Testprotokoll vom 16.12.2026 – gegen echtes PostgreSQL (nur req24_test_-Datenbanken). */
const url = process.env.TEST_DATABASE_URL;
if (url && !new URL(url).pathname.startsWith("/req24_test_")) throw new Error("Only isolated req24_test_ databases are permitted.");
const secret = "test-protocol-database-test-signing-secret-32";
// Eigener Client nur fürs Protokoll-Lesen – kleiner Pool, damit parallele DB-Tests nicht an max_connections stoßen.
const limitedUrl = url ? `${url}${url.includes("?") ? "&" : "?"}connection_limit=2` : undefined;
const prisma = new PrismaClient(limitedUrl ? { datasourceUrl: limitedUrl } : undefined);
const repository = new PrismaAuthRepository(prisma);
const app = createApp({ jwtSecret: secret, authRepository: repository, userRepository: repository });
const password = "test-protocol-local-only-password";
let mock: MockServiceNow;
const previousAllowed = process.env.SERVICENOW_ALLOWED_ORIGINS;
// Ein erlaubter, aber geschlossener Port: „Instanz nicht erreichbar“.
const UNREACHABLE = "http://127.0.0.1:9";

beforeAll(async () => {
  mock = await startMockServiceNow();
  process.env.SERVICENOW_ALLOWED_ORIGINS = `${mock.url},${UNREACHABLE}`;
});
afterAll(async () => {
  process.env.SERVICENOW_ALLOWED_ORIGINS = previousAllowed;
  await mock.close();
  await prisma.$disconnect();
});

async function registerCompany() {
  const email = `${randomUUID()}@example.invalid`;
  const result = await request(app).post("/api/auth/register").send({ email, password, companyName: `Protokoll ${email}` });
  expect(result.status).toBe(201);
  return { token: result.body.token as string, companyId: result.body.user.companyId as string };
}

function client(token: string) {
  const auth = { Authorization: `Bearer ${token}` };
  return {
    get: (path: string) => request(app).get(path).set(auth),
    post: (path: string, body: object) => request(app).post(path).set(auth).send(body),
    patch: (path: string, body: object, version?: number) => {
      const call = request(app).patch(path).set(auth);
      return (version ? call.set("If-Match", String(version)) : call).send(body);
    },
    put: (path: string, body: object) => request(app).put(path).set(auth).send(body),
    delete: (path: string) => request(app).delete(path).set(auth)
  };
}

describe.skipIf(!url)("test protocol 2026-12-16 against real PostgreSQL", { timeout: 60_000 }, () => {
  it("keeps the model consistent: unknown types, limits, rules, duplicates and used types", async () => {
    const { token } = await registerCompany();
    const api = client(token);
    const state = (await api.get("/api/sidebar")).body as SidebarState;
    const app1 = state.components[0];
    const appType = state.componentTypes.find((type) => type.id === app1.componentTypeId)!;
    const otherType = state.componentTypes.find((type) => type.id !== appType.id && !state.components.some((item) => item.componentTypeId === type.id))!;

    // LG-03/SEC-03: unbekannter oder fremder Typ → 400 statt 201 mit unsichtbarem Objekt.
    const ghost = await api.post("/api/sidebar/components", { name: "Geist", componentTypeId: "fremder-typ" });
    expect(ghost.status).toBe(400);
    expect(ghost.body.code).toBe("COMPONENT_TYPE_MISSING");

    // LG-07/09/10/11: Grenzen und Steuerzeichen.
    expect((await api.post("/api/sidebar/components", { name: "x".repeat(2000), componentTypeId: appType.id })).status).toBe(400);
    expect((await api.post("/api/sidebar/components", { name: "Null\u0000Byte", componentTypeId: appType.id })).status).toBe(400);
    expect((await api.post("/api/sidebar/components", { name: "abc‮exe", componentTypeId: appType.id })).status).toBe(400);
    expect((await api.post("/api/sidebar/component-types", { name: "Farbtest", color: "red;background:url(javascript:alert(1))" })).status).toBe(400);
    expect((await api.post("/api/sidebar/component-types", { name: "Formtest", shape: "<script>" })).status).toBe(400);

    // LG-06/LG-07: Regeln nur zwischen bestehenden Typen, ohne Widerspruch und ohne Doppelung.
    const connectionType = state.connectionTypes[0];
    const rule = { sourceComponentTypeId: appType.id, connectionTypeId: connectionType.id, targetComponentTypeId: otherType.id };
    expect((await api.post("/api/sidebar/connection-rules", { ...rule, allowed: false, required: true })).status).toBe(400);
    expect((await api.post("/api/sidebar/connection-rules", { ...rule, severity: "banana" })).status).toBe(400);
    expect((await api.post("/api/sidebar/connection-rules", { ...rule, sourceComponentTypeId: "gibt-es-nicht" })).status).toBe(400);
    const existingRule = state.connectionRules[0];
    const duplicateRule = await api.post("/api/sidebar/connection-rules", {
      sourceComponentTypeId: existingRule.sourceComponentTypeId, connectionTypeId: existingRule.connectionTypeId, targetComponentTypeId: existingRule.targetComponentTypeId
    });
    expect(duplicateRule.status).toBe(409);
    expect(duplicateRule.body.code).toBe("DUPLICATE_CONNECTION_RULE");

    // LG-05: dieselbe Verbindung (Quelle, Typ, Ziel) nur einmal.
    const connection = state.connections[0];
    const duplicate = await api.post("/api/sidebar/connections", {
      connectionTypeId: connection.connectionTypeId, sourceComponentId: connection.sourceComponentId, targetComponentId: connection.targetComponentId
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toMatchObject({ code: "DUPLICATE_CONNECTION", existingId: connection.id });

    // LG-01: Ein benutzter Typ wird nicht gelöscht – nichts verschwindet still.
    const used = await api.delete(`/api/sidebar/component-types/${appType.id}`);
    expect(used.status).toBe(409);
    expect(used.body.code).toBe("TYPE_IN_USE");
    expect(used.body.error).toMatch(/Komponente/);
    const usedConnectionType = await api.delete(`/api/sidebar/connection-types/${connection.connectionTypeId}`);
    expect(usedConnectionType.status).toBe(409);
    const after = (await api.get("/api/sidebar")).body as SidebarState;
    expect(after.componentTypes.some((type) => type.id === appType.id)).toBe(true);
    expect(after.components).toHaveLength(state.components.length);
    expect(after.connectionRules).toHaveLength(state.connectionRules.length);

    // Ein unbenutzter Typ lässt sich weiter löschen.
    const spare = await api.post("/api/sidebar/component-types", { name: "Wegwerf-Typ" });
    expect(spare.status).toBe(201);
    expect((await api.delete(`/api/sidebar/component-types/${spare.body.id}`)).status).toBe(204);

    // LG-02 (Bearbeiten): ein Typwechsel, den der Viewpoint eines Diagramms verbietet, wird abgelehnt.
    const loner = await api.post("/api/sidebar/components", { name: "Einzelgänger", componentTypeId: appType.id });
    expect(loner.status).toBe(201);
    const viewpoint = await api.post("/api/sidebar/viewpoints", { name: "Nur dieser Typ", allowedComponentTypeIds: [appType.id] });
    expect(viewpoint.status).toBe(201);
    const diagram = await api.post("/api/sidebar/diagrams", { name: "Typtest", viewpointId: viewpoint.body.id });
    expect(diagram.status).toBe(201);
    const placed = await api.patch(`/api/sidebar/diagrams/${diagram.body.id}`, { componentIds: [loner.body.id], positions: { [loner.body.id]: { x: 0, y: 0 } } }, diagram.body.version);
    expect(placed.status).toBe(200);
    const switched = await api.patch(`/api/sidebar/components/${loner.body.id}`, { componentTypeId: otherType.id }, loner.body.version);
    expect(switched.status).toBe(400);
    expect(switched.body.code).toBe("TYPE_CHANGE_VIEWPOINT_DENIED");

    // SEC-04: Angemeldete bekommen für Unbekanntes 404/405 statt 403.
    expect((await api.get(`/api/sidebar/components/${app1.id}`)).status).toBe(405);
    expect((await api.get("/api/sidebar/gibt-es-nicht")).status).toBe(404);
  });

  it("reports the real state of a CMDB connection and protects its mapping", async () => {
    const { token, companyId } = await registerCompany();
    const api = client(token);
    const initial = (await api.get("/api/integrations/servicenow")).body;
    const base = { username: "eam.integration", password: "geheim-123", settings: initial.settings };

    // SN-01/SN-02: unerreichbar → speicherbar, aber „nicht geprüft“; täglicher Abgleich erst nach erfolgreicher Verbindung.
    expect((await api.put("/api/integrations/servicenow", { ...base, instanceUrl: UNREACHABLE, version: 0, settings: { ...base.settings, autoSync: true } })).status).toBe(400);
    const unverified = await api.put("/api/integrations/servicenow", { ...base, instanceUrl: UNREACHABLE, version: 0 });
    expect(unverified.status).toBe(200);
    expect(unverified.body.verificationError).toMatch(/nicht erreichbar/);
    expect((await api.get("/api/integrations/servicenow")).body.settings.verifiedAt).toBeUndefined();
    const unreachable = await api.post("/api/integrations/servicenow/test", { ...base, instanceUrl: UNREACHABLE });
    expect(unreachable.status).toBe(502);
    expect(unreachable.body).toMatchObject({ code: "SOURCE_SYSTEM_ERROR", source: "servicenow" });

    // Mit funktionierender Instanz wird der Zugang „geprüft“ – auch ein späterer Test des gespeicherten Zugangs zählt.
    const verified = await api.put("/api/integrations/servicenow", { ...base, instanceUrl: mock.url, version: 1 });
    expect(verified.status).toBe(200);
    expect(verified.body.verificationError).toBeNull();
    expect(verified.body.settings.verifiedAt).toEqual(expect.any(String));
    const retest = await api.post("/api/integrations/servicenow/test", { ...base, password: "", instanceUrl: mock.url });
    expect(retest.body.verifiedAt).toEqual(expect.any(String));
    expect((await api.get("/api/integrations/servicenow")).body.version).toBe(2); // Test erhöht die Version nicht.

    // SN-05/SN-06: unsinnige Zuordnungen werden abgelehnt.
    const state = (await api.get("/api/sidebar")).body as SidebarState;
    const bpmn = state.componentTypes.find((type) => type.category === "BPMN" || type.layer === "BPMN")!;
    const settings = verified.body.settings;
    const put = (change: object) => api.put("/api/integrations/servicenow", { ...base, password: "", instanceUrl: mock.url, version: 2, settings: { ...settings, ...change } });
    expect((await put({ classMappings: [...settings.classMappings, { className: "sys_user", componentTypeId: settings.classMappings[0].componentTypeId }] })).status).toBe(400);
    expect((await put({ classMappings: [{ className: "cmdb_ci_server", componentTypeId: bpmn.id }] })).status).toBe(400);
    const reportsTo = state.connectionTypes.find((type) => type.name === "reports_to")!;
    expect((await put({ relationMappings: [{ relationType: "Runs on::Runs", connectionTypeId: reportsTo.id }] })).body.error).toMatch(/Connection Rules/);

    // SN-08: das Protokoll nennt, was sich geändert hat – vorher/nachher.
    expect((await put({ maxItems: 250, autoSync: true })).status).toBe(200);
    const audit = await prisma.auditLogEntry.findFirstOrThrow({ where: { companyId, action: "integration.update" }, orderBy: { createdAt: "desc" } });
    expect(audit.summary).toMatch(/Einstellungen geändert \(Obergrenze, Täglicher Abgleich\)/);
    expect(audit.details).toMatchObject({ changes: { Obergrenze: { vorher: 1000, nachher: 250 }, "Täglicher Abgleich": { vorher: "aus", nachher: "an" } } });

    // SN-03: ein zugeordneter Typ lässt sich nicht löschen – die Meldung nennt die Zuordnung.
    const spare = await api.post("/api/sidebar/component-types", { name: "Nur CMDB" });
    const current = (await api.get("/api/integrations/servicenow")).body;
    const mapped = await api.put("/api/integrations/servicenow", {
      ...base, password: "", instanceUrl: mock.url, version: current.version,
      settings: { ...current.settings, classMappings: [...current.settings.classMappings, { className: "cmdb_ci_win_server", componentTypeId: spare.body.id }] }
    });
    expect(mapped.status).toBe(200);
    const blocked = await api.delete(`/api/sidebar/component-types/${spare.body.id}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatch(/Zuordnung in ServiceNow \(cmdb_ci_win_server\)/);
    expect((await api.get("/api/integrations/servicenow")).body.mappingIssues).toEqual([]);
  });
});
