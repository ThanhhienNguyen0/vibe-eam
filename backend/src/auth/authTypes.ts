import type { Grant, Role } from "./policy.js";

/** #152: eigene Rolle einer Firma (die Systemrollen stehen im Code, siehe policy.ts). */
export interface CustomRole {
  id: string;
  name: string;
  description: string;
  grants: Grant[];
  version: number;
  /** Wie viele Nutzer die Rolle haben (nur in Listen gefüllt). */
  userCount?: number;
}

export interface StoredUser {
  id: string;
  email: string;
  passwordHash: string;
  name: string | null;
  companyId: string;
  companyName: string;
  /** Systemrolle; bei einer eigenen Rolle immer „Viewer“ als sichere Basis. */
  role: Role;
  customRole?: Pick<CustomRole, "id" | "name" | "grants"> | null;
  /** #155: false = deaktiviert (keine Anmeldung, keine Requests). Fehlt bei älteren Testdaten → aktiv. */
  active?: boolean;
}

export interface PublicUser {
  id: string;
  email: string;
  name: string | null;
  companyId: string;
  companyName: string;
  /** Systemrolle („Admin“ …) oder ID der eigenen Rolle. */
  role: string;
  /** Anzeigename der Rolle. */
  roleName: string;
  /** true bei Admin/Architect/Modeler/Viewer. */
  systemRole: boolean;
  /** Effektive Rechte (für die Oberfläche; geprüft wird immer auf dem Server). */
  permissions: Grant[];
  /** #155: Konto aktiv? */
  active: boolean;
}

export interface AuthRepository {
  createCompanyUser(input: {
    email: string;
    passwordHash: string;
    name: string | null;
    companyName: string;
  }): Promise<StoredUser>;
  findUserByEmail(email: string): Promise<StoredUser | null>;
  findUserById(userId: string): Promise<StoredUser | null>;
}

export interface AuthResult {
  token: string;
  user: PublicUser;
}

export interface LocalUserInput {
  email: string;
  passwordHash: string;
  name: string | null;
  /** Systemrolle oder ID einer eigenen Rolle. */
  role: string;
}

export interface RoleInput {
  name: string;
  description: string;
  grants: Grant[];
}

/** Implementations lock the company, then recheck the actor and last-admin invariant. */
export interface UserRepository {
  listCompanyUsers(companyId: string): Promise<PublicUser[]>;
  createLocalUser(actorId: string, companyId: string, input: LocalUserInput): Promise<PublicUser>;
  changeRole(actorId: string, companyId: string, userId: string, role: string): Promise<PublicUser>;
  listRoles(companyId: string): Promise<CustomRole[]>;
  createRole(actorId: string, companyId: string, input: RoleInput): Promise<CustomRole>;
  updateRole(actorId: string, companyId: string, roleId: string, input: RoleInput, expectedVersion: number): Promise<CustomRole>;
  deleteRole(actorId: string, companyId: string, roleId: string, expectedVersion: number): Promise<void>;
  /** #155: Konto aktivieren/deaktivieren (nicht sich selbst, nicht den letzten Admin). */
  setActive(actorId: string, companyId: string, userId: string, active: boolean): Promise<PublicUser>;
  /** #155: „Ansicht als …“ – protokolliert den Start und liefert die Person samt ihrer eigenen Elemente. */
  startPreview(actorId: string, companyId: string, userId: string): Promise<{ user: PublicUser; ownedIds: string[] }>;
}
