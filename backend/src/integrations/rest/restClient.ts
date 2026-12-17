import { createHash } from "node:crypto";
import { BlockedAddressError, createGuardedFetch } from "../guardedFetch.js";
import {
  SourceSystemError,
  type FetchLike,
  type IntegrationSettings,
  type RestSourceConfig,
  type SourceClient,
  type SourceCredentials,
  type SourceItem,
  type SourceRelation,
  type SourceSnapshot
} from "../provider.js";
import { MAX_RELATIONS_LIMIT } from "../settings.js";

/**
 * Liest Einträge und Beziehungen aus einer beliebigen CMDB per REST/JSON (#157, „Andere“). Nur GET.
 * Seiten über einen Link im JSON (z. B. „links.next“), der auf derselben Adresse bleiben muss.
 * Schutz: SSRF-geprüfter Abruf (guardedFetch), keine Weiterleitungen, Zeitlimit, Größen- und Mengenobergrenzen.
 */
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_PAGES = 500;
const MAX_ID_LENGTH = 150;

export class RestCmdbError extends SourceSystemError {}

/** Wert unter einem Punkt-Pfad – nur eigene Eigenschaften, nie die Prototypkette. */
export function valueAt(root: unknown, path: string): unknown {
  if (!path) return root;
  let current: unknown = root;
  for (const segment of path.split(".")) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return undefined;
      current = current[Number(segment)];
    } else if (current && typeof current === "object" && Object.prototype.hasOwnProperty.call(current, segment)) {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

/** Anzeigetext: Zahlen und Wahrheitswerte als Text, Listen kommagetrennt, Objekte über übliche Namensfelder. */
export function displayText(value: unknown, depth = 0): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (depth > 3 || value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map((item) => displayText(item, depth + 1)).filter(Boolean).join(", ");
  if (typeof value === "object") {
    for (const key of ["name", "displayName", "display_value", "label", "title", "value"]) {
      const text = displayText(valueAt(value, key), depth + 1);
      if (text) return text;
    }
  }
  return "";
}

function idText(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : typeof value === "number" && Number.isFinite(value) ? String(value) : "";
  // Keine Leer- oder Steuerzeichen (\s deckt Zeilenumbrüche ab, der Rest wird per Code geprüft).
  return text.length <= MAX_ID_LENGTH && /^\S+$/.test(text) && ![...text].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ? text : "";
}

export class RestCmdbClient implements SourceClient {
  private readonly base: URL;

  constructor(private readonly credentials: SourceCredentials, private readonly fetchImpl: FetchLike = createGuardedFetch()) {
    this.base = new URL(credentials.instanceUrl);
  }

  private authorization(): Record<string, string> {
    const { username, password, authMode } = this.credentials;
    if (authMode === "token") {
      const value = username.toLowerCase() === "authorization" && !/\s/.test(password) ? `Bearer ${password}` : password;
      return { [username]: value };
    }
    return { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` };
  }

  /** Pfad bzw. Folgeseite → absolute Adresse; muss auf derselben Adresse und unter dem Basispfad bleiben. */
  resolve(pathOrUrl: string, filter = "", relativeTo?: string): string {
    const basePath = this.base.pathname.replace(/\/+$/, "");
    let url: URL;
    try {
      url = relativeTo
        ? new URL(pathOrUrl, relativeTo)
        : new URL(`${this.base.origin}${pathOrUrl.startsWith(`${basePath}/`) || !basePath ? "" : basePath}${pathOrUrl}`);
    } catch {
      throw new RestCmdbError("Die CMDB hat eine ungültige Adresse für die nächste Seite geliefert.");
    }
    if (url.origin !== this.base.origin || (basePath && !url.pathname.startsWith(`${basePath}/`) && url.pathname !== basePath)) {
      throw new RestCmdbError("Die CMDB verweist auf eine andere Adresse. Aus Sicherheitsgründen wird nur die eingetragene Adresse abgefragt.");
    }
    url.hash = "";
    for (const [key, value] of new URLSearchParams(filter)) url.searchParams.append(key, value);
    return url.toString();
  }

  private async getJson(url: string, context: string): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { Accept: "application/json", ...this.authorization() }
      });
    } catch (error) {
      if (error instanceof BlockedAddressError) throw new RestCmdbError(`${error.message} Eine CMDB im eigenen Netz muss der Betrieb ausdrücklich freigeben (REST_CMDB_ALLOWED_ORIGINS).`, 422);
      const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new RestCmdbError(timeout ? "Die CMDB antwortet nicht (Zeitüberschreitung nach 15 Sekunden)." : "Die CMDB ist nicht erreichbar. Adresse und Netzwerk prüfen.", timeout ? 504 : 502);
    }
    if (response.status === 401) throw new RestCmdbError("Die CMDB hat die Anmeldung abgelehnt. Zugangsdaten prüfen.");
    if (response.status === 403) throw new RestCmdbError(`Dem Konto fehlt das Leserecht auf ${context}.`);
    if (response.status >= 300 && response.status < 400) throw new RestCmdbError("Die CMDB leitet weiter. Weiterleitungen werden aus Sicherheitsgründen nicht verfolgt – bitte die direkte Adresse angeben.");
    if (response.status === 404) throw new RestCmdbError(`Unter dem Pfad für ${context} gibt es nichts (HTTP 404). Pfad prüfen.`, 422);
    if (response.status >= 400) throw new RestCmdbError(`Die CMDB meldet einen Fehler bei ${context} (HTTP ${response.status}).`);
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > MAX_RESPONSE_BYTES) throw new RestCmdbError("Die Antwort der CMDB ist zu groß.");
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new RestCmdbError("Die Antwort der CMDB ist zu groß.");
    try {
      return JSON.parse(text);
    } catch {
      throw new RestCmdbError(`Die CMDB hat bei ${context} kein JSON geliefert. Pfad prüfen.`, 422);
    }
  }

  /** Liest alle Seiten eines Pfads; `enough` beendet vorzeitig. */
  private async readList(path: string, listField: string, nextField: string, filter: string, context: string,
    onPage: (rows: unknown[]) => boolean): Promise<{ complete: boolean }> {
    let url: string | null = this.resolve(path, filter);
    const seen = new Set<string>();
    for (let page = 0; url; page += 1) {
      if (page >= MAX_PAGES || seen.has(url)) return { complete: false };
      seen.add(url);
      const body = await this.getJson(url, context);
      const rows = valueAt(body, listField);
      if (!Array.isArray(rows)) {
        throw new RestCmdbError(listField
          ? `Unter „${listField}“ steht in der Antwort keine Liste (${context}). Feld „Liste“ prüfen.`
          : `Die Antwort ist keine Liste (${context}). Steht die Liste unter einem Feld wie „data“ oder „result“?`, 422);
      }
      if (onPage(rows)) return { complete: false };
      const next = nextField ? valueAt(body, nextField) : undefined;
      url = typeof next === "string" && next.trim() ? this.resolve(next.trim(), "", url) : null;
    }
    return { complete: true };
  }

  async test(settings?: Pick<IntegrationSettings, "source">): Promise<void> {
    const source = settings?.source;
    if (!source) throw new RestCmdbError("Bitte zuerst die Datenquelle angeben.", 400);
    const body = await this.getJson(this.resolve(source.itemsPath), "die Einträge");
    const rows = valueAt(body, source.itemsList);
    if (!Array.isArray(rows)) throw new RestCmdbError(source.itemsList ? `Unter „${source.itemsList}“ steht in der Antwort keine Liste.` : "Die Antwort ist keine Liste.", 422);
    const first = rows[0];
    if (first !== undefined) {
      for (const [field, label] of [[source.idField, "ID"], [source.nameField, "Name"], [source.classField, "Klasse"]] as const) {
        if (valueAt(first, field) === undefined) throw new RestCmdbError(`Im ersten Eintrag fehlt das Feld „${field}“ (${label}).`, 422);
      }
    }
  }

  async snapshot(settings: IntegrationSettings): Promise<SourceSnapshot> {
    const source: RestSourceConfig | undefined = settings.source;
    if (!source) throw new RestCmdbError("Die Datenquelle ist nicht eingerichtet.", 409);
    const classes = new Map(settings.classMappings.map((mapping) => [mapping.className.toLowerCase(), mapping.className]));
    const warnings: string[] = [];
    const items: SourceItem[] = [];
    const ids = new Set<string>();
    let invalidIds = 0;
    let duplicates = 0;
    let reachedLimit = false;

    const itemsRead = await this.readList(source.itemsPath, source.itemsList, source.nextField, settings.filter, "die Einträge", (rows) => {
      for (const row of rows) {
        const mappedClass = classes.get(displayText(valueAt(row, source.classField)).toLowerCase());
        if (!mappedClass) continue;
        const id = idText(valueAt(row, source.idField));
        if (!id) { invalidIds += 1; continue; }
        if (ids.has(id)) { duplicates += 1; continue; }
        if (items.length >= settings.maxItems) { reachedLimit = true; return true; }
        ids.add(id);
        const fields: Record<string, string> = {};
        for (const mapping of settings.fieldMappings) fields[mapping.field] = displayText(valueAt(row, mapping.field));
        items.push({
          id,
          name: displayText(valueAt(row, source.nameField)),
          description: source.descriptionField ? displayText(valueAt(row, source.descriptionField)) : "",
          className: displayText(valueAt(row, source.classField)),
          mappedClass,
          fields
        });
      }
      return false;
    });
    if (reachedLimit) warnings.push(`Obergrenze von ${settings.maxItems} Einträgen erreicht – es wurde nicht alles gelesen, daher wird nichts entfernt.`);
    else if (!itemsRead.complete) warnings.push("Die Einträge wurden nicht vollständig gelesen (zu viele Seiten oder Seiten-Schleife), daher wird nichts entfernt.");
    if (invalidIds) warnings.push(`${invalidIds} Einträge ohne gültige ID wurden übersprungen.`);
    if (duplicates) warnings.push(`${duplicates} Einträge kamen doppelt vor und wurden nur einmal übernommen.`);

    const relations: SourceRelation[] = [];
    let relationsComplete = true;
    if (source.relationsPath && settings.relationMappings.length > 0) {
      const types = new Map(settings.relationMappings.map((mapping) => [mapping.relationType.toLowerCase(), mapping.relationType]));
      const relationIds = new Set<string>();
      const read = await this.readList(source.relationsPath, source.relationsList, source.nextField, "", "die Beziehungen", (rows) => {
        for (const row of rows) {
          const relationType = types.get(displayText(valueAt(row, source.relationTypeField)).toLowerCase());
          const parent = idText(valueAt(row, source.relationFromField));
          const child = idText(valueAt(row, source.relationToField));
          if (!relationType || !ids.has(parent) || !ids.has(child)) continue;
          const id = createHash("sha256").update(`${parent}\u0000${relationType}\u0000${child}`).digest("hex").slice(0, 32);
          if (relationIds.has(id)) continue;
          if (relations.length >= MAX_RELATIONS_LIMIT) return true;
          relationIds.add(id);
          relations.push({ id, parent, child, relationType });
        }
        return false;
      });
      relationsComplete = read.complete;
      if (!read.complete) warnings.push("Die Beziehungen wurden nicht vollständig gelesen, daher wird nichts entfernt.");
    }
    return { items, relations, warnings, complete: itemsRead.complete && !reachedLimit && relationsComplete };
  }
}
