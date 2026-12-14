import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { runWithPrincipal, type AuthPrincipal } from "../tenant.js";
import type { AuthRepository } from "./authTypes.js";
import { grantSet, isRole } from "./policy.js";
import { effectiveAccess } from "./access.js";
import { AUTH_COOKIE, CSRF_HEADER, readCookie, violatesCsrfProtection } from "./authCookie.js";

declare module "express-serve-static-core" {
  interface Request {
    user?: AuthPrincipal;
  }
}

/** Identity adapters resolve internal users; provider claims never grant permissions. */
export function requireAuth(jwtSecret: string, repository: Pick<AuthRepository, "findUserById">) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    // Skripte/Tools: Authorization-Header. Browser (#131): httpOnly-Cookie, dann mit CSRF-Schutz.
    const header = req.header("authorization");
    const bearer = header?.startsWith("Bearer ") ? header.slice(7) : null;
    const cookie = bearer ? null : readCookie(req.header("cookie"), AUTH_COOKIE);
    const token = bearer ?? cookie;
    if (!token) {
      res.status(401).json({ error: "Authentication required." });
      return;
    }
    if (cookie && violatesCsrfProtection(req.method, req.header(CSRF_HEADER))) {
      res.status(403).json({ error: "Anfrage abgelehnt: Schutz vor fremden Seiten (CSRF) fehlt." });
      return;
    }

    let userId: string;
    let legacyCompany: unknown;
    try {
      const payload = jwt.verify(token, jwtSecret, { issuer: "eam-tool", audience: "eam-tool", algorithms: ["HS256"] });
      if (typeof payload === "string" || typeof payload.sub !== "string" || !payload.sub || typeof payload.exp !== "number") {
        throw new Error("Invalid JWT payload.");
      }
      userId = payload.sub;
      legacyCompany = payload.companyId;
    } catch {
      res.status(401).json({ error: "Invalid or expired authentication token." });
      return;
    }
    try {
      const user = await repository.findUserById(userId);
      if (!user || (legacyCompany !== undefined && legacyCompany !== user.companyId)) {
        res.status(401).json({ error: "Authentication is no longer valid." });
        return;
      }
      // #155: Deaktivierte Konten verlieren den Zugang sofort, auch mit noch gültigem Token.
      if (user.active === false) {
        res.status(401).json({ error: "Dieses Konto ist deaktiviert." });
        return;
      }
      if (!isRole(user.role) || !user.companyId) {
        res.status(403).json({ error: "No valid authorization context." });
        return;
      }
      // #152: Rechte bei jedem Request frisch aus der aktuellen Rolle – Änderungen wirken sofort.
      const access = effectiveAccess(user);
      const principal: AuthPrincipal = { userId: user.id, companyId: user.companyId, role: access.role, roleName: access.roleName, grants: grantSet(access.grants) };
      req.user = principal;
      runWithPrincipal(principal, next);
    } catch (error) {
      next(error);
    }
  };
}
