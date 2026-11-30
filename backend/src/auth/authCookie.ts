import type { Request } from "express";

/**
 * #131: Die Browser-Sitzung liegt in einem httpOnly-Cookie statt im localStorage – Skripte im Browser
 * (z. B. bei einer XSS-Lücke) kommen so nicht an das Token.
 *
 * - HttpOnly: für JavaScript unsichtbar.
 * - SameSite=Strict: wird bei Anfragen von fremden Seiten nicht mitgeschickt.
 * - Path=/api: nur für API-Aufrufe.
 * - Secure: in Staging/Produktion (AUTH_COOKIE_SECURE=true); lokal automatisch nach Protokoll,
 *   damit die Anmeldung auch über http://localhost funktioniert.
 *
 * CSRF: Schreibende Anfragen mit Cookie brauchen zusätzlich den Header `X-EAM-CSRF: 1`. Fremde Seiten
 * können diesen Header nicht setzen (CORS erlaubt keine Credentials), Formulare schon gar nicht.
 * Skripte und Tools nutzen weiterhin `Authorization: Bearer <token>` – dort gibt es kein CSRF-Risiko.
 */

export const AUTH_COOKIE = "eam_session";
export const CSRF_HEADER = "x-eam-csrf";
/** Gleich lang wie die Gültigkeit des Tokens (8 Stunden). */
export const SESSION_MAX_AGE_SECONDS = 8 * 60 * 60;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    const value = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return null;
    }
  }
  return null;
}

export function cookieSecure(req: Pick<Request, "secure">, setting = process.env.AUTH_COOKIE_SECURE): boolean {
  if (setting === "true") return true;
  if (setting === "false") return false;
  return req.secure;
}

function attributes(secure: boolean, maxAge: number): string {
  return `Path=/api; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

export function sessionCookie(token: string, secure: boolean): string {
  return `${AUTH_COOKIE}=${encodeURIComponent(token)}; ${attributes(secure, SESSION_MAX_AGE_SECONDS)}`;
}

export function clearedSessionCookie(secure: boolean): string {
  return `${AUTH_COOKIE}=; ${attributes(secure, 0)}`;
}

/** Eine per Cookie angemeldete, schreibende Anfrage ohne CSRF-Header wird abgelehnt. */
export function violatesCsrfProtection(method: string, csrfHeader: string | undefined): boolean {
  return !SAFE_METHODS.has(method.toUpperCase()) && csrfHeader !== "1";
}
