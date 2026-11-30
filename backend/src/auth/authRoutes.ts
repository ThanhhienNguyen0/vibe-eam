import { Router, type NextFunction, type Request, type Response } from "express";
import { AuthHttpError, AuthService } from "./authService.js";
import { clearedSessionCookie, cookieSecure, sessionCookie } from "./authCookie.js";

function sendAuthError(error: unknown, res: Response, next: NextFunction): void {
  if (error instanceof AuthHttpError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  next(error);
}

export function createAuthRouter(service: AuthService): Router {
  const router = Router();

  router.post("/register", async (req, res, next) => {
    try {
      const result = await service.register(req.body ?? {});
      // #131: Browser-Sitzung als httpOnly-Cookie; das Token im Body bleibt für Skripte/Tools.
      res.setHeader("Set-Cookie", sessionCookie(result.token, cookieSecure(req)));
      res.status(201).json(result);
    } catch (error) {
      sendAuthError(error, res, next);
    }
  });

  router.post("/login", async (req, res, next) => {
    try {
      const result = await service.login(req.body ?? {});
      res.setHeader("Set-Cookie", sessionCookie(result.token, cookieSecure(req)));
      res.json(result);
    } catch (error) {
      sendAuthError(error, res, next);
    }
  });

  router.get("/me", async (req: Request, res, next) => {
    try {
      res.json(await service.me(req.user!));
    } catch (error) {
      sendAuthError(error, res, next);
    }
  });

  // Öffentlich, damit auch eine abgelaufene Sitzung ihr Cookie sicher los wird.
  router.post("/logout", (req, res) => {
    res.setHeader("Set-Cookie", clearedSessionCookie(cookieSecure(req)));
    res.status(204).send();
  });

  return router;
}
