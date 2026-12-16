import { createServer, type Server } from "node:http";

/**
 * Nachgebautes Jira Service Management Assets (Cloud) für Tests und Vorführungen (#157). Kennt nur, was die
 * Schnittstelle nutzt: Basic Auth (E-Mail + API-Token), Workspace-Ermittlung, Objektschemata, AQL-Suche mit
 * objectTypeAndChildren(…) und einfachen Attributbedingungen, Seiten, Attributnamen je Objekttyp.
 * Wie die echte API liefert die Suche nur Attribut-IDs – Namen gibt es über /objecttype/{id}/attributes.
 * Start als eigener Prozess: npx tsx src/integrations/jira/mockJiraAssets.ts [port]
 */
export const MOCK_JIRA = { email: "eam@example.com", token: "jira-token-123", workspaceId: "ws-mock-0001" };

interface MockType { id: string; name: string; parent?: string; attributes: Array<{ id: string; name: string }> }
export interface MockObject {
  id: string;
  label: string;
  typeId: string;
  /** Attributname → Werte (Text) oder Referenz auf ein anderes Objekt. */
  values: Record<string, Array<{ text: string } | { ref: string }>>;
}

const COMMON = [{ id: "1", name: "Name" }, { id: "2", name: "Description" }, { id: "3", name: "Owner" }, { id: "4", name: "Status" }];

export function demoAssets(): { types: MockType[]; objects: MockObject[] } {
  const types: MockType[] = [
    { id: "10", name: "Application", attributes: [...COMMON, { id: "11", name: "Version" }, { id: "12", name: "Depends on" }, { id: "13", name: "Runs on" }] },
    { id: "20", name: "Server", attributes: [...COMMON, { id: "21", name: "Operating System" }, { id: "22", name: "Environment" }] },
    { id: "21", name: "Linux Server", parent: "20", attributes: [...COMMON, { id: "21", name: "Operating System" }, { id: "22", name: "Environment" }] },
    { id: "30", name: "Database", attributes: [...COMMON, { id: "13", name: "Runs on" }] }
  ];
  const text = (value: string) => [{ text: value }];
  const ref = (...ids: string[]) => ids.map((id) => ({ ref: id }));
  const objects: MockObject[] = [
    { id: "101", label: "SAP ERP", typeId: "10", values: { Description: text("Zentrales ERP"), Owner: text("Anna Becker"), Version: text("S/4HANA 2023"), Status: text("Aktiv"), "Depends on": ref("301"), "Runs on": ref("201") } },
    { id: "102", label: "Webshop", typeId: "10", values: { Description: text("Onlineshop"), Owner: text("Jonas Weber"), Version: text("5.2"), Status: text("Aktiv"), "Depends on": ref("101"), "Runs on": ref("202") } },
    { id: "201", label: "srv-erp-01", typeId: "21", values: { "Operating System": text("RHEL 9"), Environment: text("Production"), Status: text("Aktiv") } },
    { id: "202", label: "srv-web-01", typeId: "20", values: { "Operating System": text("Windows Server 2022"), Environment: text("Production"), Status: text("Aktiv") } },
    { id: "203", label: "srv-alt-07", typeId: "21", values: { "Operating System": text("SLES 12"), Environment: text("Test"), Status: text("Ausgemustert") } },
    { id: "301", label: "ERP-DB", typeId: "30", values: { Description: text("Produktive ERP-Datenbank"), Status: text("Aktiv"), "Runs on": ref("201") } }
  ];
  return { types, objects };
}

export interface MockJiraAssets {
  url: string;
  data: ReturnType<typeof demoAssets>;
  requests: string[];
  close(): Promise<void>;
}

/** Sehr kleine AQL: objectType IN objectTypeAndChildren("X") [AND (Attr = "Wert" | Attr != "Wert")]. */
function evaluate(aql: string, data: ReturnType<typeof demoAssets>): MockObject[] | string {
  const typeMatch = /^objectType IN objectTypeAndChildren\("((?:[^"\\]|\\.)*)"\)(?: AND \((.*)\))?$/.exec(aql.trim());
  if (!typeMatch) return "AQL nicht unterstützt";
  const typeName = typeMatch[1].replace(/\\(.)/g, "$1");
  const root = data.types.find((type) => type.name === typeName);
  if (!root) return `Objekttyp ${typeName} existiert nicht`;
  const typeIds = new Set([root.id]);
  for (let grew = true; grew;) {
    grew = false;
    for (const type of data.types) if (type.parent && typeIds.has(type.parent) && !typeIds.has(type.id)) { typeIds.add(type.id); grew = true; }
  }
  let objects = data.objects.filter((object) => typeIds.has(object.typeId));
  if (typeMatch[2]) {
    const condition = /^"?([^"=!]+?)"?\s*(=|!=)\s*"([^"]*)"$/.exec(typeMatch[2].trim());
    if (!condition) return "Filter nicht unterstützt";
    const [, attribute, operator, expected] = condition;
    objects = objects.filter((object) => {
      const actual = (object.values[attribute] ?? []).map((value) => ("text" in value ? value.text : value.ref)).join(", ");
      return operator === "=" ? actual === expected : actual !== expected;
    });
  }
  return objects;
}

export function startMockJiraAssets(options: { port?: number; host?: string } = {}): Promise<MockJiraAssets> {
  const data = demoAssets();
  const requests: string[] = [];
  const base = `/jsm/assets/workspace/${MOCK_JIRA.workspaceId}/v1`;
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://mock");
    requests.push(`${req.method} ${url.pathname}${url.search}`);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const expected = `Basic ${Buffer.from(`${MOCK_JIRA.email}:${MOCK_JIRA.token}`).toString("base64")}`;
    if (req.headers.authorization !== expected) return send(401, { errorMessages: ["Client must be authenticated to access this resource."] });
    const typeById = new Map(data.types.map((type) => [type.id, type]));

    if (req.method === "GET" && url.pathname === "/rest/servicedeskapi/assets/workspace") {
      return send(200, { size: 1, start: 0, limit: 50, isLastPage: true, values: [{ workspaceId: MOCK_JIRA.workspaceId }] });
    }
    if (req.method === "GET" && url.pathname === `${base}/objectschema/list`) {
      return send(200, { startAt: 0, maxResults: 25, total: 1, isLast: true, values: [{ id: "1", name: "IT", objectSchemaKey: "IT" }] });
    }
    const attributesMatch = new RegExp(`^${base}/objecttype/(\\d+)/attributes$`).exec(url.pathname);
    if (req.method === "GET" && attributesMatch) {
      const type = typeById.get(attributesMatch[1]);
      return type ? send(200, type.attributes.map((attribute) => ({ id: attribute.id, name: attribute.name }))) : send(404, { errorMessages: ["Not found"] });
    }
    if (req.method === "POST" && url.pathname === `${base}/object/aql`) {
      let raw = "";
      req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
      req.on("end", () => {
        let qlQuery: string;
        try {
          qlQuery = String((JSON.parse(raw) as { qlQuery?: unknown }).qlQuery ?? "");
        } catch {
          return send(400, { errorMessages: ["Ungültiger JSON-Body"] });
        }
        const result = evaluate(qlQuery, data);
        if (typeof result === "string") return send(400, { errorMessages: [result] });
        const startAt = Number(url.searchParams.get("startAt") ?? 0);
        // Wie bei Atlassian kann der Server weniger liefern als angefragt – hier höchstens 2 je Seite.
        const maxResults = Math.min(Number(url.searchParams.get("maxResults") ?? 25), 2);
        const page = result.slice(startAt, startAt + maxResults);
        send(200, {
          startAt,
          maxResults,
          total: result.length,
          isLast: startAt + page.length >= result.length,
          values: page.map((object) => {
            const type = typeById.get(object.typeId)!;
            return {
              id: object.id,
              label: object.label,
              objectKey: `IT-${object.id}`,
              objectType: { id: type.id, name: type.name },
              attributes: [
                { objectTypeAttributeId: "1", objectAttributeValues: [{ value: object.label, displayValue: object.label }] },
                ...Object.entries(object.values).map(([name, values]) => ({
                  objectTypeAttributeId: type.attributes.find((attribute) => attribute.name === name)?.id ?? "0",
                  objectAttributeValues: values.map((value) => ("text" in value
                    ? { value: value.text, displayValue: value.text }
                    : { referencedType: true, referencedObject: { id: value.ref, label: data.objects.find((item) => item.id === value.ref)?.label ?? "" } }))
                }))
              ]
            };
          })
        });
      });
      return;
    }
    send(404, { errorMessages: ["Not found"] });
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
if (invoked.endsWith("mockJiraAssets.js") || invoked.endsWith("mockJiraAssets.ts")) {
  void startMockJiraAssets({ port: Number(process.argv[2] ?? 4998), host: "0.0.0.0" }).then((mock) => {
    console.log(`Mock-Jira-Assets läuft auf ${mock.url} (E-Mail ${MOCK_JIRA.email} / API-Token ${MOCK_JIRA.token})`);
  });
}
