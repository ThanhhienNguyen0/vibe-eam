import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";

/**
 * Nachgebaute ServiceNow-Table-API für Tests und Vorführungen (#157). Kennt nur, was die Schnittstelle nutzt:
 * Basic Auth, Tabellenvererbung der CMDB, sysparm_query (field=value, fieldIN…, ORDERBY), Seiten.
 * Start als eigener Prozess: node dist/integrations/servicenow/mockServiceNow.js [port]
 */
export interface MockCi {
  sys_id: string; name: string; short_description: string; sys_class_name: string; operational_status: string;
  /** Weitere Felder; Referenzfelder haben einen eigenen Anzeigewert (z. B. sys_id des Benutzers → Name). */
  extra?: Record<string, { value: string; display: string }>;
}
export interface MockRelation { sys_id: string; parent: string; child: string; type: string }

/** Elternklasse je CI-Klasse – wie in ServiceNow liefert eine Elterntabelle auch alle Kinder. */
const PARENT_CLASS: Record<string, string> = {
  cmdb_ci_business_app: "cmdb_ci",
  cmdb_ci_appl: "cmdb_ci",
  cmdb_ci_server: "cmdb_ci",
  cmdb_ci_linux_server: "cmdb_ci_server",
  cmdb_ci_win_server: "cmdb_ci_server",
  cmdb_ci_db_instance: "cmdb_ci",
  cmdb_ci_db_mssql_instance: "cmdb_ci_db_instance"
};

export const sysId = (seed: string) => createHash("md5").update(seed).digest("hex");

export function demoCmdb(): { cis: MockCi[]; relationTypes: Array<{ sys_id: string; name: string }>; relations: MockRelation[] } {
  const person = (name: string) => ({ value: sysId(`user:${name}`), display: name });
  const plain = (value: string) => ({ value, display: value });
  const ci = (name: string, cls: string, description: string, status = "1", extra: MockCi["extra"] = {}): MockCi =>
    ({ sys_id: sysId(`ci:${name}`), name, short_description: description, sys_class_name: cls, operational_status: status, extra });
  const cis = [
    ci("SAP ERP", "cmdb_ci_business_app", "Zentrales ERP für Finanzen und Logistik", "1", { owned_by: person("Anna Becker"), version: plain("S/4HANA 2023") }),
    ci("Webshop", "cmdb_ci_business_app", "Onlineshop für Endkunden", "1", { owned_by: person("Jonas Weber"), version: plain("5.2") }),
    ci("CRM Online", "cmdb_ci_appl", "Kundenverwaltung", "1", { owned_by: person("Anna Becker") }),
    ci("srv-erp-01", "cmdb_ci_linux_server", "Linux-Server im RZ Nord", "1", { os: plain("Linux Red Hat"), environment: plain("Production") }),
    ci("srv-web-01", "cmdb_ci_win_server", "Windows-Server DMZ", "1", { os: plain("Windows 2022 Datacenter"), environment: plain("Production") }),
    ci("srv-alt-07", "cmdb_ci_linux_server", "Ausgemustert", "6", { os: plain("Linux SuSE"), environment: plain("Test") }),
    ci("erpdb-prod", "cmdb_ci_db_mssql_instance", "Produktive ERP-Datenbank", "1", { environment: plain("Production") })
  ];
  const relationTypes = ["Depends on::Used by", "Runs on::Runs", "Hosted on::Hosts", "Members::Member of"].map((name) => ({ sys_id: sysId(`type:${name}`), name }));
  const rel = (parent: string, type: string, child: string): MockRelation =>
    ({ sys_id: sysId(`rel:${parent}|${type}|${child}`), parent: sysId(`ci:${parent}`), child: sysId(`ci:${child}`), type: sysId(`type:${type}`) });
  const relations = [
    rel("Webshop", "Depends on::Used by", "SAP ERP"),
    rel("SAP ERP", "Depends on::Used by", "erpdb-prod"),
    rel("SAP ERP", "Runs on::Runs", "srv-erp-01"),
    rel("Webshop", "Runs on::Runs", "srv-web-01"),
    rel("erpdb-prod", "Runs on::Runs", "srv-erp-01"),
    rel("CRM Online", "Members::Member of", "SAP ERP"),
    rel("Webshop", "Runs on::Runs", "srv-alt-07")
  ];
  return { cis, relationTypes, relations };
}

export interface MockServiceNow {
  url: string;
  data: ReturnType<typeof demoCmdb>;
  requests: string[];
  close(): Promise<void>;
}

function inClass(cls: string, table: string): boolean {
  for (let current: string | undefined = cls; current; current = PARENT_CLASS[current]) if (current === table) return true;
  return table === "cmdb_ci";
}

function matches(row: Record<string, string>, query: string): boolean {
  return query.split("^").filter((part) => part && !part.startsWith("ORDERBY")).every((part) => {
    const inMatch = /^([a-z_]+)IN(.*)$/.exec(part);
    if (inMatch) return inMatch[2].split(",").includes(row[inMatch[1]] ?? "");
    const eq = /^([a-z_]+)(=|!=)(.*)$/.exec(part);
    if (!eq) throw new Error("bad query");
    return eq[2] === "=" ? (row[eq[1]] ?? "") === eq[3] : (row[eq[1]] ?? "") !== eq[3];
  });
}

export const MOCK_OAUTH = { clientId: "eam-client", clientSecret: "client-geheim-456" };

export function startMockServiceNow(options: { port?: number; host?: string; username?: string; password?: string } = {}): Promise<MockServiceNow> {
  const username = options.username ?? "eam.integration";
  const password = options.password ?? "geheim-123";
  const tokens = new Set<string>();
  const data = demoCmdb();
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://mock");
    requests.push(`${req.method} ${url.pathname}${url.search}`);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/oauth_token.do" && req.method === "POST") {
      let raw = "";
      req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
      req.on("end", () => {
        const form = new URLSearchParams(raw);
        if (form.get("grant_type") !== "client_credentials") return send(400, { error: "unsupported_grant_type" });
        if (form.get("client_id") !== MOCK_OAUTH.clientId || form.get("client_secret") !== MOCK_OAUTH.clientSecret) return send(401, { error: "invalid_client" });
        const token = sysId(`token:${Date.now()}:${Math.random()}`);
        tokens.add(token);
        send(200, { access_token: token, token_type: "Bearer", expires_in: 1799 });
      });
      return;
    }
    const expected = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (req.headers.authorization !== expected && !(bearer && tokens.has(bearer))) return send(401, { error: { message: "User Not Authenticated" } });
    const table = /^\/api\/now\/table\/([a-z0-9_]+)$/.exec(url.pathname)?.[1];
    if (req.method !== "GET" || !table) return send(400, { error: { message: "Invalid request" } });
    let rows: Array<Record<string, string>>;
    if (table === "cmdb_rel_type") rows = data.relationTypes;
    else if (table === "cmdb_rel_ci") rows = data.relations as unknown as Array<Record<string, string>>;
    else if (table === "cmdb_ci" || PARENT_CLASS[table]) rows = data.cis.filter((item) => inClass(item.sys_class_name, table)) as unknown as Array<Record<string, string>>;
    else return send(400, { error: { message: `Invalid table ${table}` } });
    const query = url.searchParams.get("sysparm_query") ?? "";
    try {
      rows = rows.filter((row) => matches(row, query));
    } catch {
      return send(400, { error: { message: "Invalid query" } });
    }
    rows = [...rows].sort((a, b) => a.sys_id.localeCompare(b.sys_id));
    const offset = Number(url.searchParams.get("sysparm_offset") ?? 0);
    const limit = Number(url.searchParams.get("sysparm_limit") ?? 10000);
    const fields = (url.searchParams.get("sysparm_fields") ?? "").split(",").filter(Boolean);
    const displayMode = url.searchParams.get("sysparm_display_value") ?? "false";
    // Wie ServiceNow: „all“ liefert { value, display_value }, „true“ nur den Anzeigewert.
    const cell = (row: Record<string, unknown>, field: string) => {
      const extra = (row.extra as MockCi["extra"] | undefined)?.[field];
      const value = extra?.value ?? (typeof row[field] === "string" ? row[field] as string : "");
      const display = extra?.display ?? value;
      if (displayMode === "all") return { value, display_value: display };
      return displayMode === "true" ? display : value;
    };
    const page = rows.slice(offset, offset + limit).map((row) => {
      const keys = fields.length ? fields : Object.keys(row).filter((key) => key !== "extra");
      return Object.fromEntries(keys.map((field) => [field, cell(row, field)]));
    });
    res.setHeader("X-Total-Count", String(rows.length));
    send(200, { result: page });
  });
  return new Promise((resolve) => {
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        url: `http://${options.host === "0.0.0.0" ? "localhost" : options.host ?? "127.0.0.1"}:${port}`,
        data,
        requests,
        close: () => new Promise((done) => server.close(() => done()))
      });
    });
  });
}

const invoked = process.argv[1] ?? "";
if (invoked.endsWith("mockServiceNow.js") || invoked.endsWith("mockServiceNow.ts")) {
  void startMockServiceNow({ port: Number(process.argv[2] ?? 4999), host: "0.0.0.0" }).then((mock) => {
    console.log(`Mock-ServiceNow läuft auf ${mock.url} (Benutzer eam.integration / Passwort geheim-123; OAuth ${MOCK_OAUTH.clientId} / ${MOCK_OAUTH.clientSecret})`);
  });
}
