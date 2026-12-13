
export interface AuthUser {
  id: string;
  email: string;
  name: string | null;
  companyId: string;
  companyName: string;
  /** Systemrolle („Admin“ …) oder ID der eigenen Rolle (#152). */
  role: string;
  roleName: string;
  systemRole: boolean;
  /** Effektive Rechte – die Oberfläche blendet danach aus, geprüft wird auf dem Server. */
  permissions: string[];
  /** #155: Konto aktiv? (Fehlt bei älteren Servern → aktiv.) */
  active?: boolean;
}

/* ── #155: „Ansicht als …“ – nur lesend ───────────────────────────────────── */

let preview: { userId: string; ownedIds: string[] } | null = null;

/** Startet oder beendet die Vorschau. Solange sie läuft, wird keine schreibende Anfrage gesendet. */
export function setPreviewMode(next: { userId: string; ownedIds: string[] } | null): void {
  preview = next;
}

export function previewMode(): { userId: string; ownedIds: string[] } | null {
  return preview;
}

export const PREVIEW_READ_ONLY = "„Ansicht als …“ ist nur lesend – es wird nichts gespeichert.";

/** Wirft, wenn in der Vorschau geschrieben werden soll (An-/Abmelden ausgenommen). */
export function assertWritable(url: string, method = "GET"): void {
  if (!preview || method.toUpperCase() === "GET" || /\/auth\/(logout|login)$/.test(url)) return;
  throw new ApiError(403, PREVIEW_READ_ONLY, { code: "PREVIEW_READ_ONLY" });
}

interface AuthResult {
  token: string;
  user: AuthUser;
}

const sidebarBase = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, "") ?? "/api/sidebar";
export const API_ROOT = sidebarBase.endsWith("/sidebar") ? sidebarBase.slice(0, -8) : "/api";
/**
 * #131: Die Sitzung liegt in einem httpOnly-Cookie, das der Browser selbst mitschickt – JavaScript sieht
 * das Token nie. Frühere Versionen legten es im localStorage ab; dieser Schlüssel wird nur noch entfernt.
 */
const LEGACY_TOKEN_KEY = "eam.auth.token";

/** Entfernt ein altes, noch im localStorage liegendes Token (Migration). */
export function clearAuthToken(): void {
  try {
    window.localStorage.removeItem(LEGACY_TOKEN_KEY);
  } catch {
    // Kein Zugriff auf den Speicher (z. B. privater Modus) – dann liegt dort auch nichts.
  }
}

/** Schutz vor fremden Seiten (CSRF): nur die eigene App setzt diesen Header bei Anfragen mit Cookie. */
export const CSRF_HEADERS = { "X-EAM-CSRF": "1" } as const;

export class ApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly body: Record<string, unknown> = {}) { super(message); }
}

export function handleAuthStatus(status: number): void {
  if (status === 401) {
    clearAuthToken();
    window.dispatchEvent(new Event("eam:unauthorized"));
  } else if (status === 403) {
    window.dispatchEvent(new Event("eam:forbidden"));
  }
}

export async function apiRequest<T>(url: string, init?: RequestInit): Promise<T> {
  assertWritable(url, init?.method);
  const response = await fetch(url, {
    ...init,
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      ...CSRF_HEADERS,
      ...init?.headers
    }
  });
  if (!response.ok) {
    if (response.status !== 403 || !url.endsWith("/auth/me")) handleAuthStatus(response.status);
    const body = await response.json().catch(() => ({}));
    throw new ApiError(response.status, (body as { error?: string }).error ?? `HTTP ${response.status}`, body as Record<string, unknown>);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

const authRequest = <T,>(path: string, init?: RequestInit) => apiRequest<T>(`${API_ROOT}/auth${path}`, init);

export const authApi = {
  register: (data: { email: string; password: string; companyName: string; name?: string }) =>
    authRequest<AuthResult>("/register", { method: "POST", body: JSON.stringify(data) }),
  login: (data: { email: string; password: string }) =>
    authRequest<AuthResult>("/login", { method: "POST", body: JSON.stringify(data) }),
  me: () => authRequest<AuthUser>("/me"),
  logout: () => authRequest<void>("/logout", { method: "POST" })
};
