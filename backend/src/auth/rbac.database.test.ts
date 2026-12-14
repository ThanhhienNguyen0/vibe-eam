import { execFileSync, spawnSync } from "node:child_process";
import { readFile, readdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import request from "supertest";
import { PrismaClient } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../server.js";
import { PrismaAuthRepository } from "./prismaAuthRepository.js";
import { demoCredentials, DEMO_EMAILS, DEMO_ROLES } from "./demoSeed.js";
import type { Role } from "./policy.js";
import { DEFAULT_COMPANY_ID } from "../tenant.js";

const url = process.env.TEST_DATABASE_URL;
if (url && !new URL(url).pathname.startsWith("/req24_test_")) throw new Error("Only isolated req24_test_ databases are permitted.");
const secret = "req24-database-test-only-signing-secret-32-characters";
const prisma = new PrismaClient(url ? { datasourceUrl: url } : undefined);
const repository = new PrismaAuthRepository(prisma);
const app = createApp({ jwtSecret: secret, authRepository: repository, userRepository: repository });
const password = "req24-local-test-only-password";
afterAll(async () => prisma.$disconnect());

async function company(target = app) {
  const email = `${randomUUID()}@example.invalid`;
  const result = await request(target).post("/api/auth/register").send({ email, password, companyName: `REQ24 Test ${email}`, role: "Viewer", companyId: "ignored" });
  expect(result.status).toBe(201);
  return { token: result.body.token as string, user: result.body.user as { id: string; role: Role; companyId: string; email: string } };
}
async function addUser(token: string, role: Role, target = app) {
  const result = await request(target).post("/api/users").set("Authorization", `Bearer ${token}`).send({ email: `${randomUUID()}@example.invalid`, password, role, companyId: "ignored" });
  expect(result.status).toBe(201);
  const login = await request(target).post("/api/auth/login").send({ email: result.body.email, password });
  expect(login.status).toBe(200);
  return { token: login.body.token as string, user: result.body as { id: string; companyId: string; role: Role } };
}

describe.skipIf(!url)("real PostgreSQL migration, RBAC and seed", () => {
  it("registers the first Admin, preserves bcrypt cost 12 and normal login", async () => {
    const account = await company();
    expect(account.user.role).toBe("Admin");
    const stored = await prisma.user.findUniqueOrThrow({ where: { id: account.user.id } });
    expect(bcrypt.getRounds(stored.passwordHash)).toBe(12);
    expect(await bcrypt.compare(password, stored.passwordHash)).toBe(true);
    expect(account.user).not.toHaveProperty("passwordHash");
    expect((await request(app).post("/api/auth/login").send({ email: account.user.email, password: "incorrect" })).status).toBe(401);
  });

  it("enforces the role matrix on real company-isolated architecture/metamodel writes", async () => {
    const admin = await company();
    const architect = await addUser(admin.token, "Architect");
    const viewer = await addUser(admin.token, "Viewer");
    const state = await request(app).get("/api/sidebar/").set("Authorization", `Bearer ${viewer.token}`);
    expect(state.status).toBe(200);
    const componentTypeId = state.body.componentTypes[0].id;
    for (const [role, account] of [["Admin", admin], ["Architect", architect], ["Viewer", viewer]] as const) {
      const header = `Bearer ${account.token}`;
      expect((await request(app).get("/api/sidebar/components").set("Authorization", header)).status).toBe(200);
      const write = await request(app).post("/api/sidebar/components").set("Authorization", header).send({ name: `Example ${role}`, componentTypeId, description: "", properties: {} });
      expect(write.status).toBe(role === "Viewer" ? 403 : 201);
      const metamodel = await request(app).post("/api/sidebar/component-types").set("Authorization", header).send({ name: `Type ${role}`, color: "#fff", icon: "app", customPropertyKeys: [] });
      expect(metamodel.status).toBe(role === "Admin" ? 201 : 403);
      expect((await request(app).get("/api/users").set("Authorization", header)).status).toBe(role === "Admin" ? 200 : 403);
    }
  });

  it("changes roles immediately for an issued token and prevents non-admin escalation", async () => {
    const admin = await company(); const architect = await addUser(admin.token, "Architect");
    const changed = await request(app).patch(`/api/users/${architect.user.id}/role`).set("Authorization", `Bearer ${admin.token}`).send({ role: "Viewer" });
    expect(changed.status).toBe(200);
    expect((await request(app).get("/api/auth/me").set("Authorization", `Bearer ${architect.token}`)).body.role).toBe("Viewer");
    expect((await request(app).post("/api/model/elements").set("Authorization", `Bearer ${architect.token}`).send({})).status).toBe(403);
    expect((await request(app).patch(`/api/users/${architect.user.id}/role`).set("Authorization", `Bearer ${architect.token}`).send({ role: "Admin" })).status).toBe(403);
    for (const role of ["member", "root", null]) {
      expect((await request(app).patch(`/api/users/${architect.user.id}/role`).set("Authorization", `Bearer ${admin.token}`).send({ role })).status).toBe(400);
    }
  });

  it("prevents cross-company access and does not disclose another company's user via target lookup", async () => {
    const first = await company(); const second = await company();
    const list = await request(app).get("/api/users").set("Authorization", `Bearer ${first.token}`);
    expect(list.body.map((user: { id: string }) => user.id)).toEqual([first.user.id]);
    for (const id of [second.user.id, randomUUID()]) {
      const response = await request(app).patch(`/api/users/${id}/role`).set("Authorization", `Bearer ${first.token}`).send({ role: "Viewer", companyId: second.user.companyId });
      expect(response.status).toBe(404); expect(response.body).toEqual({ error: "User not found." });
    }
    const created = await addUser(first.token, "Viewer");
    expect(created.user.companyId).toBe(first.user.companyId);
    const duplicateOutside = await request(app).post("/api/users").set("Authorization", `Bearer ${first.token}`).send({ email: second.user.email, password, role: "Viewer" });
    const duplicateInside = await request(app).post("/api/users").set("Authorization", `Bearer ${first.token}`).send({ email: first.user.email, password, role: "Viewer" });
    expect(duplicateOutside.status).toBe(409); expect(duplicateInside.body).toEqual(duplicateOutside.body);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: second.user.id } })).role).toBe("Admin");
  });

  it("serializes concurrent self-demotions so one administrator always remains", async () => {
    const first = await company(); const second = await addUser(first.token, "Admin");
    const responses = await Promise.all([first, second].map((account) => request(app).patch(`/api/users/${account.user.id}/role`).set("Authorization", `Bearer ${account.token}`).send({ role: "Viewer" })));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(await prisma.user.count({ where: { companyId: first.user.companyId, role: "Admin" } })).toBe(1);
    const admin = await prisma.user.findFirstOrThrow({ where: { companyId: first.user.companyId, role: "Admin" } });
    await expect(repository.changeRole(admin.id, admin.companyId, admin.id, "Architect")).rejects.toThrow(/last administrator/);
    const demoted = await prisma.user.findFirstOrThrow({ where: { companyId: first.user.companyId, role: "Viewer" } });
    await expect(repository.createLocalUser(demoted.id, demoted.companyId, { email: `${randomUUID()}@example.invalid`, passwordHash: "not-used", name: null, role: "Admin" })).rejects.toThrow(/Administrator permission/);
  });

  it("executes the real seed twice with exactly three demo roles and no production opt-in", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "req24-seed-db-"));
    if (!directory.startsWith(path.join(os.tmpdir(), "req24-seed-db-"))) throw new Error("Unsafe temporary path");
    try {
      const credentials = Object.fromEntries(DEMO_ROLES.map((role) => [role, `req24-test-only-${role}-password-123`]));
      const file = path.join(directory, "passwords.json"); await writeFile(file, JSON.stringify(credentials));
      const env = { ...process.env, DATABASE_URL: url!, NODE_ENV: "test", SEED_DEMO_USERS: "true", SEED_DEMO_PASSWORDS_FILE: file };
      const tsx = path.resolve("../node_modules/tsx/dist/cli.mjs");
      for (let iteration = 0; iteration < 2; iteration++) execFileSync(process.execPath, [tsx, "prisma/seed.ts"], { env, stdio: "pipe", windowsHide: true });
      const users = await prisma.user.findMany({ where: { companyId: DEFAULT_COMPANY_ID } });
      expect(users.map((user) => user.role).sort()).toEqual([...DEMO_ROLES].sort());
      for (const user of users) {
        expect(user.email).toBe(DEMO_EMAILS[user.role as typeof DEMO_ROLES[number]]);
        expect(bcrypt.getRounds(user.passwordHash)).toBe(12);
        expect(await bcrypt.compare(credentials[user.role as typeof DEMO_ROLES[number]], user.passwordHash)).toBe(true);
        expect((await request(app).post("/api/auth/login").send({ email: user.email, password: credentials[user.role as typeof DEMO_ROLES[number]] })).body.user.role).toBe(user.role);
      }
      await expect(demoCredentials({ ...env, NODE_ENV: "production" })).rejects.toThrow(/NODE_ENV/);
      expect(() => execFileSync(process.execPath, [tsx, "prisma/seed.ts"], { env: { ...env, NODE_ENV: "production" }, stdio: "pipe", windowsHide: true })).toThrow();
      expect(await prisma.user.count({ where: { companyId: DEFAULT_COMPANY_ID } })).toBe(3);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("migrates real member rows deterministically, preserving hashes and existing Admins", async () => {
    const migrations = path.resolve("prisma/migrations");
    const folders = (await readdir(migrations)).filter((name) => /^\d/.test(name)).sort();
    // Later migrations (e.g. REQ-31) are independent of this scenario: only what precedes the roles migration is the legacy schema.
    const rolesFolder = folders.find((name) => name.endsWith("_req24_roles"))!;
    const legacy = (await Promise.all(folders.slice(0, folders.indexOf(rolesFolder)).map((name) => readFile(path.join(migrations, name, "migration.sql"), "utf8")))).join("\n");
    const migration = await readFile(path.join(migrations, rolesFolder, "migration.sql"), "utf8");
    const sql = `CREATE SCHEMA legacy_req24; SET search_path TO legacy_req24; ${legacy}
INSERT INTO "Company" ("id", "name", "updatedAt") VALUES ('legacy-a', 'A', NOW()), ('legacy-b', 'B', NOW());
INSERT INTO "User" ("id", "email", "passwordHash", "companyId", "role", "createdAt", "updatedAt") VALUES
('a-first', 'first@legacy.invalid', 'preserved-hash', 'legacy-a', 'member', '2026-01-01', NOW()),
('a-tie', 'tie@legacy.invalid', 'preserved-hash', 'legacy-a', 'member', '2026-01-01', NOW()),
('a-later', 'later@legacy.invalid', 'preserved-hash', 'legacy-a', 'member', '2026-02-01', NOW()),
('b-admin', 'admin@legacy.invalid', 'preserved-hash', 'legacy-b', 'Admin', '2026-02-01', NOW()),
('b-member', 'member@legacy.invalid', 'preserved-hash', 'legacy-b', 'member', '2026-01-01', NOW());
${migration}`;
    // PostgreSQL's Windows getopt does not process options after a positional database URL.
    const psqlArgs = ["-X", "-w", "-v", "ON_ERROR_STOP=1", "-d", url!, "-f", "-"];
    execFileSync(process.env.PG_TEST_PSQL!, psqlArgs, { input: sql, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const migrated = await prisma.$queryRawUnsafe<{ id: string; role: string; passwordHash: string }[]>('SELECT "id", "role"::text, "passwordHash" FROM legacy_req24."User" ORDER BY "id"');
    expect(migrated.map((row) => [row.id, row.role])).toEqual([["a-first", "Admin"], ["a-later", "Architect"], ["a-tie", "Architect"], ["b-admin", "Admin"], ["b-member", "Architect"]]);
    expect(migrated.every((row) => row.passwordHash === "preserved-hash")).toBe(true);
    await expect(prisma.$executeRawUnsafe(`UPDATE legacy_req24."User" SET "role" = 'member' WHERE "id" = 'a-first'`)).rejects.toThrow();
    const bad = `CREATE SCHEMA unknown_req24; SET search_path TO unknown_req24; ${legacy}
INSERT INTO "User" ("id", "email", "passwordHash", "companyId", "role", "updatedAt") VALUES ('bad', 'bad@legacy.invalid', 'hash', 'company-default-demo', 'superuser', NOW()); ${migration}`;
    const rejected = spawnSync(process.env.PG_TEST_PSQL!, psqlArgs, { input: bad, encoding: "utf8", windowsHide: true });
    expect(rejected.status, rejected.stderr + rejected.stdout).not.toBe(0);
    expect(rejected.stderr).toContain("REQ-24: unknown legacy role");
    const old = await prisma.$queryRawUnsafe<{ role: string }[]>('SELECT "role" FROM unknown_req24."User"');
    expect(old[0].role).toBe("superuser");
  });
}, 30000);

const companyIn = company;
const addUserIn = addUser;

describe.skipIf(!url)("#152 eigene Rollen mit Rechten je Typ (echtes PostgreSQL)", () => {
  // Eigene App-Instanz: eigener Zähler für das Registrierungs-Limit (10 je 15 Minuten).
  const app = createApp({ jwtSecret: secret, authRepository: repository, userRepository: repository });
  const company = () => companyIn(app);
  const addUser = (token: string, role: Role) => addUserIn(token, role, app);
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  async function model(token: string) {
    const state = (await request(app).get("/api/sidebar").set(auth(token))).body as {
      componentTypes: Array<{ id: string; name: string }>;
      components: Array<{ id: string; componentTypeId: string; version: number; name: string }>;
    };
    const [typeA, typeB] = state.componentTypes;
    return { state, typeA, typeB };
  }
  async function customUser(adminToken: string, grants: string[], name = `Rolle ${randomUUID().slice(0, 8)}`) {
    const role = await request(app).post("/api/roles").set(auth(adminToken)).send({ name, description: "Test", grants });
    expect(role.status, JSON.stringify(role.body)).toBe(201);
    const member = await addUser(adminToken, "Viewer");
    const assigned = await request(app).patch(`/api/users/${member.user.id}/role`).set(auth(adminToken)).send({ role: role.body.id });
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(200);
    return { role: role.body as { id: string; version: number; name: string }, member };
  }

  it("lets a custom role create, edit and delete only the granted component type", async () => {
    const admin = await company();
    const { typeA, typeB } = await model(admin.token);
    const { role, member } = await customUser(admin.token, [`component:create:${typeA.id}`, `component:update:${typeA.id}`, `component:delete:${typeA.id}`], "Applikationsarchitekt");

    const me = (await request(app).get("/api/auth/me").set(auth(member.token))).body;
    expect(me).toMatchObject({ role: role.id, roleName: "Applikationsarchitekt", systemRole: false });
    expect(me.permissions).toEqual([`component:create:${typeA.id}`, `component:delete:${typeA.id}`, `component:update:${typeA.id}`].sort());

    const allowed = await request(app).post("/api/sidebar/components").set(auth(member.token)).send({ name: "Erlaubt", componentTypeId: typeA.id });
    expect(allowed.status).toBe(201);
    const denied = await request(app).post("/api/sidebar/components").set(auth(member.token)).send({ name: "Verboten", componentTypeId: typeB.id });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe(`Keine Berechtigung: Deine Rolle „Applikationsarchitekt“ darf Komponenten vom Typ „${typeB.name}“ nicht anlegen.`);

    // Typwechsel braucht das Recht am neuen Typ.
    const switched = await request(app).patch(`/api/sidebar/components/${allowed.body.id}`).set(auth(member.token)).set("If-Match", "1").send({ componentTypeId: typeB.id });
    expect(switched.status).toBe(403);
    const renamed = await request(app).patch(`/api/sidebar/components/${allowed.body.id}`).set(auth(member.token)).set("If-Match", "1").send({ name: "Umbenannt" });
    expect(renamed.status).toBe(200);

    // Fremder Typ: weder bearbeiten noch löschen.
    const foreign = await request(app).post("/api/sidebar/components").set(auth(admin.token)).send({ name: "Fremd", componentTypeId: typeB.id });
    expect((await request(app).patch(`/api/sidebar/components/${foreign.body.id}`).set(auth(member.token)).set("If-Match", "1").send({ name: "x" })).status).toBe(403);
    expect((await request(app).delete(`/api/sidebar/components/${foreign.body.id}`).set(auth(member.token)).set("If-Match", "1")).status).toBe(403);
    expect((await request(app).delete(`/api/sidebar/components/${allowed.body.id}`).set(auth(member.token)).set("If-Match", "2")).status).toBe(204);

    // Ohne diagram:update kein Diagramm ändern, ohne Metamodell-Recht keine Typen.
    expect((await request(app).post("/api/sidebar/diagrams").set(auth(member.token)).send({ name: "Neu" })).status).toBe(403);
    expect((await request(app).post("/api/sidebar/component-types").set(auth(member.token)).send({ name: "T", color: "#fff", icon: "app" })).status).toBe(403);
  });

  it("applies role changes to issued tokens immediately", async () => {
    const admin = await company();
    const { typeA } = await model(admin.token);
    const { role, member } = await customUser(admin.token, [`component:create:${typeA.id}`]);
    expect((await request(app).post("/api/sidebar/components").set(auth(member.token)).send({ name: "Vorher", componentTypeId: typeA.id })).status).toBe(201);
    const updated = await request(app).patch(`/api/roles/${role.id}`).set(auth(admin.token)).set("If-Match", String(role.version)).send({ name: role.name, description: "", grants: [] });
    expect(updated.status).toBe(200);
    expect((await request(app).post("/api/sidebar/components").set(auth(member.token)).send({ name: "Nachher", componentTypeId: typeA.id })).status).toBe(403);
    // Veraltete Version wird abgewiesen.
    expect((await request(app).patch(`/api/roles/${role.id}`).set(auth(admin.token)).set("If-Match", String(role.version)).send({ name: role.name, grants: [] })).status).toBe(409);
  });

  it("lets the Modellierer delete only what he created himself", async () => {
    const admin = await company();
    const { typeA } = await model(admin.token);
    const modeler = await addUser(admin.token, "Modeler");
    const own = await request(app).post("/api/sidebar/components").set(auth(modeler.token)).send({ name: "Eigene", componentTypeId: typeA.id });
    const foreign = await request(app).post("/api/sidebar/components").set(auth(admin.token)).send({ name: "Fremde", componentTypeId: typeA.id });
    expect([own.status, foreign.status]).toEqual([201, 201]);
    // Die Oberfläche erfährt, was der Person gehört.
    const mine = (await request(app).get("/api/sidebar/mine").set(auth(modeler.token))).body.ids as string[];
    expect(mine).toContain(own.body.id);
    expect(mine).not.toContain(foreign.body.id);
    const foreignRemoval = await request(app).delete(`/api/sidebar/components/${foreign.body.id}`).set(auth(modeler.token)).set("If-Match", "1");
    expect(foreignRemoval.status).toBe(403);
    expect(foreignRemoval.body.error).toBe(`Keine Berechtigung: Deine Rolle „Modellierer“ darf nur selbst angelegte Komponenten vom Typ „${typeA.name}“ löschen.`);
    expect((await request(app).delete(`/api/sidebar/components/${own.body.id}`).set(auth(modeler.token)).set("If-Match", "1")).status).toBe(204);
    // Diagramme ebenso; Protokoll bleibt gesperrt.
    const diagram = await request(app).post("/api/sidebar/diagrams").set(auth(modeler.token)).send({ name: "Mein Diagramm" });
    expect(diagram.status).toBe(201);
    expect((await request(app).delete(`/api/sidebar/diagrams/${diagram.body.id}`).set(auth(modeler.token)).set("If-Match", "1")).status).toBe(204);
    expect((await request(app).get("/api/sidebar/audit-log").set(auth(modeler.token))).status).toBe(403);
  });

  it("offers „Eigene löschen“ per type in custom roles", async () => {
    const admin = await company();
    const { typeA, typeB } = await model(admin.token);
    const { member } = await customUser(admin.token, [`component:create:*`, `component:deleteOwn:${typeA.id}`], "Eigene A");
    const ownA = await request(app).post("/api/sidebar/components").set(auth(member.token)).send({ name: "A", componentTypeId: typeA.id });
    const ownB = await request(app).post("/api/sidebar/components").set(auth(member.token)).send({ name: "B", componentTypeId: typeB.id });
    expect((await request(app).delete(`/api/sidebar/components/${ownB.body.id}`).set(auth(member.token)).set("If-Match", "1")).status).toBe(403);
    expect((await request(app).delete(`/api/sidebar/components/${ownA.body.id}`).set(auth(member.token)).set("If-Match", "1")).status).toBe(204);
  });

  it("prevents privilege escalation and protects the last administrator", async () => {
    const admin = await company();
    // Eine Teilverwalterin darf Nutzer verwalten, hat aber kein Metamodell-Recht …
    const { role: managerRole, member: manager } = await customUser(admin.token, ["users:manage", "diagram:update"], "Teilverwaltung");
    // … und kann deshalb keine Rolle mit Metamodell-Recht anlegen oder vergeben.
    expect((await request(app).post("/api/roles").set(auth(manager.token)).send({ name: "Mehr", grants: ["componentType:create"] })).status).toBe(403);
    expect((await request(app).patch(`/api/users/${manager.user.id}/role`).set(auth(manager.token)).send({ role: "Admin" })).status).toBe(403);
    // Admin stuft sich herunter – erlaubt, weil die Teilverwaltung Nutzer verwalten kann.
    expect((await request(app).patch(`/api/users/${admin.user.id}/role`).set(auth(admin.token)).send({ role: "Viewer" })).status).toBe(200);
    // Der letzten verwaltenden Rolle das Recht zu nehmen, scheitert.
    const lastManager = await request(app).patch(`/api/roles/${managerRole.id}`).set(auth(manager.token)).set("If-Match", String(managerRole.version)).send({ name: managerRole.name, grants: ["diagram:update"] });
    expect(lastManager.status).toBe(409);
  });

  it("refuses to delete a role that is still assigned and audits every change", async () => {
    const admin = await company();
    const { role, member } = await customUser(admin.token, ["diagram:update"], "Diagrammpflege");
    const blocked = await request(app).delete(`/api/roles/${role.id}`).set(auth(admin.token)).set("If-Match", String(role.version));
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toContain("noch 1 Nutzer zugewiesen");
    expect((await request(app).patch(`/api/users/${member.user.id}/role`).set(auth(admin.token)).send({ role: "Viewer" })).status).toBe(200);
    expect((await request(app).delete(`/api/roles/${role.id}`).set(auth(admin.token)).set("If-Match", String(role.version))).status).toBe(204);
    const entries = ((await request(app).get("/api/sidebar/audit-log").set(auth(admin.token))).body as { items: Array<{ entityType: string; summary: string }> }).items;
    expect(entries.filter((entry) => entry.entityType === "role").map((entry) => entry.summary)).toEqual(expect.arrayContaining([
      "Rolle „Diagrammpflege“ erstellt.", "Rolle „Diagrammpflege“ gelöscht."
    ]));
    expect(entries.some((entry) => entry.entityType === "user" && entry.summary.includes("„Diagrammpflege“"))).toBe(true);
  });

  it("#155 deactivates accounts immediately, but never oneself", async () => {
    const admin = await company();
    const member = await addUser(admin.token, "Architect");
    const status = (userId: string, active: boolean, token = admin.token) =>
      request(app).patch(`/api/users/${userId}/status`).set(auth(token)).send({ active });
    expect((await status(member.user.id, false)).body).toMatchObject({ active: false });
    // Laufende Sitzung endet, neue Anmeldung wird abgelehnt.
    expect((await request(app).get("/api/auth/me").set(auth(member.token))).status).toBe(401);
    const login = await request(app).post("/api/auth/login").send({ email: (await request(app).get("/api/users").set(auth(admin.token))).body.find((u: { id: string }) => u.id === member.user.id).email, password });
    expect(login.status).toBe(403);
    expect(login.body.error).toContain("deaktiviert");
    expect((await status(member.user.id, true)).body).toMatchObject({ active: true });
    expect((await request(app).get("/api/auth/me").set(auth(member.token))).status).toBe(200);
    // Nicht sich selbst; ein weiterer Admin darf den ersten deaktivieren, solange ein Admin bleibt.
    expect((await status(admin.user.id, false)).status).toBe(409);
    const second = await addUser(admin.token, "Admin");
    expect((await status(admin.user.id, false, second.token)).status).toBe(200);
    expect((await status(second.user.id, false, second.token)).status).toBe(409);
    // Ohne Verwaltungsrecht: kein Zugriff.
    const other = await addUser(second.token, "Modeler");
    expect((await status(second.user.id, false, other.token)).status).toBe(403);
  });

  it("#155 opens „Ansicht als …“ with the person's rights and own elements and audits it", async () => {
    const admin = await company();
    const { typeA } = await model(admin.token);
    const modeler = await addUser(admin.token, "Modeler");
    const created = await request(app).post("/api/sidebar/components").set(auth(modeler.token)).send({ name: "Vom Modellierer", componentTypeId: typeA.id });
    const preview = await request(app).post(`/api/users/${modeler.user.id}/preview`).set(auth(admin.token));
    expect(preview.status).toBe(200);
    expect(preview.body.user).toMatchObject({ role: "Modeler", active: true });
    expect(preview.body.user.permissions).toContain("component:deleteOwn:*");
    expect(preview.body.ownedIds).toEqual([created.body.id]);
    const entries = ((await request(app).get("/api/sidebar/audit-log").set(auth(admin.token))).body as { items: Array<{ action: string; summary: string }> }).items;
    expect(entries.some((entry) => entry.action === "view" && entry.summary.includes("Ansicht als"))).toBe(true);
    expect((await request(app).post(`/api/users/${admin.user.id}/preview`).set(auth(modeler.token))).status).toBe(403);
  });

  it("rejects unknown rights, foreign type ids and system role names", async () => {
    const admin = await company();
    expect((await request(app).post("/api/roles").set(auth(admin.token)).send({ name: "X", grants: ["root:everything"] })).status).toBe(400);
    expect((await request(app).post("/api/roles").set(auth(admin.token)).send({ name: "Y", grants: ["component:create:fremde-firma:ct"] })).status).toBe(400);
    expect((await request(app).post("/api/roles").set(auth(admin.token)).send({ name: "Modellierer", grants: [] })).status).toBe(409);
    const other = await company();
    const { role } = await customUser(other.token, []);
    // Rollen einer anderen Firma lassen sich weder zuweisen noch ändern.
    const member = await addUser(admin.token, "Viewer");
    expect((await request(app).patch(`/api/users/${member.user.id}/role`).set(auth(admin.token)).send({ role: role.id })).status).toBe(400);
    expect((await request(app).patch(`/api/roles/${role.id}`).set(auth(admin.token)).set("If-Match", "1").send({ name: "Z", grants: [] })).status).toBe(404);
  });
}, 60000);
