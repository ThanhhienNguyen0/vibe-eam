import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import type { FetchLike } from "./provider.js";

/**
 * Abruf für frei eingetragene Adressen (#157, „Andere CMDB“). Schutz gegen SSRF:
 * - nur HTTPS,
 * - keine Ziele im internen Netz: Loopback, private, Link-Local (inkl. Cloud-Metadaten 169.254.169.254),
 *   CGNAT, Multicast, reservierte Bereiche – geprüft NACH der DNS-Auflösung beim Verbindungsaufbau,
 *   damit auch DNS-Rebinding nicht hilft,
 * - keine Weiterleitungen (3xx wird als Antwort zurückgegeben, nicht verfolgt).
 * Ausnahmen (Tests, CMDB im eigenen Netz) nur ausdrücklich per Umgebungsvariable mit vollständigem Ursprung.
 */
export const REST_ALLOWED_ORIGINS_VARIABLE = "REST_CMDB_ALLOWED_ORIGINS";

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]
] as const) blocked.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23], ["2001:db8::", 32],
  ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]
] as const) blocked.addSubnet(network, prefix, "ipv6");

/** Liegt die IP-Adresse in einem Bereich, den der Server nicht ansprechen darf? */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, "ipv4");
  if (family !== 6) return true;
  const lower = address.toLowerCase();
  // IPv4 in IPv6 (::ffff:127.0.0.1 bzw. ::ffff:7f00:1) wie IPv4 behandeln.
  const mapped = /^::ffff:(?:0:)?(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return blocked.check(mapped[1], "ipv4");
  const mappedHex = /^::ffff:(?:0:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (mappedHex) {
    const high = parseInt(mappedHex[1], 16);
    const low = parseInt(mappedHex[2], 16);
    return blocked.check(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`, "ipv4");
  }
  return blocked.check(address, "ipv6");
}

export function allowedOrigins(environment: NodeJS.ProcessEnv): string[] {
  return (environment[REST_ALLOWED_ORIGINS_VARIABLE] ?? "").split(",").map((item) => item.trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean);
}

export class BlockedAddressError extends Error {
  constructor(message = "Die Adresse zeigt ins interne Netz und ist gesperrt.") {
    super(message);
    this.name = "BlockedAddressError";
  }
}

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** DNS-Auflösung, die gesperrte Ziele verweigert – wird beim Verbindungsaufbau aufgerufen. */
function guardedLookup(hostname: string, options: LookupOptions, callback: LookupCallback): void {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, []);
    const list = addresses as LookupAddress[];
    if (list.length === 0 || list.some((entry) => isBlockedAddress(entry.address))) {
      return callback(Object.assign(new BlockedAddressError(), { code: "EBLOCKED" }), []);
    }
    if (options.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

/** fetch-ähnlicher Abruf mit SSRF-Schutz; Antworten über `maxBytes` werden abgebrochen. */
export function createGuardedFetch(environment: NodeJS.ProcessEnv = process.env, maxBytes = 10 * 1024 * 1024): FetchLike {
  return (input, init) => new Promise<Response>((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      reject(new TypeError("Ungültige Adresse."));
      return;
    }
    const exempt = allowedOrigins(environment).includes(url.origin.toLowerCase());
    if (!exempt) {
      if (url.protocol !== "https:") return reject(new BlockedAddressError("Die Verbindung muss HTTPS verwenden."));
      const literal = url.hostname.replace(/^\[|\]$/g, "");
      if (isIP(literal) && isBlockedAddress(literal)) return reject(new BlockedAddressError());
    } else if (url.protocol !== "https:" && url.protocol !== "http:") {
      return reject(new BlockedAddressError("Nur HTTP(S) ist erlaubt."));
    }
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => { headers[key] = value; });
    const body = typeof init.body === "string" ? init.body : undefined;
    const transport = url.protocol === "https:" ? https : http;
    const request = transport.request(url, {
      method: init.method ?? "GET",
      headers,
      // Kein Keep-Alive-Pool: jede Verbindung wird neu aufgelöst und geprüft.
      agent: false,
      ...(exempt ? {} : { lookup: guardedLookup as unknown as typeof dnsLookup })
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          request.destroy(new RangeError("Antwort zu groß."));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(response.headers)) {
          if (typeof value === "string") responseHeaders.set(key, value);
          else if (Array.isArray(value)) responseHeaders.set(key, value.join(", "));
        }
        const status = response.statusCode ?? 502;
        // Weiterleitungen werden nicht verfolgt (wie fetch mit redirect: "manual").
        const nullBody = status === 204 || status === 304 || (status >= 100 && status < 200);
        resolve(new Response(nullBody ? null : Buffer.concat(chunks), { status, headers: responseHeaders }));
      });
      response.on("error", reject);
    });
    request.on("error", reject);
    const signal = init.signal;
    if (signal) {
      if (signal.aborted) {
        request.destroy(signal.reason instanceof Error ? signal.reason : new Error("Abgebrochen"));
        return;
      }
      signal.addEventListener("abort", () => request.destroy(signal.reason instanceof Error ? signal.reason : new Error("Abgebrochen")), { once: true });
    }
    if (body !== undefined) request.write(body);
    request.end();
  });
}
