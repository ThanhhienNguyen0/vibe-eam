import { PrismaClient, type Prisma } from "@prisma/client";
import type { AuthRepository, CustomRole, LocalUserInput, PublicUser, RoleInput, StoredUser, UserRepository } from "./authTypes.js";
import { AuthHttpError } from "./authErrors.js";
import { effectiveAccess, grantsBeyond, publicUser } from "./access.js";
import { can, grantSet, isRole, type Grant, type Role } from "./policy.js";
import { auditMutation } from "../audit/auditDiff.js";
import { OptimisticLockError } from "../persistence/databaseSidebarRepository.js";

const includeUser = {
  company: { select: { name: true } },
  customRole: { select: { id: true, name: true, grants: true } }
} as const;

type UserRow = {
  id: string;
  email: string;
  passwordHash: string;
  name: string | null;
  companyId: string;
  role: Role;
  active: boolean;
  company: { name: string };
  customRole: { id: string; name: string; grants: Prisma.JsonValue } | null;
};

function grantList(value: Prisma.JsonValue): Grant[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function stored(user: UserRow): StoredUser {
  const { company, customRole, ...rest } = user;
  return {
    ...rest,
    companyName: company.name,
    customRole: customRole ? { id: customRole.id, name: customRole.name, grants: grantList(customRole.grants) } : null
  };
}

function roleValue(row: { id: string; name: string; description: string; grants: Prisma.JsonValue; version: number; _count?: { users: number } }): CustomRole {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    grants: grantList(row.grants),
    version: row.version,
    ...(row._count ? { userCount: row._count.users } : {})
  };
}

const ROLE_LABEL: Record<Role, string> = { Admin: "Admin", Architect: "Architekt", Modeler: "Modellierer", Viewer: "Viewer" };

export class PrismaAuthRepository implements AuthRepository, UserRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async createCompanyUser(input: {
    email: string;
    passwordHash: string;
    name: string | null;
    companyName: string;
  }): Promise<StoredUser> {
    return this.prisma.$transaction(async (tx) => {
      const company = await tx.company.create({ data: { name: input.companyName } });
      const user = await tx.user.create({
        data: {
          email: input.email,
          passwordHash: input.passwordHash,
          name: input.name,
          companyId: company.id,
          role: "Admin"
        },
        include: includeUser
      });
      return stored(user);
    });
  }

  async findUserByEmail(email: string): Promise<StoredUser | null> {
    const user = await this.prisma.user.findUnique({ where: { email }, include: includeUser });
    return user ? stored(user) : null;
  }

  async findUserById(userId: string): Promise<StoredUser | null> {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, include: includeUser });
    return user ? stored(user) : null;
  }

  async listCompanyUsers(companyId: string): Promise<PublicUser[]> {
    return (await this.prisma.user.findMany({ where: { companyId }, include: includeUser, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }))
      .map((user) => publicUser(stored(user)));
  }

  /** Sperrt die Firma und liefert die handelnde Person – nur wer Nutzer & Rollen verwalten darf. */
  private async lockAdmin(tx: Prisma.TransactionClient, actorId: string, companyId: string): Promise<StoredUser> {
    // Every user/role mutation locks this row, including competing administrator demotions.
    await tx.$queryRaw`SELECT "id" FROM "Company" WHERE "id" = ${companyId} FOR UPDATE`;
    const actor = await tx.user.findFirst({ where: { id: actorId, companyId }, include: includeUser });
    if (!actor || !actor.active || !can(grantSet(effectiveAccess(stored(actor)).grants), "users", "manage")) {
      throw new AuthHttpError(403, "Administrator permission required.");
    }
    return stored(actor);
  }

  /** Systemrolle oder eigene Rolle der Firma – sonst 400. */
  private async resolveRole(tx: Prisma.TransactionClient, companyId: string, role: string): Promise<{ role: Role; customRoleId: string | null; grants: Grant[]; label: string }> {
    if (isRole(role)) return { role, customRoleId: null, grants: [...effectiveAccess({ role, customRole: null }).grants], label: ROLE_LABEL[role] };
    const custom = await tx.accessRole.findFirst({ where: { id: role, companyId } });
    if (!custom) throw new AuthHttpError(400, "A valid role is required.");
    return { role: "Viewer", customRoleId: custom.id, grants: grantList(custom.grants), label: custom.name };
  }

  /** Niemand vergibt Rechte, die er selbst nicht hat. */
  private assertNoEscalation(actor: StoredUser, grants: readonly Grant[]): void {
    const missing = grantsBeyond(grantSet(effectiveAccess(actor).grants), grants);
    if (missing.length > 0) {
      throw new AuthHttpError(403, "Du kannst keine Rechte vergeben, die du selbst nicht hast.");
    }
  }

  /** Mindestens eine Person muss Nutzer & Rollen verwalten können. */
  private async assertManagerRemains(
    tx: Prisma.TransactionClient,
    companyId: string,
    change: { userId?: string; userGrants?: readonly Grant[]; roleId?: string; roleGrants?: readonly Grant[] }
  ): Promise<void> {
    const users = (await tx.user.findMany({ where: { companyId }, include: includeUser })).map(stored);
    const managers = users.filter((user) => user.active !== false).filter((user) => {
      let grants = effectiveAccess(user).grants;
      if (change.userId === user.id && change.userGrants) grants = [...change.userGrants];
      else if (change.roleId && user.customRole?.id === change.roleId && change.roleGrants) grants = [...change.roleGrants];
      return can(grantSet(grants), "users", "manage");
    });
    if (managers.length === 0) throw new AuthHttpError(409, "The last administrator cannot be demoted.");
  }

  private async audit(
    tx: Prisma.TransactionClient,
    companyId: string,
    actor: StoredUser,
    entry: { entityType: string; entityId: string; label: string; before: unknown; after: unknown; summary?: string }
  ): Promise<void> {
    const mutation = auditMutation(entry.entityType, entry.entityId, entry.label, entry.before, entry.after);
    if (!mutation) return;
    await tx.auditLogEntry.create({
      data: {
        companyId,
        userId: actor.id,
        userEmail: actor.email,
        actorType: "user",
        actorLabel: actor.name ?? actor.email,
        action: mutation.action,
        entityType: mutation.entityType,
        entityId: mutation.entityId ?? null,
        summary: (entry.summary ?? mutation.summary).slice(0, 500),
        changes: mutation.changes as unknown as Prisma.InputJsonValue,
        details: {},
        occurredAt: new Date()
      }
    });
  }

  async createLocalUser(actorId: string, companyId: string, input: LocalUserInput): Promise<PublicUser> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const actor = await this.lockAdmin(tx, actorId, companyId);
        const role = await this.resolveRole(tx, companyId, input.role);
        this.assertNoEscalation(actor, role.grants);
        const created = stored(await tx.user.create({
          data: { email: input.email, passwordHash: input.passwordHash, name: input.name, role: role.role, customRoleId: role.customRoleId, companyId },
          include: includeUser
        }));
        await this.audit(tx, companyId, actor, {
          entityType: "user", entityId: created.id, label: `Nutzer ${created.email}`,
          before: null, after: { email: created.email, rolle: role.label },
          summary: `Nutzer ${created.email} mit Rolle „${role.label}“ angelegt.`
        });
        return publicUser(created);
      });
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
        throw new AuthHttpError(409, "User could not be created with these details.");
      }
      throw error;
    }
  }

  async changeRole(actorId: string, companyId: string, userId: string, roleRef: string): Promise<PublicUser> {
    return this.prisma.$transaction(async (tx) => {
      const actor = await this.lockAdmin(tx, actorId, companyId);
      const targetRow = await tx.user.findFirst({ where: { id: userId, companyId }, include: includeUser });
      if (!targetRow) throw new AuthHttpError(404, "User not found.");
      const target = stored(targetRow);
      const role = await this.resolveRole(tx, companyId, roleRef);
      this.assertNoEscalation(actor, role.grants);
      await this.assertManagerRemains(tx, companyId, { userId: target.id, userGrants: role.grants });
      const updated = stored(await tx.user.update({
        where: { id: target.id },
        data: { role: role.role, customRoleId: role.customRoleId },
        include: includeUser
      }));
      const before = effectiveAccess(target);
      await this.audit(tx, companyId, actor, {
        entityType: "user", entityId: target.id, label: `Nutzer ${target.email}`,
        before: { rolle: before.systemRole && isRole(before.role) ? ROLE_LABEL[before.role] : before.roleName },
        after: { rolle: role.label },
        summary: `Rolle von ${target.email} auf „${role.label}“ geändert.`
      });
      return publicUser(updated);
    });
  }

  async listRoles(companyId: string): Promise<CustomRole[]> {
    const rows = await this.prisma.accessRole.findMany({
      where: { companyId },
      include: { _count: { select: { users: true } } },
      orderBy: [{ name: "asc" }]
    });
    return rows.map(roleValue);
  }

  async createRole(actorId: string, companyId: string, input: RoleInput): Promise<CustomRole> {
    return this.prisma.$transaction(async (tx) => {
      const actor = await this.lockAdmin(tx, actorId, companyId);
      this.assertNoEscalation(actor, input.grants);
      await this.assertUniqueName(tx, companyId, input.name);
      const created = await tx.accessRole.create({
        data: { companyId, name: input.name, description: input.description, grants: input.grants },
        include: { _count: { select: { users: true } } }
      });
      await this.audit(tx, companyId, actor, {
        entityType: "role", entityId: created.id, label: `Rolle „${created.name}“`,
        before: null, after: { name: input.name, beschreibung: input.description, rechte: input.grants }
      });
      return roleValue(created);
    });
  }

  async updateRole(actorId: string, companyId: string, roleId: string, input: RoleInput, expectedVersion: number): Promise<CustomRole> {
    return this.prisma.$transaction(async (tx) => {
      const actor = await this.lockAdmin(tx, actorId, companyId);
      const current = await tx.accessRole.findFirst({ where: { id: roleId, companyId } });
      if (!current) throw new AuthHttpError(404, "Rolle nicht gefunden.");
      if (current.version !== expectedVersion) throw new OptimisticLockError({ id: current.id, version: current.version, name: current.name });
      this.assertNoEscalation(actor, input.grants);
      if (input.name.toLocaleLowerCase("de") !== current.name.toLocaleLowerCase("de")) await this.assertUniqueName(tx, companyId, input.name);
      await this.assertManagerRemains(tx, companyId, { roleId, roleGrants: input.grants });
      const updated = await tx.accessRole.update({
        where: { id: roleId },
        data: { name: input.name, description: input.description, grants: input.grants, version: { increment: 1 } },
        include: { _count: { select: { users: true } } }
      });
      await this.audit(tx, companyId, actor, {
        entityType: "role", entityId: roleId, label: `Rolle „${updated.name}“`,
        before: { name: current.name, beschreibung: current.description, rechte: grantList(current.grants) },
        after: { name: input.name, beschreibung: input.description, rechte: input.grants }
      });
      return roleValue(updated);
    });
  }

  async deleteRole(actorId: string, companyId: string, roleId: string, expectedVersion: number): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const actor = await this.lockAdmin(tx, actorId, companyId);
      const current = await tx.accessRole.findFirst({ where: { id: roleId, companyId }, include: { _count: { select: { users: true } } } });
      if (!current) throw new AuthHttpError(404, "Rolle nicht gefunden.");
      if (current.version !== expectedVersion) throw new OptimisticLockError({ id: current.id, version: current.version, name: current.name });
      if (current._count.users > 0) {
        throw new AuthHttpError(409, `Die Rolle „${current.name}“ ist noch ${current._count.users === 1 ? "1 Nutzer" : `${current._count.users} Nutzern`} zugewiesen. Weise zuerst eine andere Rolle zu.`);
      }
      await tx.accessRole.delete({ where: { id: roleId } });
      await this.audit(tx, companyId, actor, {
        entityType: "role", entityId: roleId, label: `Rolle „${current.name}“`,
        before: { name: current.name, beschreibung: current.description, rechte: grantList(current.grants) }, after: null
      });
    });
  }

  async setActive(actorId: string, companyId: string, userId: string, active: boolean): Promise<PublicUser> {
    return this.prisma.$transaction(async (tx) => {
      const actor = await this.lockAdmin(tx, actorId, companyId);
      const targetRow = await tx.user.findFirst({ where: { id: userId, companyId }, include: includeUser });
      if (!targetRow) throw new AuthHttpError(404, "User not found.");
      if (targetRow.id === actor.id && !active) throw new AuthHttpError(409, "Du kannst dein eigenes Konto nicht deaktivieren.");
      if (targetRow.active === active) return publicUser(stored(targetRow));
      if (!active) {
        // Wie beim Herabstufen: Es muss jemand übrig bleiben, der Nutzer & Rollen verwalten kann.
        await this.assertManagerRemains(tx, companyId, { userId: targetRow.id, userGrants: [] });
      }
      const updated = stored(await tx.user.update({ where: { id: targetRow.id }, data: { active }, include: includeUser }));
      await this.audit(tx, companyId, actor, {
        entityType: "user", entityId: targetRow.id, label: `Nutzer ${targetRow.email}`,
        before: { status: targetRow.active ? "aktiv" : "deaktiviert" }, after: { status: active ? "aktiv" : "deaktiviert" },
        summary: `Nutzer ${targetRow.email} ${active ? "wieder aktiviert" : "deaktiviert"}.`
      });
      return publicUser(updated);
    });
  }

  async startPreview(actorId: string, companyId: string, userId: string): Promise<{ user: PublicUser; ownedIds: string[] }> {
    return this.prisma.$transaction(async (tx) => {
      const actor = await this.lockAdmin(tx, actorId, companyId);
      const target = await tx.user.findFirst({ where: { id: userId, companyId }, include: includeUser });
      if (!target) throw new AuthHttpError(404, "User not found.");
      await tx.auditLogEntry.create({
        data: {
          companyId, userId: actor.id, userEmail: actor.email, actorType: "user", actorLabel: actor.name ?? actor.email,
          action: "view", entityType: "user", entityId: target.id,
          summary: `„Ansicht als ${target.email}“ geöffnet (nur lesend).`,
          changes: [], details: {}, occurredAt: new Date()
        }
      });
      const owned = await tx.auditLogEntry.findMany({
        where: { companyId, userId: target.id, action: "create", entityType: { in: ["component", "connection", "diagram", "catalog"] }, entityId: { not: null } },
        select: { entityId: true }, distinct: ["entityId"]
      });
      return { user: publicUser(stored(target)), ownedIds: owned.map((row) => row.entityId!).filter(Boolean) };
    });
  }

  private async assertUniqueName(tx: Prisma.TransactionClient, companyId: string, name: string): Promise<void> {
    const wanted = name.trim().toLocaleLowerCase("de");
    if (Object.values(ROLE_LABEL).some((label) => label.toLocaleLowerCase("de") === wanted) || ["admin", "architect", "modeler", "viewer"].includes(wanted)) {
      throw new AuthHttpError(409, `„${name}“ ist der Name einer Systemrolle.`);
    }
    const existing = await tx.accessRole.findMany({ where: { companyId }, select: { name: true } });
    if (existing.some((role) => role.name.toLocaleLowerCase("de") === wanted)) {
      throw new AuthHttpError(409, `Eine Rolle „${name}“ gibt es bereits.`);
    }
  }
}
