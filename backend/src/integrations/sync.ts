import { can, deniedText, grantSet, roleLabel } from "../auth/policy.js";
import { countErrors, planImport, type ImportPlan } from "../importExport/importPlan.js";
import { deniedForCurrentPrincipal } from "../importExport/importAccess.js";
import { readSidebarState, writeSidebarState } from "../Sidebar/sidebarStore.js";
import { currentPrincipal, runWithPrincipal } from "../tenant.js";
import { listConnectionsForScheduler, markIntegrationVerified, readIntegration, recordSync } from "./integrationStore.js";
import type { SecretBox } from "./secretBox.js";
import { IntegrationInputError, INTEGRATION_KINDS, compoundLabel, type FetchLike, type IntegrationKind, type IntegrationProvider } from "./provider.js";
import { PROVIDERS } from "./providers.js";
import { mappingIssues, readStoredSettings } from "./settings.js";
import { snapshotHash, snapshotToImportFile } from "./mapping.js";
import { planRemovals, type RemovalPlan } from "./removals.js";

/**
 * Abgleich Quellsystem → EAM (#157), gemeinsam für die Oberfläche (Vorschau/Übernahme) und den
 * täglichen automatischen Abgleich. Liest immer frisch und plant gegen den aktuellen Stand.
 */
export interface SyncDeps { box: SecretBox; fetchImpl?: FetchLike }

export interface SyncPlan {
  provider: IntegrationProvider;
  result: ImportPlan;
  removal: RemovalPlan;
  description: ReturnType<typeof describe>;
}

function describe(instanceUrl: string, dataRevision: number, sourceHash: string, result: ImportPlan, removal: RemovalPlan,
  source: { items: number; relations: number }, warnings: string[]) {
  const errorCount = countErrors(result);
  return {
    instanceUrl,
    dataRevision,
    sourceHash,
    source,
    warnings,
    summary: result.summary,
    errorCount,
    applicableRows: result.rows.filter((row) => row.status === "new" || row.status === "changed").length,
    fileErrors: result.fileErrors,
    fileWarnings: result.fileWarnings,
    rows: result.rows,
    canCommit: errorCount === 0 && result.hasChanges,
    canCommitValidOnly: errorCount > 0 && result.hasChanges,
    removals: removal.removals,
    removableCount: removal.blockedReason ? 0 : removal.removals.filter((item) => !item.error).length,
    removalBlockedReason: removal.blockedReason ?? null
  };
}

/** Wer entfernen will, braucht das volle Löschrecht am Typ („Eigene löschen“ reicht nicht – angelegt hat es der Abgleich). */
function removalDenied(state: Awaited<ReturnType<typeof readSidebarState>>) {
  const principal = currentPrincipal();
  return (resource: "component" | "connection", typeId: string) => {
    if (!principal || can(principal.grants, resource, "delete", typeId)) return null;
    const types: Array<{ id: string; name: string }> = resource === "component" ? state.componentTypes : state.connectionTypes;
    return deniedText(roleLabel(principal.role, principal.roleName), resource, "delete", types.find((type) => type.id === typeId)?.name);
  };
}

export async function planSync(deps: SyncDeps, kind: IntegrationKind = "servicenow"): Promise<SyncPlan> {
  const provider = PROVIDERS[kind];
  const stored = await readIntegration(kind);
  if (!stored?.secretCipher) {
    throw new IntegrationInputError(`${provider.label} ist noch nicht eingerichtet. Eine Person mit dem Recht „Integrationen verwalten“ muss den Zugang hinterlegen.`, 409);
  }
  const settings = readStoredSettings(stored.settings);
  // Fehlt ein zugeordneter Typ (z. B. gelöscht), ruht der Abgleich – sonst würde er still Einträge verwerfen.
  const issues = mappingIssues(settings, await readSidebarState());
  if (issues.length > 0) {
    throw new IntegrationInputError(`Die Zuordnung ist unvollständig: ${issues.join(" ")} Bitte unter „CMDB Integration“ neu zuordnen und speichern.`, 409);
  }
  const client = provider.createClient({
    instanceUrl: stored.instanceUrl, username: stored.username, password: deps.box.open(stored.secretCipher), authMode: settings.authMode
  }, deps.fetchImpl);
  const snapshot = await client.snapshot(settings);
  if (!settings.verifiedAt) await markIntegrationVerified(kind);
  const state = await readSidebarState();
  const propertyKeys = new Map(state.componentTypes.map((type) => [type.id, new Set(type.customPropertyKeys ?? [])]));
  const file = snapshotToImportFile(snapshot, settings, propertyKeys, provider.externalPrefix);
  const result = planImport(state, file, { denied: deniedForCurrentPrincipal(state) });
  const removal = planRemovals(result.nextState, snapshot, removalDenied(state), provider);
  return {
    provider,
    result,
    removal,
    description: describe(stored.instanceUrl, state.dataRevision ?? 0, snapshotHash(file), result, removal,
      { items: snapshot.items.length, relations: snapshot.relations.length }, snapshot.warnings)
  };
}

export interface SyncOutcome { created: number; changed: number; skipped: number; unchanged: number; removed: number; applied: boolean }

/** Übernimmt einen geplanten Abgleich. Fehlerhafte Einträge werden nie übernommen; Entfernen nur mit `removeMissing`. */
export async function applySync(plan: SyncPlan, options: { removeMissing: boolean; automatic: boolean }): Promise<SyncOutcome> {
  const { provider, result, removal, description } = plan;
  const { elements, relations } = result.summary;
  const remove = options.removeMissing && !removal.blockedReason;
  const removedComponents = remove ? removal.removals.filter((item) => item.kind === "component" && !item.error) : [];
  const removedConnections = remove ? removal.removals.filter((item) => item.kind === "connection" && !item.error) : [];
  const removed = removedComponents.length + removedConnections.length;
  const outcome: SyncOutcome = {
    created: elements.new + relations.new,
    changed: elements.changed + relations.changed,
    skipped: elements.error + relations.error,
    unchanged: elements.unchanged + relations.unchanged,
    removed,
    applied: result.hasChanges || removed > 0
  };
  if (outcome.applied) {
    const parts = [`${outcome.created} neu`, `${outcome.changed} geändert`];
    if (removed > 0) parts.push(`${removed} entfernt`);
    if (outcome.skipped > 0) parts.push(`${outcome.skipped} fehlerhafte übersprungen`);
    await writeSidebarState(remove ? removal.nextState : result.nextState, {
      action: `import.${provider.kind}`,
      entityType: "model",
      summary: `${compoundLabel(provider)}-Abgleich${options.automatic ? " (automatisch)" : ""} (${description.instanceUrl}): ${parts.join(", ")}.`,
      details: {
        instanceUrl: description.instanceUrl,
        automatic: options.automatic,
        sourceHash: description.sourceHash,
        skippedInvalidRows: outcome.skipped,
        elements,
        relations,
        removed: [...removedComponents, ...removedConnections].map((item) => ({ kind: item.kind, id: item.id, label: item.label })),
        warnings: description.warnings
      }
    });
  }
  await recordSync(provider.kind, { ...outcome, automatic: options.automatic, elements, relations });
  return outcome;
}

/* ── Täglicher automatischer Abgleich ─────────────────────────────────────── */

const DAY_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000;
export const autoSyncActor = (provider: Pick<IntegrationProvider, "label">) => `${compoundLabel(provider)}-Abgleich (automatisch)`;
export const AUTO_SYNC_ACTOR = autoSyncActor({ label: "ServiceNow" });

/** Fällig, wenn eingeschaltet, der letzte Erfolg über 24 h her ist und der letzte Versuch über eine Stunde. */
export function isAutoSyncDue(connection: { settings: unknown; lastSyncAt: Date | null; lastSyncSummary: unknown }, now = Date.now()): boolean {
  if (!readStoredSettings(connection.settings).autoSync) return false;
  if (connection.lastSyncAt && now - connection.lastSyncAt.getTime() < DAY_MS) return false;
  const attempted = (connection.lastSyncSummary as { attemptedAt?: unknown } | null)?.attemptedAt;
  const attemptedAt = typeof attempted === "string" ? Date.parse(attempted) : Number.NaN;
  return !(Number.isFinite(attemptedAt) && now - attemptedAt < RETRY_MS);
}

/**
 * Läuft je Firma mit einer Systemkennung, die nur Komponenten und Verbindungen anlegen und ändern darf –
 * nie löschen. Fehler einer Firma halten die anderen nicht auf.
 */
export async function runDueAutoSyncs(deps: SyncDeps, now = Date.now()): Promise<number> {
  let ran = 0;
  for (const kind of INTEGRATION_KINDS) {
    const provider = PROVIDERS[kind];
    const actor = autoSyncActor(provider);
    for (const connection of await listConnectionsForScheduler(kind)) {
      if (!isAutoSyncDue(connection, now)) continue;
      ran += 1;
      const principal = {
        userId: "",
        companyId: connection.companyId,
        role: "system",
        roleName: actor,
        grants: grantSet(["component:create:*", "component:update:*", "connection:create:*", "connection:update:*"]),
        systemActor: actor
      };
      await runWithPrincipal(principal, async () => {
        try {
          await applySync(await planSync(deps, kind), { removeMissing: false, automatic: true });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Unbekannter Fehler.";
          await recordSync(kind, { automatic: true, error: message.slice(0, 300) }, false).catch(() => undefined);
        }
      });
    }
  }
  return ran;
}

export function startAutoSyncScheduler(deps: SyncDeps, intervalMs = 15 * 60 * 1000): () => void {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    runDueAutoSyncs(deps)
      .catch(() => console.error("Integrations-Zeitplaner: Durchlauf fehlgeschlagen."))
      .finally(() => { running = false; });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  const first = setTimeout(tick, 60_000);
  first.unref();
  return () => { clearInterval(timer); clearTimeout(first); };
}
