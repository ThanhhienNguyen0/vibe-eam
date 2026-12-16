import { Prisma, type IntegrationConnection } from "@prisma/client";
import { databaseSidebarRepository } from "../persistence/databaseSidebarRepository.js";
import { currentPrincipal, requireCompanyId } from "../tenant.js";

/** Speicherung der Zugänge zu Fremdsystemen (#157). Immer auf die Firma der angemeldeten Person begrenzt. */
// Gleicher Pool wie das Modell – kein zusätzlicher Datenbank-Client.
const prisma = () => databaseSidebarRepository().client;

export type IntegrationKind = "servicenow";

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

/** Abgleich festhalten. `succeeded = false` lässt den Zeitpunkt des letzten erfolgreichen Abgleichs stehen. */
export async function recordSync(kind: IntegrationKind, summary: Record<string, unknown>, succeeded = true): Promise<void> {
  const now = new Date();
  await prisma().integrationConnection.updateMany({
    where: { companyId: requireCompanyId(), kind },
    data: {
      ...(succeeded ? { lastSyncAt: now } : {}),
      lastSyncSummary: { ...summary, attemptedAt: now.toISOString() } as Prisma.InputJsonValue
    }
  });
}

/** Alle Zugänge einer Art über alle Firmen – nur für den Zeitplaner, der danach je Firma getrennt arbeitet. */
export async function listConnectionsForScheduler(kind: IntegrationKind): Promise<Array<Pick<IntegrationConnection, "companyId" | "settings" | "lastSyncAt" | "lastSyncSummary">>> {
  return prisma().integrationConnection.findMany({
    where: { kind },
    select: { companyId: true, settings: true, lastSyncAt: true, lastSyncSummary: true }
  });
}
