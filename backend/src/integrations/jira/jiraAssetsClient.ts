import {
  SourceSystemError,
  type FetchLike,
  type IntegrationSettings,
  type SourceClient,
  type SourceCredentials,
  type SourceItem,
  type SourceRelation,
  type SourceSnapshot
} from "../provider.js";
import { MAX_RELATIONS_LIMIT } from "../settings.js";

/**
 * Liest Objekte und Referenzen aus Jira Service Management Assets (Cloud) (#157). Nur lesend.
 * Anmeldung: E-Mail des Atlassian-Kontos + API-Token (Basic Auth).
 *   1. Workspace ermitteln: GET https://<site>.atlassian.net/rest/servicedeskapi/assets/workspace
 *   2. Objekte je Objekttyp: POST https://api.atlassian.com/jsm/assets/workspace/<id>/v1/object/aql
 * Beziehungen sind in Assets Referenz-Attribute (z. B. „Depends on“ → anderes Objekt).
 * Schutz wie bei ServiceNow: keine Weiterleitungen, Zeitlimit, Größen- und Mengenobergrenzen.
 */
const PAGE_SIZE = 100;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const OBJECT_ID = /^\d{1,20}$/;
const ATLASSIAN_API = "https://api.atlassian.com";

interface AttributeValue {
  value?: unknown;
  displayValue?: unknown;
  referencedObject?: { id?: unknown; label?: unknown; name?: unknown };
  user?: { displayName?: unknown; name?: unknown };
  status?: { name?: unknown };
  group?: { name?: unknown };
}

interface AssetsAttribute {
  objectTypeAttributeId?: unknown;
  objectTypeAttribute?: { id?: unknown; name?: unknown };
  objectAttributeValues?: AttributeValue[];
}

interface AssetsObject {
  id?: unknown;
  label?: unknown;
  name?: unknown;
  objectKey?: unknown;
  objectType?: { id?: unknown; name?: unknown };
  attributes?: AssetsAttribute[];
}

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "");

/** Anzeigewert eines Attributwerts: Referenzen als Name, Benutzer als Anzeigename. */
function valueText(value: AttributeValue): string {
  return str(value.displayValue) || str(value.referencedObject?.label) || str(value.referencedObject?.name)
    || str(value.user?.displayName) || str(value.status?.name) || str(value.group?.name) || str(value.value);
}

/** AQL-Zeichenkette sicher in Anführungszeichen. */
function quoted(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

export class JiraAssetsError extends SourceSystemError {}

export class JiraAssetsClient implements SourceClient {
  private workspaceId: string | null = null;
  private readonly attributeNames = new Map<string, Map<string, string>>();

  constructor(private readonly credentials: SourceCredentials, private readonly fetchImpl: FetchLike = fetch) {}

  /** Echte Seiten sprechen mit api.atlassian.com; freigegebene Test-Ursprünge (Mock) beantworten beides selbst. */
  private get apiBase(): string {
    const host = new URL(this.credentials.instanceUrl).hostname;
    return host.endsWith(".atlassian.net") ? ATLASSIAN_API : this.credentials.instanceUrl;
  }

  private async request(url: string, init: { method: "GET" | "POST"; body?: unknown }, context: string): Promise<{ status: number; body: unknown }> {
    const { username, password } = this.credentials;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: init.method,
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          Accept: "application/json",
          Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {})
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {})
      });
    } catch (error) {
      const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new JiraAssetsError(timeout ? "Jira antwortet nicht (Zeitüberschreitung nach 15 Sekunden)." : "Jira ist nicht erreichbar. Adresse und Netzwerk prüfen.", timeout ? 504 : 502);
    }
    if (response.status === 401) throw new JiraAssetsError("Jira hat die Anmeldung abgelehnt. E-Mail-Adresse und API-Token prüfen.", 502);
    if (response.status === 403) throw new JiraAssetsError(`Dem Atlassian-Konto fehlt der Zugriff auf ${context} (Assets-Leserechte im Objektschema nötig).`, 502);
    if (response.status >= 300 && response.status < 400) throw new JiraAssetsError("Jira leitet weiter. Bitte die direkte Adresse der Seite angeben (https://<name>.atlassian.net).", 502);
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > MAX_RESPONSE_BYTES) throw new JiraAssetsError("Die Antwort von Jira ist zu groß.", 502);
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new JiraAssetsError("Die Antwort von Jira ist zu groß.", 502);
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      if (response.ok) throw new JiraAssetsError("Jira hat kein JSON geliefert. Ist die Adresse richtig?", 502);
    }
    if (response.status >= 500) throw new JiraAssetsError(`Jira meldet einen Fehler (HTTP ${response.status}).`, 502);
    return { status: response.status, body };
  }

  private async workspace(): Promise<string> {
    if (this.workspaceId) return this.workspaceId;
    const { status, body } = await this.request(new URL("/rest/servicedeskapi/assets/workspace", this.credentials.instanceUrl).toString(), { method: "GET" }, "Jira Service Management");
    const values = (body as { values?: Array<{ workspaceId?: unknown }> } | null)?.values;
    const id = Array.isArray(values) ? str(values[0]?.workspaceId) : "";
    if (status === 404 || !id) {
      throw new JiraAssetsError("Auf dieser Jira-Seite gibt es kein Assets (Jira Service Management mit Assets nötig).", 422);
    }
    if (!/^[A-Za-z0-9-]{1,100}$/.test(id)) throw new JiraAssetsError("Unerwartete Antwort von Jira (Workspace).", 502);
    this.workspaceId = id;
    return id;
  }

  private async assetsUrl(path: string): Promise<string> {
    return `${this.apiBase}/jsm/assets/workspace/${encodeURIComponent(await this.workspace())}/v1${path}`;
  }

  /** Verbindungstest: Anmeldung, Assets vorhanden, Objektschemata lesbar. */
  async test(): Promise<void> {
    const { status } = await this.request(await this.assetsUrl("/objectschema/list"), { method: "GET" }, "Assets");
    if (status >= 400) throw new JiraAssetsError(`Assets konnte nicht gelesen werden (HTTP ${status}).`, 502);
  }

  /** Attributnamen eines Objekttyps (falls die Suche sie nicht mitliefert). */
  private async attributeNamesFor(objectTypeId: string): Promise<Map<string, string>> {
    const cached = this.attributeNames.get(objectTypeId);
    if (cached) return cached;
    const { status, body } = await this.request(await this.assetsUrl(`/objecttype/${encodeURIComponent(objectTypeId)}/attributes`), { method: "GET" }, "die Attribute");
    const names = new Map<string, string>();
    if (status < 400 && Array.isArray(body)) {
      for (const attribute of body as Array<{ id?: unknown; name?: unknown }>) names.set(str(attribute.id), str(attribute.name));
    }
    this.attributeNames.set(objectTypeId, names);
    return names;
  }

  /** Alle Seiten einer AQL-Abfrage, höchstens `limit` Objekte. null = Abfrage ungültig (z. B. unbekannter Objekttyp). */
  private async query(aql: string, limit: number): Promise<{ objects: AssetsObject[]; truncated: boolean; error?: string } > {
    const objects: AssetsObject[] = [];
    for (let startAt = 0; ;) {
      const url = `${await this.assetsUrl("/object/aql")}?startAt=${startAt}&maxResults=${PAGE_SIZE}&includeAttributes=true`;
      const { status, body } = await this.request(url, { method: "POST", body: { qlQuery: aql } }, "Assets");
      if (status === 400 || status === 404) {
        const messages = (body as { errorMessages?: unknown[]; errors?: Record<string, unknown> } | null);
        const detail = [...(messages?.errorMessages ?? []), ...Object.values(messages?.errors ?? {})].map(str).filter(Boolean).join(" ");
        return { objects, truncated: false, error: detail || "ungültige Abfrage" };
      }
      if (status >= 400) throw new JiraAssetsError(`Assets meldet einen Fehler (HTTP ${status}).`, 502);
      const page = body as { values?: unknown; objectEntries?: unknown; isLast?: unknown; total?: unknown } | null;
      const values = (Array.isArray(page?.values) ? page.values : Array.isArray(page?.objectEntries) ? page.objectEntries : []) as AssetsObject[];
      objects.push(...values);
      if (objects.length > limit) return { objects: objects.slice(0, limit), truncated: true };
      startAt += values.length;
      const total = typeof page?.total === "number" ? page.total : undefined;
      // Ende: ausdrücklich letzte Seite, Gesamtzahl erreicht, leere Seite – oder (ohne Angaben) eine nicht volle Seite.
      if (values.length === 0 || page?.isLast === true || (total !== undefined && startAt >= total)
        || (page?.isLast === undefined && total === undefined && values.length < PAGE_SIZE)) {
        return { objects, truncated: false };
      }
    }
  }

  async snapshot(settings: IntegrationSettings): Promise<SourceSnapshot> {
    const warnings: string[] = [];
    let complete = true;
    const items = new Map<string, SourceItem>();
    const references: Array<{ from: string; attributeId: string; attribute: string; to: string }> = [];
    const relationNames = new Set(settings.relationMappings.map((mapping) => mapping.relationType.toLowerCase()));
    const fieldNames = (settings.fieldMappings ?? []).map((mapping) => mapping.field);

    for (const { className } of settings.classMappings) {
      const remaining = settings.maxItems - items.size;
      if (remaining <= 0) {
        complete = false;
        warnings.push(`Obergrenze von ${settings.maxItems} Objekten erreicht – „${className}“ wurde nicht mehr gelesen.`);
        continue;
      }
      // Wie Tabellenvererbung bei ServiceNow: Untertypen gehören dazu.
      const aql = `objectType IN objectTypeAndChildren(${quoted(className)})${settings.filter ? ` AND (${settings.filter})` : ""}`;
      const { objects, truncated, error } = await this.query(aql, remaining);
      if (error) {
        complete = false;
        warnings.push(`„${className}“ konnte nicht gelesen werden (Objekttyp unbekannt oder Filter ungültig): ${error}`);
        continue;
      }
      if (truncated) {
        complete = false;
        warnings.push(`Obergrenze von ${settings.maxItems} Objekten erreicht – bei „${className}“ wurden nicht alle gelesen.`);
      }
      for (const object of objects) {
        const id = str(object.id);
        if (!OBJECT_ID.test(id)) continue;
        const typeId = str(object.objectType?.id);
        const typeName = str(object.objectType?.name) || className;
        const attributes = object.attributes ?? [];
        // Attributnamen: direkt mitgeliefert oder über den Objekttyp nachgeschlagen.
        const needsLookup = attributes.some((attribute) => !str(attribute.objectTypeAttribute?.name));
        const lookup = needsLookup && typeId ? await this.attributeNamesFor(typeId) : new Map<string, string>();
        const named = attributes.map((attribute) => {
          const attributeId = str(attribute.objectTypeAttributeId) || str(attribute.objectTypeAttribute?.id);
          return { attributeId, name: str(attribute.objectTypeAttribute?.name) || lookup.get(attributeId) || "", values: attribute.objectAttributeValues ?? [] };
        });
        const byName = (name: string) => named.find((attribute) => attribute.name.toLowerCase() === name.toLowerCase());
        const description = byName("Description") ?? byName("Beschreibung");
        const fields = Object.fromEntries(fieldNames.map((field) => [field, (byName(field)?.values ?? []).map(valueText).filter(Boolean).join(", ")]));
        const item: SourceItem = {
          id,
          name: str(object.label) || str(object.name),
          description: (description?.values ?? []).map(valueText).filter(Boolean).join("\n"),
          className: typeName,
          mappedClass: className,
          fields
        };
        const known = items.get(id);
        if (!known || (known.mappedClass !== known.className && className === item.className)) items.set(id, item);
        for (const attribute of named) {
          if (!relationNames.has(attribute.name.toLowerCase())) continue;
          for (const value of attribute.values) {
            const to = str(value.referencedObject?.id);
            if (OBJECT_ID.test(to)) references.push({ from: id, attributeId: attribute.attributeId, attribute: attribute.name, to });
          }
        }
      }
    }

    // Nur Referenzen zwischen übernommenen Objekten; Name der Zuordnung so, wie er eingetragen ist.
    const mappedName = new Map(settings.relationMappings.map((mapping) => [mapping.relationType.toLowerCase(), mapping.relationType]));
    const relations: SourceRelation[] = [];
    const seen = new Set<string>();
    for (const reference of references) {
      if (!items.has(reference.from) || !items.has(reference.to)) continue;
      const id = `${reference.from}-${reference.attributeId || "ref"}-${reference.to}`;
      if (seen.has(id)) continue;
      if (relations.length >= MAX_RELATIONS_LIMIT) {
        complete = false;
        warnings.push(`Obergrenze von ${MAX_RELATIONS_LIMIT} Beziehungen erreicht – nicht alle wurden gelesen.`);
        break;
      }
      seen.add(id);
      relations.push({ id, parent: reference.from, child: reference.to, relationType: mappedName.get(reference.attribute.toLowerCase()) ?? reference.attribute });
    }
    return { items: [...items.values()], relations, warnings, complete };
  }
}
