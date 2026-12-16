import { AsyncLocalStorage } from "node:async_hooks";
import type { GrantSet } from "./auth/policy.js";

export const DEFAULT_COMPANY_ID = "company-default-demo";
export const DEFAULT_COMPANY_NAME = "Default Demo Company";

export interface AuthPrincipal {
  userId: string;
  companyId: string;
  /** Systemrolle oder ID der eigenen Rolle. */
  role: string;
  roleName: string;
  /** #152: effektive Rechte, bei jedem Request frisch aus der Rolle berechnet. */
  grants: GrantSet;
  /** #157: Hintergrundaufgabe ohne Person (z. B. automatischer ServiceNow-Abgleich); so steht es im Protokoll. */
  systemActor?: string;
}

const storage = new AsyncLocalStorage<AuthPrincipal>();

export function runWithPrincipal<T>(principal: AuthPrincipal, callback: () => T): T {
  return storage.run(principal, callback);
}

export function currentPrincipal(): AuthPrincipal | undefined {
  return storage.getStore();
}

export function requireCompanyId(): string {
  const companyId = currentPrincipal()?.companyId;
  if (!companyId) throw new Error("Authenticated company context is required.");
  return companyId;
}
