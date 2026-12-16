import { Prisma, type IntegrationConnection } from "@prisma/client";
import { databaseSidebarRepository } from "../persistence/databaseSidebarRepository.js";
import { currentPrincipal, requireCompanyId } from "../tenant.js";
import type { IntegrationKind } from "./provider.js";

/** Speicherung der Zugänge zu Fremdsystemen (#157). Immer auf die Firma der angemeldeten Person begrenzt. */
// Gleicher Pool wie das Modell – kein zusätzlicher Datenbank-Client.
const prisma = () => databaseSidebarRepository().client;

export type { IntegrationKind };

export interface IntegrationWrite {
  instanceUrl: string;
  username: string;
  secretCipher: string;
  settings: unknown;
}

export class IntegrationVersionConflict extends Error {
  constructor(public readonly current: number) {
    super("Die Einstellungen wurden inzwischen von jemand anderem geändert.");
  }
}

export async function readIntegration(kind: IntegrationKind): Promise<IntegrationConnection | null> {
  return prisma().integrationConnection.findUnique({ where: { companyId_kind: { companyId: requireCompanyId(), kind } } });
}

/**
 * Anlegen (expectedVersion 0) oder Ändern mit optimistischer Sperre. Das Protokoll enthält nie das Passwort,
 * nur ob es geändert wurde.
 */
export async function saveIntegration(
  kind: IntegrationKind,
  expectedVersion: number,
  data: IntegrationWrite,
  audit: { summary: string; details: Record<string, unknown> }
): Promise<IntegrationConnection> {
  const companyId = requireCompanyId();
  const userId = currentPrincipal()?.userId;
  return prisma().$transaction(async (tx) => {
    const existing = await tx.integrationConnection.findUnique({ where: { companyId_kind: { companyId, kind } } });
    if ((existing?.version ?? 0) !== expectedVersion) throw new IntegrationVersionConflict(existing?.version ?? 0);
    const settings = data.settings as Prisma.InputJsonValue;
    let saved: IntegrationConnection;
    if (existing) {
      // Bedingtes Update: gewinnt bei gleichzeitigen Änderungen nur eine.
      const { count } = await tx.integrationConnection.updateMany({
        where: { id: existing.id, version: expectedVersion },
        data: { instanceUrl: data.instanceUrl, username: data.username, secretCipher: data.secretCipher, settings, version: { increment: 1 } }
      });
      if (count !== 1) throw new IntegrationVersionConflict(expectedVersion + 1);
      saved = await tx.integrationConnection.findUniqueOrThrow({ where: { id: existing.id } });
    } else {
      try {
        saved = await tx.integrationConnection.create({
          data: { companyId, kind, instanceUrl: data.instanceUrl, username: data.username, secretCipher: data.secretCipher, settings }
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new IntegrationVersionConflict(1);
        throw error;
      }
    }
    const actor = userId ? await tx.user.findFirst({ where: { id: userId, companyId }, select: { id: true, email: true, name: true } }) : null;
    await tx.auditLogEntry.create({
      data: {
        companyId,
        userId: actor?.id ?? null,
        userEmail: actor?.email ?? null,
        actorType: actor ? "user" : "system",
        actorLabel: actor ? actor.name ?? actor.email : "System",
        action: existing ? "integration.update" : "integration.create",
        entityType: "integration",
        entityId: saved.id,
        summary: audit.summary.slice(0, 500),
        details: audit.details as Prisma.InputJsonValue,
        occurredAt: new Date()
      }
    });
    return saved;
  });
}

export const SYNC_HISTORY_LIMIT = 20;

export interface SyncHistoryEntry {
  at: string;
  /** Wer abgeglichen hat: Name der Person oder „ServiceNow-Abgleich (automatisch)“. */
  actor: string;
  automatic: boolean;
  succeeded: boolean;
  created?: number;
  changed?: number;
  removed?: number;
  skipped?: number;
  error?: string;
}

async function actorLabel(): Promise<string> {
  const principal = currentPrincipal();
  if (principal?.systemActor) return principal.systemActor;
  if (!principal?.userId) return "System";
  const user = await prisma().user.findFirst({ where: { id: principal.userId, companyId: requireCompanyId() }, select: { name: true, email: true } });
  return user ? user.name ?? user.email : "Unbekannt";
}

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/**
 * Abgleich festhalten. `succeeded = false` lässt den Zeitpunkt des letzten erfolgreichen Abgleichs stehen.
 * Zusätzlich ein Eintrag im Verlauf (neueste zuerst, gekappt).
 */
export async function recordSync(kind: IntegrationKind, summary: Record<string, unknown>, succeeded = true): Promise<void> {
  const now = new Date();
  const companyId = requireCompanyId();
  const entry: SyncHistoryEntry = {
    at: now.toISOString(),
    actor: await actorLabel(),
    automatic: summary.automatic === true,
    succeeded,
    created: count(summary.created),
    changed: count(summary.changed),
    removed: count(summary.removed),
    skipped: count(summary.skipped),
    ...(typeof summary.error === "string" ? { error: summary.error } : {})
  };
  await prisma().$transaction(async (tx) => {
    const existing = await tx.integrationConnection.findUnique({ where: { companyId_kind: { companyId, kind } }, select: { syncHistory: true } });
    if (!existing) return;
    const history = Array.isArray(existing.syncHistory) ? existing.syncHistory : [];
    await tx.integrationConnection.update({
      where: { companyId_kind: { companyId, kind } },
      data: {
        ...(succeeded ? { lastSyncAt: now } : {}),
        lastSyncSummary: { ...summary, attemptedAt: now.toISOString() } as Prisma.InputJsonValue,
        syncHistory: [entry, ...history].slice(0, SYNC_HISTORY_LIMIT) as Prisma.InputJsonValue
      }
    });
  });
}

/** Alle Zugänge einer Art über alle Firmen – nur für den Zeitplaner, der danach je Firma getrennt arbeitet. */
export async function listConnectionsForScheduler(kind: IntegrationKind): Promise<Array<Pick<IntegrationConnection, "companyId" | "settings" | "lastSyncAt" | "lastSyncSummary">>> {
  return prisma().integrationConnection.findMany({
    where: { kind },
    select: { companyId: true, settings: true, lastSyncAt: true, lastSyncSummary: true }
  });
}

/**
 * Merkt sich eine erfolgreiche Verbindung (Test oder Abgleich), ohne die Version zu erhöhen –
 * ein offenes Formular bleibt so speicherbar.
 */
export async function markIntegrationVerified(kind: IntegrationKind, at = new Date()): Promise<void> {
  const companyId = requireCompanyId();
  await prisma().$transaction(async (tx) => {
    const existing = await tx.integrationConnection.findUnique({ where: { companyId_kind: { companyId, kind } }, select: { settings: true } });
    if (!existing) return;
    const settings = (existing.settings && typeof existing.settings === "object" ? existing.settings : {}) as Record<string, unknown>;
    await tx.integrationConnection.update({
      where: { companyId_kind: { companyId, kind } },
      data: { settings: { ...settings, verifiedAt: at.toISOString() } as Prisma.InputJsonValue }
    });
  });
}
