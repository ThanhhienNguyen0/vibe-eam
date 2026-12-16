import { Router, type NextFunction, type Request, type Response } from "express";
import { can } from "../auth/policy.js";
import { OptimisticLockError } from "../persistence/databaseSidebarRepository.js";
import { readSidebarState } from "../Sidebar/sidebarStore.js";
import { currentPrincipal } from "../tenant.js";
import { IntegrationVersionConflict, readIntegration, saveIntegration } from "./integrationStore.js";
import { SecretUnreadableError, createSecretBox, type SecretBox } from "./secretBox.js";
import { ServiceNowClient, ServiceNowError, type FetchLike, type ServiceNowCredentials } from "./servicenow/servicenowClient.js";
import { IntegrationInputError, defaultSettings, normalizeInstanceUrl, parseSettings, readStoredSettings, type AuthMode } from "./servicenow/servicenowConfig.js";
import { applySync, planSync } from "./servicenow/servicenowSync.js";

/**
 * ServiceNow-CMDB-Schnittstelle (#157), eingehängt unter /api/integrations. Nur lesend:
 * ServiceNow → EAM. Jede Route steht zusätzlich in ROUTE_POLICIES.
 *   GET  /servicenow           Einstellungen (ohne Passwort; Benutzername nur für Verwaltende)
 *   PUT  /servicenow           Einstellungen speichern            (integration:manage)
 *   POST /servicenow/test      Verbindung prüfen                  (integration:manage)
 *   POST /servicenow/preview   Abgleich als Vorschau              (import:run)
 *   POST /servicenow/commit    Abgleich übernehmen                (import:run)
 */
export interface IntegrationRouterOptions {
  secret: string;
  fetchImpl?: FetchLike;
  environment?: NodeJS.ProcessEnv;
}

const KIND = "servicenow";
const MAX_USERNAME = 200;
const MAX_PASSWORD = 500;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function firstQuery(value: unknown): string | undefined {
  const item = Array.isArray(value) ? value[0] : value;
  return typeof item === "string" && item.trim() ? item.trim() : undefined;
}

export function createIntegrationRouter(options: IntegrationRouterOptions): Router {
  const router = Router();
  const box: SecretBox = createSecretBox(options.secret);
  const environment = options.environment ?? process.env;
  const clientFor = (credentials: ServiceNowCredentials) => new ServiceNowClient(credentials, options.fetchImpl);
  const deps = { box, fetchImpl: options.fetchImpl };

  /** Zugangsdaten aus Formular + Gespeichertem. Ein neues Ziel braucht immer ein neu eingegebenes Passwort/Secret. */
  async function credentialsFrom(body: Record<string, unknown>, authMode: AuthMode) {
    const instanceUrl = normalizeInstanceUrl(body.instanceUrl, environment);
    const username = text(body.username);
    const who = authMode === "oauth" ? "die Client-ID des OAuth-Clients" : "den Benutzernamen des ServiceNow-Integrationskontos";
    if (!username || username.length > MAX_USERNAME) throw new IntegrationInputError(`Bitte ${who} angeben.`);
    const password = typeof body.password === "string" ? body.password : "";
    if (password.length > MAX_PASSWORD) throw new IntegrationInputError("Das Passwort ist zu lang.");
    const stored = await readIntegration(KIND);
    if (password) return { instanceUrl, username, password, authMode, stored, passwordChanged: true };
    if (!stored?.secretCipher) throw new IntegrationInputError(authMode === "oauth" ? "Bitte das Client-Secret eingeben." : "Bitte das Passwort eingeben.");
    // Sonst ließe sich das gespeicherte Geheimnis an eine andere Instanz schicken.
    if (stored.instanceUrl !== instanceUrl || stored.username !== username || readStoredSettings(stored.settings).authMode !== authMode) {
      throw new IntegrationInputError("Adresse, Anmeldeart oder Benutzer wurden geändert – bitte das Passwort bzw. Secret neu eingeben.");
    }
    return { instanceUrl, username, password: box.open(stored.secretCipher), authMode, stored, passwordChanged: false };
  }

  const authModeOf = (value: unknown): AuthMode => {
    if (value === undefined || value === "basic") return "basic";
    if (value === "oauth") return "oauth";
    throw new IntegrationInputError("Unbekannte Anmeldeart.");
  };

  router.get("/servicenow", async (_req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const principal = currentPrincipal();
      const canManage = !!principal && can(principal.grants, "integration", "manage");
      const stored = await readIntegration(KIND);
      // Beim allerersten Laden einer neuen Firma legt ein paralleler Request evtl. gerade das Startmodell an.
      const state = await readSidebarState().catch(async (error: unknown) => {
        if (error instanceof OptimisticLockError) return readSidebarState();
        throw error;
      });
      res.json({
        configured: !!stored,
        version: stored?.version ?? 0,
        instanceUrl: stored?.instanceUrl ?? "",
        username: canManage ? stored?.username ?? "" : "",
        hasPassword: !!stored?.secretCipher,
        settings: stored ? readStoredSettings(stored.settings) : defaultSettings(state),
        lastSyncAt: stored?.lastSyncAt ?? null,
        lastSyncSummary: stored?.lastSyncSummary ?? null,
        canManage,
        canSync: !!principal && can(principal.grants, "import", "run")
      });
    } catch (error) {
      next(error);
    }
  });

  router.put("/servicenow", async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const version = Number(body.version);
      if (!Number.isSafeInteger(version) || version < 0) throw new IntegrationInputError("version fehlt oder ist ungültig.");
      const state = await readSidebarState();
      const settings = parseSettings(body.settings, state);
      const { instanceUrl, username, password, stored, passwordChanged } = await credentialsFrom(body, settings.authMode);
      const saved = await saveIntegration(KIND, version, {
        instanceUrl,
        username,
        secretCipher: passwordChanged ? box.seal(password) : stored!.secretCipher,
        settings
      }, {
        summary: `ServiceNow-Zugang ${stored ? "geändert" : "eingerichtet"}: ${instanceUrl}`,
        details: {
          instanceUrl,
          username,
          passwordChanged,
          authMode: settings.authMode,
          autoSync: settings.autoSync,
          classMappings: settings.classMappings.length,
          relationMappings: settings.relationMappings.length,
          filter: settings.filter,
          maxItems: settings.maxItems
        }
      });
      res.json({ version: saved.version, instanceUrl: saved.instanceUrl, username: saved.username, hasPassword: true, settings });
    } catch (error) {
      next(error);
    }
  });

  router.post("/servicenow/test", async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const { instanceUrl, username, password, authMode } = await credentialsFrom(body, authModeOf(body.authMode));
      await clientFor({ instanceUrl, username, password, authMode }).test();
      res.json({ ok: true, message: "Verbindung erfolgreich: Anmeldung und Lesezugriff auf die CMDB funktionieren." });
    } catch (error) {
      next(error);
    }
  });

  router.post("/servicenow/preview", async (_req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      res.json((await planSync(deps)).description);
    } catch (error) {
      next(error);
    }
  });

  router.post("/servicenow/commit", async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const expectedRaw = firstQuery(req.query.expectedRevision);
      const sourceHash = firstQuery(req.query.sourceHash);
      if (expectedRaw === undefined || !sourceHash) throw new IntegrationInputError("Die Übernahme braucht Revision und Fingerabdruck aus der Vorschau.", 428);
      if (!/^\d+$/.test(expectedRaw)) throw new IntegrationInputError("expectedRevision muss eine nichtnegative ganze Zahl sein.");
      const plan = await planSync(deps);
      const { description } = plan;
      if (Number(expectedRaw) !== description.dataRevision) {
        res.status(409).json({ error: "Das Modell wurde seit der Vorschau geändert. Bitte erneut prüfen.", code: "IMPORT_BASE_REVISION_CONFLICT", currentRevision: description.dataRevision });
        return;
      }
      if (sourceHash !== description.sourceHash) {
        res.status(409).json({ error: "Die Daten in ServiceNow haben sich seit der Vorschau geändert. Bitte erneut prüfen.", code: "SERVICENOW_SOURCE_CHANGED" });
        return;
      }
      const skipInvalid = firstQuery(req.query.skipInvalid) === "true";
      if (description.errorCount > 0 && !skipInvalid) {
        res.status(422).json({ error: "Einige Einträge sind fehlerhaft. Bitte korrigieren oder bewusst überspringen.", ...description });
        return;
      }
      const removeMissing = firstQuery(req.query.removeMissing) === "true";
      const outcome = await applySync(plan, { removeMissing, automatic: false });
      res.json({ ...description, applied: outcome.applied, removed: outcome.removed });
    } catch (error) {
      next(error);
    }
  });

  router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (error instanceof IntegrationInputError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    if (error instanceof ServiceNowError) {
      res.status(error.status).json({ error: error.message, code: "SERVICENOW_ERROR" });
      return;
    }
    if (error instanceof SecretUnreadableError) {
      res.status(409).json({ error: error.message, code: "INTEGRATION_SECRET_UNREADABLE" });
      return;
    }
    if (error instanceof IntegrationVersionConflict) {
      res.status(409).json({ error: error.message, code: "OPTIMISTIC_LOCK_CONFLICT", current: error.current });
      return;
    }
    if (error instanceof OptimisticLockError) {
      res.status(409).json({ error: "Das Modell wurde während der Übernahme geändert. Bitte erneut prüfen.", code: "IMPORT_BASE_REVISION_CONFLICT" });
      return;
    }
    next(error);
  });

  return router;
}
