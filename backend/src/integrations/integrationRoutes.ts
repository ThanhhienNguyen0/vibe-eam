import { Router, type NextFunction, type Request, type Response } from "express";
import { can } from "../auth/policy.js";
import { OptimisticLockError } from "../persistence/databaseSidebarRepository.js";
import { readSidebarState } from "../Sidebar/sidebarStore.js";
import { currentPrincipal } from "../tenant.js";
import { IntegrationVersionConflict, markIntegrationVerified, readIntegration, saveIntegration } from "./integrationStore.js";
import { SecretUnreadableError, createSecretBox, type SecretBox } from "./secretBox.js";
import { IntegrationInputError, SourceSystemError, compoundLabel, type AuthMode, type FetchLike, type IntegrationProvider, type IntegrationSettings } from "./provider.js";
import { providerFor } from "./providers.js";
import { mappingIssues, parseSettings, readStoredSettings } from "./settings.js";
import { applySync, planSync } from "./sync.js";

/**
 * Schnittstellen zu Quellsystemen (#157), eingehängt unter /api/integrations. Nur lesend:
 * Quellsystem → EAM. :provider ist „servicenow“, „jira-assets“ oder „rest“ (beliebige CMDB per REST/JSON). Jede Route steht zusätzlich in ROUTE_POLICIES.
 *   GET  /:provider           Einstellungen (ohne Passwort; Benutzername nur für Verwaltende)
 *   PUT  /:provider           Einstellungen speichern            (integration:manage)
 *   POST /:provider/test      Verbindung prüfen                  (integration:manage)
 *   POST /:provider/preview   Abgleich als Vorschau              (import:run)
 *   POST /:provider/commit    Abgleich übernehmen                (import:run)
 */
export interface IntegrationRouterOptions {
  secret: string;
  fetchImpl?: FetchLike;
  environment?: NodeJS.ProcessEnv;
}

const MAX_USERNAME = 200;

type TypeNames = { componentTypes: Array<{ id: string; name: string }>; connectionTypes: Array<{ id: string; name: string }> };

/** Einstellungen lesbar fürs Protokoll: Zuordnungen mit Typnamen statt IDs. */
function settingsView(settings: IntegrationSettings, names: TypeNames): Record<string, unknown> {
  const componentName = (id: string) => names.componentTypes.find((type) => type.id === id)?.name ?? id;
  const connectionName = (id: string) => names.connectionTypes.find((type) => type.id === id)?.name ?? id;
  return {
    Klassen: settings.classMappings.map((item) => `${item.className} → ${componentName(item.componentTypeId)}`),
    Beziehungen: settings.relationMappings.map((item) => `${item.relationType} → ${connectionName(item.connectionTypeId)}`),
    Felder: settings.fieldMappings.map((item) => `${item.field} → ${item.property}`),
    Filter: settings.filter,
    Obergrenze: settings.maxItems,
    "Täglicher Abgleich": settings.autoSync ? "an" : "aus",
    Anmeldeart: settings.authMode,
    ...(settings.source ? { Datenquelle: settings.source } : {})
  };
}

/** Was sich geändert hat – je Punkt vorher/nachher. */
function settingsChanges(before: IntegrationSettings, after: IntegrationSettings, names: TypeNames) {
  const previous = settingsView(before, names);
  const next = settingsView(after, names);
  const changes: Record<string, { vorher: unknown; nachher: unknown }> = {};
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (JSON.stringify(previous[key]) !== JSON.stringify(next[key])) changes[key] = { vorher: previous[key] ?? null, nachher: next[key] ?? null };
  }
  return { labels: Object.keys(changes), changes };
}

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
  const deps = { box, fetchImpl: options.fetchImpl };

  /** Anbieter aus dem Pfad; unbekannte Namen gibt es nicht (404). */
  function providerOf(req: Request): IntegrationProvider {
    const provider = providerFor(String(req.params.provider ?? ""));
    if (!provider) throw new IntegrationInputError("Diese Schnittstelle gibt es nicht.", 404);
    return provider;
  }

  /** Zugangsdaten aus Formular + Gespeichertem. Ein neues Ziel braucht immer ein neu eingegebenes Passwort/Secret. */
  async function credentialsFrom(provider: IntegrationProvider, body: Record<string, unknown>, authMode: AuthMode) {
    const instanceUrl = provider.normalizeInstanceUrl(body.instanceUrl, environment);
    const username = text(body.username);
    const labels = provider.credentialLabels;
    const who = authMode === "oauth" ? "die Client-ID des OAuth-Clients" : authMode === "token" ? labels.tokenAccount ?? labels.account : labels.account;
    const secretLabel = authMode === "oauth" ? "das Client-Secret" : authMode === "token" ? labels.tokenSecret ?? labels.secret : labels.secret;
    if (!username || username.length > MAX_USERNAME) throw new IntegrationInputError(`Bitte ${who} angeben.`);
    provider.checkCredentials?.({ username, authMode });
    const password = typeof body.password === "string" ? body.password : "";
    if (password.length > MAX_PASSWORD) throw new IntegrationInputError("Das Passwort ist zu lang.");
    const stored = await readIntegration(provider.kind);
    if (password) return { instanceUrl, username, password, authMode, stored, passwordChanged: true };
    if (!stored?.secretCipher) throw new IntegrationInputError(`Bitte ${secretLabel} eingeben.`);
    // Sonst ließe sich das gespeicherte Geheimnis an eine andere Instanz schicken.
    if (stored.instanceUrl !== instanceUrl || stored.username !== username || readStoredSettings(stored.settings).authMode !== authMode) {
      throw new IntegrationInputError("Adresse, Anmeldeart oder Benutzer wurden geändert – bitte das Passwort bzw. Secret neu eingeben.");
    }
    return { instanceUrl, username, password: box.open(stored.secretCipher), authMode, stored, passwordChanged: false };
  }

  const authModeOf = (provider: IntegrationProvider, value: unknown): AuthMode => {
    if (value === undefined) return provider.authModes[0];
    const mode = provider.authModes.find((item) => item === value);
    if (!mode) throw new IntegrationInputError("Unbekannte Anmeldeart.");
    return mode;
  };

  router.get("/:provider", async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const provider = providerOf(req);
      const principal = currentPrincipal();
      const canManage = !!principal && can(principal.grants, "integration", "manage");
      const stored = await readIntegration(provider.kind);
      const state = await readSidebarState();
      res.json({
        configured: !!stored,
        version: stored?.version ?? 0,
        instanceUrl: stored?.instanceUrl ?? "",
        username: canManage ? stored?.username ?? "" : "",
        hasPassword: !!stored?.secretCipher,
        settings: stored ? readStoredSettings(stored.settings) : provider.defaultSettings(state),
        mappingIssues: stored ? mappingIssues(readStoredSettings(stored.settings), state) : [],
        lastSyncAt: stored?.lastSyncAt ?? null,
        lastSyncSummary: stored?.lastSyncSummary ?? null,
        syncHistory: Array.isArray(stored?.syncHistory) ? stored.syncHistory : [],
        canManage,
        canSync: !!principal && can(principal.grants, "import", "run")
      });
    } catch (error) {
      next(error);
    }
  });

  router.put("/:provider", async (req, res, next) => {
    try {
      const provider = providerOf(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const version = Number(body.version);
      if (!Number.isSafeInteger(version) || version < 0) throw new IntegrationInputError("version fehlt oder ist ungültig.");
      // SN-04: Erst die Version – sonst meldet ein veralteter Stand irreführend „Passwort neu eingeben“ statt des Konflikts.
      const current = await readIntegration(provider.kind);
      if ((current?.version ?? 0) !== version) throw new IntegrationVersionConflict(current?.version ?? 0);
      const state = await readSidebarState();
      const parsed = parseSettings(body.settings, state, provider);
      const { instanceUrl, username, password, authMode, stored, passwordChanged } = await credentialsFrom(provider, body, parsed.authMode);
      const previous = stored ? readStoredSettings(stored.settings) : null;
      // „Eingerichtet“ heißt: die Verbindung hat mit genau diesem Zugang schon funktioniert. Unveränderter Zugang behält den Stand,
      // sonst prüft der Server selbst – Speichern klappt auch ohne Erfolg, der Status lautet dann „nicht geprüft“.
      const accessUnchanged = !!previous && !passwordChanged && stored!.instanceUrl === instanceUrl && stored!.username === username
        && previous.authMode === authMode && JSON.stringify(previous.source ?? null) === JSON.stringify(parsed.source ?? null);
      let verifiedAt = accessUnchanged ? previous!.verifiedAt : undefined;
      let verificationError: string | null = null;
      if (!verifiedAt) {
        try {
          await provider.createClient({ instanceUrl, username, password, authMode }, options.fetchImpl).test({ source: parsed.source });
          verifiedAt = new Date().toISOString();
        } catch (error) {
          if (!(error instanceof SourceSystemError)) throw error;
          verificationError = error.message;
        }
      }
      if (parsed.autoSync && !verifiedAt) {
        throw new IntegrationInputError(`Den täglichen Abgleich bitte erst einschalten, wenn die Verbindung funktioniert. ${verificationError ?? ""}`.trim());
      }
      const settings: IntegrationSettings = { ...parsed, ...(verifiedAt ? { verifiedAt } : {}) };
      const { labels, changes } = previous ? settingsChanges(previous, settings, state) : { labels: [], changes: {} };
      const accessLabels = [
        ...(stored && stored.instanceUrl !== instanceUrl ? ["Adresse"] : []),
        ...(stored && stored.username !== username ? ["Benutzer"] : []),
        ...(stored && passwordChanged ? ["Passwort/Secret"] : [])
      ];
      const what = [...accessLabels, ...labels];
      const saved = await saveIntegration(provider.kind, version, {
        instanceUrl,
        username,
        secretCipher: passwordChanged ? box.seal(password) : stored!.secretCipher,
        settings
      }, {
        summary: stored
          ? `${compoundLabel(provider)}-Einstellungen geändert${what.length ? ` (${what.join(", ")})` : " (ohne inhaltliche Änderung)"}: ${instanceUrl}`
          : `${compoundLabel(provider)}-Zugang eingerichtet: ${instanceUrl}`,
        details: {
          instanceUrl,
          username,
          passwordChanged,
          verified: !!verifiedAt,
          ...(stored ? { changes } : { settings: settingsView(settings, state) })
        }
      });
      res.json({ version: saved.version, instanceUrl: saved.instanceUrl, username: saved.username, hasPassword: true, settings, verificationError, mappingIssues: [] });
    } catch (error) {
      next(error);
    }
  });

  router.post("/:provider/test", async (req, res, next) => {
    try {
      const provider = providerOf(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const { instanceUrl, username, password, authMode } = await credentialsFrom(provider, body, authModeOf(provider, body.authMode));
      const source = provider.parseSource ? provider.parseSource(body.source) : undefined;
      await provider.createClient({ instanceUrl, username, password, authMode }, options.fetchImpl).test({ source });
      // Gilt der Test für den gespeicherten Zugang, ist die Schnittstelle ab jetzt „geprüft“.
      const stored = await readIntegration(provider.kind);
      const storedSettings = stored ? readStoredSettings(stored.settings) : null;
      let verifiedAt: string | null = null;
      if (stored && storedSettings && stored.instanceUrl === instanceUrl && stored.username === username && storedSettings.authMode === authMode
        && (typeof body.password !== "string" || !body.password) && JSON.stringify(storedSettings.source ?? null) === JSON.stringify(source ?? null)) {
        const now = new Date();
        await markIntegrationVerified(provider.kind, now);
        verifiedAt = now.toISOString();
      }
      res.json({ ok: true, verifiedAt, message: "Verbindung erfolgreich: Anmeldung und Lesezugriff auf die CMDB funktionieren." });
    } catch (error) {
      next(error);
    }
  });

  router.post("/:provider/preview", async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      res.json((await planSync(deps, providerOf(req).kind)).description);
    } catch (error) {
      next(error);
    }
  });

  router.post("/:provider/commit", async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const provider = providerOf(req);
      const expectedRaw = firstQuery(req.query.expectedRevision);
      const sourceHash = firstQuery(req.query.sourceHash);
      if (expectedRaw === undefined || !sourceHash) throw new IntegrationInputError("Die Übernahme braucht Revision und Fingerabdruck aus der Vorschau.", 428);
      if (!/^\d+$/.test(expectedRaw)) throw new IntegrationInputError("expectedRevision muss eine nichtnegative ganze Zahl sein.");
      const plan = await planSync(deps, provider.kind);
      const { description } = plan;
      if (Number(expectedRaw) !== description.dataRevision) {
        res.status(409).json({ error: "Das Modell wurde seit der Vorschau geändert. Bitte erneut prüfen.", code: "IMPORT_BASE_REVISION_CONFLICT", currentRevision: description.dataRevision });
        return;
      }
      if (sourceHash !== description.sourceHash) {
        res.status(409).json({ error: `Die Daten in ${provider.label} haben sich seit der Vorschau geändert. Bitte erneut prüfen.`, code: "SOURCE_CHANGED" });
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

  router.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    if (error instanceof IntegrationInputError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    if (error instanceof SourceSystemError) {
      res.status(error.status).json({ error: error.message, code: "SOURCE_SYSTEM_ERROR", source: providerFor(req.path.split("/")[1] ?? "")?.kind });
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
