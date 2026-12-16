import { createServer, type Server } from "node:http";

/**
 * Nachgebaute „andere“ CMDB mit einfacher REST/JSON-API für Tests und Vorführungen (#157).
 *   GET /api/cis?page=N[&status=…]   { data: [...], links: { next } }  (2 Einträge je Seite)
 *   GET /api/relations                { data: [{ source, target, type }] }
 *   GET /api/redirect                 302 auf 169.254.169.254 (Weiterleitungen dürfen nicht verfolgt werden)
 * Anmeldung: Header „Authorization: Bearer <token>“ oder „X-API-Key: <token>“ oder Basic.
 * Start als eigener Prozess: npx tsx src/integrations/rest/mockRestCmdb.ts [port]
 */
export const MOCK_REST = { token: "rest-token-789", user: "eam", password: "rest-pass-456" };

export interface MockRestItem {
  id: string;
  name: string;
  type: string;
  description?: string;
  status: string;
  /** Personen als Objekt – übernommen wird der Name. */
  owner?: { name: string; email: string };
  version?: string;
  /** Verschachtelt, um Punkt-Pfade zu prüfen („attributes.environment“). */
  attributes: { environment?: string };
}

export function demoRestCmdb(): { items: MockRestItem[]; relations: Array<{ source: string; target: string; type: string }> } {
  return {
    items: [
      { id: "app-1", name: "SAP ERP", type: "Application", description: "Zentrales ERP", status: "active", owner: { name: "Anna Becker", email: "anna@example.com" }, version: "S/4HANA 2023", attributes: {} },
      { id: "app-2", name: "Webshop", type: "Application", description: "Onlineshop", status: "active", owner: { name: "Jonas Weber", email: "jonas@example.com" }, version: "5.2", attributes: {} },
      { id: "srv-1", name: "srv-erp-01", type: "server", status: "active", attributes: { environment: "Production" } },
      { id: "srv-2", name: "srv-web-01", type: "Server", status: "active", attributes: { environment: "Production" } },
      { id: "srv-3", name: "srv-alt-07", type: "Server", status: "retired", attributes: { environment: "Test" } },
      { id: "net-1", name: "core-switch", type: "Switch", status: "active", attributes: {} }
    ],
    relations: [
      { source: "app-1", target: "srv-1", type: "depends_on" },
      { source: "app-2", target: "app-1", type: "depends_on" },
      { source: "app-2", target: "srv-2", type: "depends_on" },
      { source: "srv-1", target: "net-1", type: "connected_to" }
    ]
  };
}

export interface MockRestCmdb {
  url: string;
  data: ReturnType<typeof demoRestCmdb>;
  requests: Array<{ path: string; authorization: string }>;
  close(): Promise<void>;
}

export function startMockRestCmdb(options: { port?: number; host?: string } = {}): Promise<MockRestCmdb> {
  const data = demoRestCmdb();
  const requests: MockRestCmdb["requests"] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://mock");
    const authorization = String(req.headers.authorization ?? req.headers["x-api-key"] ?? "");
    requests.push({ path: `${url.pathname}${url.search}`, authorization });
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const basic = `Basic ${Buffer.from(`${MOCK_REST.user}:${MOCK_REST.password}`).toString("base64")}`;
    const ok = req.headers.authorization === `Bearer ${MOCK_REST.token}` || req.headers["x-api-key"] === MOCK_REST.token || req.headers.authorization === basic;
    if (!ok) return send(401, { error: "unauthorized" });
    if (req.method !== "GET") return send(405, { error: "read only" });
    if (url.pathname === "/api/redirect") {
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
      return;
    }
    if (url.pathname === "/api/cis") {
      const status = url.searchParams.get("status");
      const all = data.items.filter((item) => !status || item.status === status);
      const page = Math.max(1, Number(url.searchParams.get("page") ?? "1") || 1);
      const slice = all.slice((page - 1) * 2, page * 2);
      const next = page * 2 < all.length ? `/api/cis?page=${page + 1}${status ? `&status=${encodeURIComponent(status)}` : ""}` : null;
      return send(200, { data: slice, links: { next }, meta: { total: all.length } });
    }
    if (url.pathname === "/api/relations") return send(200, { data: data.relations });
    if (url.pathname === "/api/plain") return send(200, data.items);
    return send(404, { error: "not found" });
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
if (invoked.endsWith("mockRestCmdb.js") || invoked.endsWith("mockRestCmdb.ts")) {
  void startMockRestCmdb({ port: Number(process.argv[2] ?? 4997), host: "0.0.0.0" }).then((mock) => {
    console.log(`Mock-REST-CMDB läuft auf ${mock.url} (Authorization: Bearer ${MOCK_REST.token})`);
  });
}
