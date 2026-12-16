import type { RequestHandler } from "express";
import { meets, type Requirement, type Resource } from "./policy.js";

export interface RoutePolicy { method: string; path: string; permission: Requirement }
const route = (method: string, path: string, permission: Requirement): RoutePolicy => ({ method, path, permission });
/** Lesen für alle Angemeldeten; Anlegen/Bearbeiten/Löschen je Ressource (#152). */
const crud = (path: string, resource: Resource, removal: "delete" | "remove" = "delete"): RoutePolicy[] => [
  route("GET", path, "read"), route("POST", path, `${resource}:create`),
  route("PATCH", `${path}/:id`, `${resource}:update`), route("DELETE", `${path}/:id`, `${resource}:${removal}`)
];

/**
 * Exact inventory, deliberately no prefix/method fallback grants. New routes fail closed.
 * Die Route prüft grob („darf überhaupt Komponenten anlegen“); der Handler prüft fein je Typ.
 */
export const ROUTE_POLICIES: readonly RoutePolicy[] = [
  route("GET", "/api/health", "public"),
  route("POST", "/api/auth/register", "public"), route("POST", "/api/auth/login", "public"),
  route("GET", "/api/auth/me", "read"), route("POST", "/api/auth/logout", "public"),
  route("GET", "/api/users", "users:manage"), route("POST", "/api/users", "users:manage"),
  route("PATCH", "/api/users/:id/role", "users:manage"), route("PATCH", "/api/users/:id/status", "users:manage"),
  route("POST", "/api/users/:id/preview", "users:manage"),
  route("GET", "/api/roles", "users:manage"), route("POST", "/api/roles", "users:manage"),
  route("PATCH", "/api/roles/:id", "users:manage"), route("DELETE", "/api/roles/:id", "users:manage"),
  route("GET", "/api/sidebar", "read"),
  route("GET", "/api/sidebar/model/export", "read"),
  route("POST", "/api/sidebar/model/import", "model:import"),
  route("GET", "/api/sidebar/metamodel/export", "read"), route("GET", "/api/sidebar/metamodel/default", "read"),
  route("POST", "/api/sidebar/metamodel/import", "model:import"),
  ...crud("/api/sidebar/component-types", "componentType"),
  ...crud("/api/sidebar/connection-types", "connectionType"),
  ...crud("/api/sidebar/connection-rules", "connectionRule"),
  ...crud("/api/sidebar/viewpoints", "viewpoint"),
  ...crud("/api/sidebar/components", "component", "remove"),
  ...crud("/api/sidebar/connections", "connection", "remove"),
  ...crud("/api/sidebar/diagrams", "diagram", "remove"),
  ...crud("/api/sidebar/catalogs", "catalog", "remove"),
  route("POST", "/api/sidebar/diagrams/:id/components", "component:create"),
  route("POST", "/api/sidebar/diagrams/:id/connections", "diagram:update"),
  route("GET", "/api/sidebar/diagrams/:id", "read"), route("GET", "/api/sidebar/diagrams/:id/validate", "read"),
  route("GET", "/api/sidebar/mine", "read"), route("GET", "/api/sidebar/folders", "read"), route("PUT", "/api/sidebar/folders", "folder:update"),
  route("GET", "/api/sidebar/export", "read"), route("GET", "/api/sidebar/import/template", "read"),
  route("POST", "/api/sidebar/import/preview", "import:run"), route("POST", "/api/sidebar/import/commit", "import:run"),
  route("GET", "/api/sidebar/audit-log", "audit:read"),
  // #157: ServiceNow-CMDB. Lesen der Einstellungen für alle (ohne Passwort), Zugang verwalten, Abgleich wie Import.
  route("GET", "/api/integrations/:provider", "read"), route("PUT", "/api/integrations/:provider", "integration:manage"),
  route("POST", "/api/integrations/:provider/test", "integration:manage"),
  route("POST", "/api/integrations/:provider/preview", "import:run"), route("POST", "/api/integrations/:provider/commit", "import:run"),
  route("GET", "/api/model", "read"), route("GET", "/api/model/export", "read"), route("GET", "/api/audit-log", "read"),
  route("POST", "/api/model/elements", "component:create"), route("PATCH", "/api/model/elements/:id", "component:update"),
  route("DELETE", "/api/model/elements/:id", "component:delete"), route("POST", "/api/model/relations", "connection:create"),
  route("DELETE", "/api/model/relations/:id", "connection:delete"), route("POST", "/api/model/import", "import:run")
];

export function resolvePolicy(method: string, path: string): RoutePolicy | undefined {
  const segments = path.replace(/\/$/, "").split("/");
  return ROUTE_POLICIES.find((policy) => {
    const expected = policy.path.split("/");
    return policy.method === (method === "HEAD" ? "GET" : method) && expected.length === segments.length &&
      expected.every((part, index) => part.startsWith(":") ? segments[index].length > 0 : part === segments[index]);
  });
}

export function apiSecurity(authenticate: RequestHandler): RequestHandler {
  return (req, res, next) => {
    const policy = resolvePolicy(req.method, req.path);
    if (policy?.permission === "public") return next();
    void authenticate(req, res, (error?: unknown) => {
      if (error) return next(error);
      // SEC-04: Angemeldete erfahren, dass es eine Route nicht gibt (404) oder die Methode nicht passt (405) – statt eines irreführenden 403.
      if (req.user && !policy) {
        const otherMethod = ROUTE_POLICIES.some((item) => resolvePolicy(item.method, req.path) === item);
        res.status(otherMethod ? 405 : 404).json({ error: otherMethod ? "Diese Methode wird hier nicht unterstützt." : "Diese Schnittstelle gibt es nicht." });
        return;
      }
      if (!req.user || !policy || !meets(req.user.grants, policy.permission)) {
        res.status(403).json({ error: "You do not have permission for this action." });
        return;
      }
      next();
    });
  };
}
