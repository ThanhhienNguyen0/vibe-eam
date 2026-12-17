import { SourceSystemError, type FetchLike, type SourceClient, type SourceCredentials, type SourceItem, type SourceRelation, type SourceSnapshot } from "../provider.js";
import { MAX_RELATIONS_LIMIT } from "../settings.js";
import type { ServiceNowSettings } from "./servicenowConfig.js";

/**
 * Liest CIs und Beziehungen über die Table API von ServiceNow (nur GET, #157).
 * Schutz: keine Weiterleitungen, Zeitlimit je Anfrage, Größen- und Mengenobergrenzen.
 * Bei OAuth ist `username` die Client-ID und `password` das Client-Secret.
 */
export type ServiceNowCredentials = SourceCredentials;
export type ConfigurationItem = SourceItem;
export type CiRelation = SourceRelation;
export type ServiceNowSnapshot = SourceSnapshot;
export type { FetchLike };

export class ServiceNowError extends SourceSystemError {}

const PAGE_SIZE = 500;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const SYS_ID = /^[0-9a-f]{32}$/;
const ID_CHUNK = 100;

export class ServiceNowClient implements SourceClient {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(private readonly credentials: ServiceNowCredentials, private readonly fetchImpl: FetchLike = fetch) {}

  /** OAuth Client Credentials: Token von /oauth_token.do, zwischengespeichert bis kurz vor Ablauf. */
  private async authorization(): Promise<string> {
    const { username, password, authMode, instanceUrl } = this.credentials;
    if (authMode !== "oauth") return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    if (this.token && this.token.expiresAt > Date.now()) return `Bearer ${this.token.value}`;
    let response: Response;
    try {
      response = await this.fetchImpl(new URL("/oauth_token.do", instanceUrl).toString(), {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "client_credentials", client_id: username, client_secret: password }).toString()
      });
    } catch (error) {
      const timeout = error instanceof Error && error.name === "TimeoutError";
      throw new ServiceNowError(timeout ? "ServiceNow antwortet nicht (Zeitüberschreitung nach 15 Sekunden)." : "ServiceNow ist nicht erreichbar. Adresse und Netzwerk prüfen.", timeout ? 504 : 502);
    }
    const body = await response.json().catch(() => ({})) as { access_token?: unknown; expires_in?: unknown; error?: unknown };
    if (response.status === 401 || body.error === "invalid_client" || body.error === "access_denied") {
      throw new ServiceNowError("ServiceNow hat Client-ID oder Client-Secret abgelehnt.", 502);
    }
    if (body.error === "unsupported_grant_type") {
      throw new ServiceNowError("Die Instanz erlaubt keine OAuth Client Credentials. In ServiceNow die Systemeigenschaft glide.oauth.inbound.client.credential.grant_type.enabled aktivieren.", 502);
    }
    if (!response.ok || typeof body.access_token !== "string" || !body.access_token) {
      throw new ServiceNowError(`ServiceNow hat kein OAuth-Token ausgegeben (HTTP ${response.status}).`, 502);
    }
    const seconds = typeof body.expires_in === "number" ? body.expires_in : Number(body.expires_in ?? 1800);
    this.token = { value: body.access_token, expiresAt: Date.now() + Math.max(60, Number.isFinite(seconds) ? seconds : 1800) * 1000 - 30_000 };
    return `Bearer ${this.token.value}`;
  }

  private async get(table: string, params: Record<string, string>): Promise<Record<string, unknown>[]> {
    const url = new URL(`/api/now/table/${encodeURIComponent(table)}`, this.credentials.instanceUrl);
    for (const [key, value] of Object.entries({ sysparm_exclude_reference_link: "true", sysparm_display_value: "false", ...params })) {
      url.searchParams.set(key, value);
    }
    const authorization = await this.authorization();
    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { Accept: "application/json", Authorization: authorization }
      });
    } catch (error) {
      const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new ServiceNowError(timeout ? "ServiceNow antwortet nicht (Zeitüberschreitung nach 15 Sekunden)." : "ServiceNow ist nicht erreichbar. Adresse und Netzwerk prüfen.", timeout ? 504 : 502);
    }
    if (response.status === 401) {
      this.token = null;
      throw new ServiceNowError(this.credentials.authMode === "oauth"
        ? "ServiceNow hat das OAuth-Token abgelehnt. Dem OAuth-Client muss ein Benutzer mit Leserechten zugeordnet sein."
        : "ServiceNow hat die Anmeldung abgelehnt. Benutzername und Passwort prüfen.", 502);
    }
    if (response.status === 403) throw new ServiceNowError(`Dem ServiceNow-Benutzer fehlt das Leserecht auf „${table}“ (z. B. Rolle cmdb_read).`, 502);
    if (response.status === 400 || response.status === 404) {
      throw new ServiceNowError(`ServiceNow kennt die Tabelle „${table}“ nicht oder der Filter ist ungültig.`, 422);
    }
    if (response.status >= 300 && response.status < 400) throw new ServiceNowError("ServiceNow leitet weiter. Bitte die direkte Adresse der Instanz angeben (Instanz evtl. im Ruhezustand).", 502);
    if (!response.ok) throw new ServiceNowError(`ServiceNow meldet einen Fehler (HTTP ${response.status}).`, 502);
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > MAX_RESPONSE_BYTES) throw new ServiceNowError("Die Antwort von ServiceNow ist zu groß.", 502);
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new ServiceNowError("Die Antwort von ServiceNow ist zu groß.", 502);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      // Ruhende Entwickler-Instanzen liefern eine HTML-Seite statt JSON.
      throw new ServiceNowError("ServiceNow hat kein JSON geliefert. Ist die Instanz aktiv (Entwickler-Instanzen schlafen nach einiger Zeit)?", 502);
    }
    const result = (body as { result?: unknown }).result;
    if (!Array.isArray(result)) throw new ServiceNowError("Unerwartete Antwort von ServiceNow.", 502);
    return result.filter((row): row is Record<string, unknown> => !!row && typeof row === "object");
  }

  /** Alle Seiten lesen, höchstens `limit` Datensätze. Meldet, ob es mehr gegeben hätte. */
  private async getAll(table: string, query: string, fields: string, limit: number, extra: Record<string, string> = {}): Promise<{ rows: Record<string, unknown>[]; truncated: boolean }> {
    const rows: Record<string, unknown>[] = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const page = await this.get(table, {
        sysparm_query: [query, "ORDERBYsys_id"].filter(Boolean).join("^"),
        sysparm_fields: fields,
        sysparm_limit: String(PAGE_SIZE),
        sysparm_offset: String(offset),
        ...extra
      });
      rows.push(...page);
      if (rows.length > limit) return { rows: rows.slice(0, limit), truncated: true };
      if (page.length < PAGE_SIZE) return { rows, truncated: false };
    }
  }

  /** Verbindungstest: Anmeldung und Leserecht auf die CMDB. */
  async test(): Promise<void> {
    await this.get("cmdb_ci", { sysparm_fields: "sys_id", sysparm_limit: "1" });
  }

  async snapshot(settings: ServiceNowSettings): Promise<ServiceNowSnapshot> {
    const warnings: string[] = [];
    let complete = true;
    const items = new Map<string, ConfigurationItem>();
    const extraFields = [...new Set((settings.fieldMappings ?? []).map((mapping) => mapping.field))];
    const ciFields = ["sys_id", "name", "short_description", "sys_class_name", ...extraFields].join(",");
    // „all“ liefert je Feld Rohwert und Anzeigewert: Klasse und sys_id als Rohwert, Zusatzfelder lesbar.
    const ciParams: Record<string, string> = extraFields.length > 0 ? { sysparm_display_value: "all" } : {};
    for (const { className } of settings.classMappings) {
      const remaining = settings.maxItems - items.size;
      if (remaining <= 0) {
        complete = false;
        warnings.push(`Obergrenze von ${settings.maxItems} CIs erreicht – „${className}“ wurde nicht mehr gelesen.`);
        continue;
      }
      const { rows, truncated } = await this.getAll(className, settings.filter, ciFields, remaining, ciParams);
      if (truncated) {
        complete = false;
        warnings.push(`Obergrenze von ${settings.maxItems} CIs erreicht – bei „${className}“ wurden nicht alle gelesen.`);
      }
      for (const row of rows) {
        const sysId = text(row.sys_id);
        if (!SYS_ID.test(sysId)) continue;
        const fields = Object.fromEntries(extraFields.map((field) => [field, displayText(row[field])]));
        const item: ConfigurationItem = {
          id: sysId, name: displayText(row.name), description: displayText(row.short_description), className: text(row.sys_class_name) || className, mappedClass: className, fields
        };
        const known = items.get(sysId);
        // Tabellen erben in ServiceNow: ein Linux-Server steht auch in cmdb_ci_server. Die genaueste Zuordnung gewinnt.
        if (!known || (known.mappedClass !== known.className && className === item.className)) items.set(sysId, item);
      }
    }

    const relations: CiRelation[] = [];
    if (settings.relationMappings.length > 0 && items.size > 0) {
      const names = settings.relationMappings.map((mapping) => mapping.relationType);
      const types = await this.get("cmdb_rel_type", { sysparm_query: `nameIN${names.join(",")}`, sysparm_fields: "sys_id,name", sysparm_limit: "200" });
      const typeNames = new Map<string, string>();
      for (const row of types) {
        const id = text(row.sys_id);
        const name = text(row.name);
        if (SYS_ID.test(id) && names.includes(name)) typeNames.set(id, name);
      }
      const missing = names.filter((name) => ![...typeNames.values()].includes(name));
      if (missing.length > 0) warnings.push(`Diese Beziehungstypen gibt es in ServiceNow nicht: ${missing.map((name) => `„${name}“`).join(", ")}.`);
      if (typeNames.size > 0) {
        const ids = [...items.keys()];
        const seen = new Set<string>();
        for (let start = 0; start < ids.length; start += ID_CHUNK) {
          const chunk = ids.slice(start, start + ID_CHUNK);
          const remaining = MAX_RELATIONS_LIMIT - relations.length;
          const { rows, truncated } = await this.getAll("cmdb_rel_ci", `parentIN${chunk.join(",")}^typeIN${[...typeNames.keys()].join(",")}`, "sys_id,parent,child,type", remaining);
          for (const row of rows) {
            const sysId = text(row.sys_id);
            const parent = text(row.parent);
            const child = text(row.child);
            const relationType = typeNames.get(text(row.type));
            // Nur Beziehungen zwischen CIs, die auch übernommen werden.
            if (!SYS_ID.test(sysId) || seen.has(sysId) || !relationType || !items.has(parent) || !items.has(child)) continue;
            seen.add(sysId);
            relations.push({ id: sysId, parent, child, relationType });
          }
          if (truncated) {
            complete = false;
            warnings.push(`Obergrenze von ${MAX_RELATIONS_LIMIT} Beziehungen erreicht – nicht alle wurden gelesen.`);
            break;
          }
        }
      }
    }
    return { items: [...items.values()], relations, warnings, complete };
  }
}

/** Anzeigewert (bei sysparm_display_value=all), sonst wie text(). */
function displayText(value: unknown): string {
  if (value && typeof value === "object" && typeof (value as { display_value?: unknown }).display_value === "string") {
    return ((value as { display_value: string }).display_value).trim();
  }
  return text(value);
}

function text(value: unknown): string {
  if (typeof value === "string") return value.trim();
  // Falls eine Instanz Referenzen doch als Objekt liefert ({ value, link }).
  if (value && typeof value === "object" && typeof (value as { value?: unknown }).value === "string") return ((value as { value: string }).value).trim();
  return "";
}
