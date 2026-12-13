import { Router } from "express";
import { AuthHttpError, hashLocalPassword, validateLocalUser } from "./authService.js";
import type { RoleInput, UserRepository } from "./authTypes.js";
import { parseGrants } from "./policy.js";
import { readSidebarState } from "../Sidebar/sidebarStore.js";

/** Rolle aus einer Anfrage: Systemrolle oder ID einer eigenen Rolle (geprüft im Repository). */
function roleRef(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200) throw new AuthHttpError(400, "A valid role is required.");
  return value;
}

export function createUserRouter(repository: UserRepository): Router {
  const router = Router();
  router.get("/", async (req, res, next) => {
    try { res.json(await repository.listCompanyUsers(req.user!.companyId)); } catch (error) { next(error); }
  });
  router.post("/", async (req, res, next) => {
    try {
      const { email, password, name } = validateLocalUser(req.body ?? {});
      const role = roleRef(req.body?.role);
      const passwordHash = await hashLocalPassword(password);
      res.status(201).json(await repository.createLocalUser(req.user!.userId, req.user!.companyId, { email, passwordHash, name, role }));
    } catch (error) { next(error); }
  });
  router.patch("/:id/role", async (req, res, next) => {
    try {
      res.json(await repository.changeRole(req.user!.userId, req.user!.companyId, req.params.id, roleRef(req.body?.role)));
    } catch (error) { next(error); }
  });
  // #155: aktivieren/deaktivieren
  router.patch("/:id/status", async (req, res, next) => {
    try {
      if (typeof req.body?.active !== "boolean") throw new AuthHttpError(400, "„active“ muss true oder false sein.");
      res.json(await repository.setActive(req.user!.userId, req.user!.companyId, req.params.id, req.body.active));
    } catch (error) { next(error); }
  });
  // #155: „Ansicht als …“ (nur lesend; der Start wird protokolliert)
  router.post("/:id/preview", async (req, res, next) => {
    try { res.json(await repository.startPreview(req.user!.userId, req.user!.companyId, req.params.id)); } catch (error) { next(error); }
  });
  return router;
}

function expectedRoleVersion(header: string | undefined): number {
  const value = Number(header?.trim().replace(/^W\//, "").replace(/^"|"$/g, ""));
  if (!Number.isSafeInteger(value) || value < 1) throw new AuthHttpError(428, "If-Match mit der aktuellen Version der Rolle ist erforderlich.");
  return value;
}

/** #152: Rolle prüfen – Name, Beschreibung und Rechte gegen die Typen der eigenen Firma. */
async function parseRole(body: unknown): Promise<RoleInput> {
  const input = (body ?? {}) as Record<string, unknown>;
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) throw new AuthHttpError(400, "Bitte einen Namen für die Rolle eingeben.");
  if (name.length > 60) throw new AuthHttpError(400, "Rollennamen dürfen höchstens 60 Zeichen lang sein.");
  const description = typeof input.description === "string" ? input.description.trim() : "";
  if (description.length > 300) throw new AuthHttpError(400, "Die Beschreibung darf höchstens 300 Zeichen lang sein.");
  const state = await readSidebarState();
  const parsed = parseGrants(input.grants, {
    componentTypeIds: new Set(state.componentTypes.map((type) => type.id)),
    connectionTypeIds: new Set(state.connectionTypes.map((type) => type.id))
  });
  if ("error" in parsed) throw new AuthHttpError(400, parsed.error);
  return { name, description, grants: parsed.grants };
}

export function createRoleRouter(repository: UserRepository): Router {
  const router = Router();
  router.get("/", async (req, res, next) => {
    try { res.json(await repository.listRoles(req.user!.companyId)); } catch (error) { next(error); }
  });
  router.post("/", async (req, res, next) => {
    try { res.status(201).json(await repository.createRole(req.user!.userId, req.user!.companyId, await parseRole(req.body))); } catch (error) { next(error); }
  });
  router.patch("/:id", async (req, res, next) => {
    try {
      const version = expectedRoleVersion(req.header("if-match"));
      res.json(await repository.updateRole(req.user!.userId, req.user!.companyId, req.params.id, await parseRole(req.body), version));
    } catch (error) { next(error); }
  });
  router.delete("/:id", async (req, res, next) => {
    try {
      await repository.deleteRole(req.user!.userId, req.user!.companyId, req.params.id, expectedRoleVersion(req.header("if-match")));
      res.status(204).send();
    } catch (error) { next(error); }
  });
  return router;
}
