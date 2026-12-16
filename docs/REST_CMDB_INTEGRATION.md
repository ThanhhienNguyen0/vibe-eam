# Andere CMDB per REST/JSON (#157)

Für jede CMDB ohne eigenen Adapter, solange sie ihre Einträge als JSON über HTTP(S) ausliefert, z. B. iTop, i-doit, Device42, Snipe-IT oder ein eigener Export. Unter *CMDB Integration* → **Andere**.

Es gilt dieselbe Grundlage wie bei [ServiceNow](SERVICENOW_INTEGRATION.md) und [Jira Assets](JIRA_ASSETS_INTEGRATION.md): Vorschau, bewusste Übernahme, Metamodellprüfung, Rechte je Typ, optionales Entfernen, Feld-Zuordnung, Schreibschutz, Verlauf und täglicher Abgleich. Die Schnittstelle liest nur (GET).

## Einrichtung

1. **Basisadresse**, z. B. `https://cmdb.firma.de/api`. Ein Pfad ist erlaubt, `?…` und `#…` nicht.
2. **Anmeldung:**
   - *API-Schlüssel (Header):* Header-Name (z. B. `Authorization` oder `X-API-Key`) und Schlüssel. Bei `Authorization` wird `Bearer` vorangestellt, wenn der Schlüssel kein Leerzeichen enthält.
   - *Benutzer & Passwort:* Basic-Auth.
3. **Datenquelle: Einträge.** Pfade hängen an die Basisadresse an. Felder sind Punkt-Pfade im JSON (`attributes.owner.name`, `items.0.id`).

   | Feld | Beispiel | Bedeutung |
   |---|---|---|
   | Pfad der Einträge | `/cis?limit=100` | GET-Abfrage der Liste |
   | Liste im JSON | `data` | Wo die Liste steht; leer = die Antwort ist selbst die Liste |
   | Feld: ID | `id` | Stabile Kennung, wird zur Externen ID `rest-cmdb:<id>` |
   | Feld: Name | `name` | |
   | Feld: Klasse | `type` | Wert, der in der Zuordnung einem Komponententyp zugeordnet wird (Groß-/Kleinschreibung egal) |
   | Feld: Beschreibung | `description` | optional |
   | Feld: nächste Seite | `links.next` | optional; Adresse der nächsten Seite (absolut oder relativ) |

4. **Datenquelle: Beziehungen (optional).** Eigener Pfad, Liste, Felder für Quelle (ID), Ziel (ID) und Typ. Übernommen werden nur Beziehungen, deren Typ zugeordnet ist und deren beide Enden im Abgleich sind.
5. **Zuordnung:** Klassen → Komponententypen, Beziehungstypen → Verbindungstypen, Felder (Punkt-Pfade) → Eigenschaften. Ist ein Feld ein Objekt, wird `name`, `displayName`, `display_value`, `label`, `title` oder `value` übernommen. Listen werden kommagetrennt.
6. **Zusätzliche Abfrageparameter** (optional), z. B. `status=active`, werden an die erste Abfrage der Einträge angehängt.

„Verbindung testen“ ruft die erste Seite ab und prüft, ob die Liste und die Felder ID, Name und Klasse vorhanden sind.

### Beispiel einer passenden Antwort

```json
{
  "data": [
    { "id": "app-1", "name": "SAP ERP", "type": "Application", "owner": { "name": "Anna Becker" }, "attributes": { "environment": "Production" } }
  ],
  "links": { "next": "/api/cis?page=2" }
}
```

## Sicherheit

Weil die Adresse frei ist, gelten strengere Regeln als bei den Cloud-Systemen:

- **Nur HTTPS.**
- **Kein internes Netz (SSRF-Schutz):** Gesperrt sind Loopback, private Netze (10/8, 172.16/12, 192.168/16, fc00::/7), Link-Local inkl. Cloud-Metadaten (169.254.169.254, fe80::/10), CGNAT, Multicast und reservierte Bereiche, auch als IPv4-in-IPv6. Geprüft wird **nach der DNS-Auflösung beim Verbindungsaufbau** (eigener Lookup, ohne Verbindungs-Pool). So hilft auch ein Hostname nicht, der auf eine interne Adresse zeigt (DNS-Rebinding). `localhost`, `*.local`, `*.internal` und Namen ohne Punkt werden schon bei der Eingabe abgelehnt.
- **Keine Weiterleitungen.** Eine 3xx-Antwort wird als Fehler gemeldet, nicht verfolgt.
- **Folgeseiten nur auf derselben Adresse** (gleicher Ursprung, unterhalb des Basispfads).
- **Header:** Nur einfache Namen; `Host`, `Cookie`, `Content-Length` usw. sind gesperrt.
- **Grenzen:** 15 s je Anfrage, 10 MB je Antwort, höchstens 500 Seiten, Obergrenze an Einträgen je Abgleich. Wird nicht alles gelesen, wird nichts entfernt.
- Schlüssel bzw. Passwort liegen verschlüsselt auf dem Server, wie bei den anderen Systemen.

**CMDB im eigenen Netz:** Der Betrieb gibt sie ausdrücklich frei, mit vollständigem Ursprung (kommagetrennt):

```bash
REST_CMDB_ALLOWED_ORIGINS=https://cmdb.intern.firma.de:8443
```

Für freigegebene Ursprünge entfallen die Netz- und HTTPS-Prüfung. Weiterleitungen werden weiterhin nicht verfolgt, und Folgeseiten bleiben auf dieser Adresse.

## Grenzen

- Eine „andere“ CMDB je Firma.
- Beziehungen nur über einen eigenen Endpunkt, nicht als Verweise innerhalb der Einträge.
- Seiten nur über einen Link im JSON (kein Offset- oder Cursor-Header).
- Kein Link „In … öffnen“ im Detail-Panel, weil die Adresse eines Einzeleintrags unbekannt ist.

## Lokal testen

```bash
cd backend
npx tsx src/integrations/rest/mockRestCmdb.ts 4997
# Header Authorization, Schlüssel rest-token-789

SERVICENOW_ALLOWED_ORIGINS=http://host.docker.internal:4999 \
JIRA_ALLOWED_ORIGINS=http://host.docker.internal:4998 \
REST_CMDB_ALLOWED_ORIGINS=http://host.docker.internal:4997 docker compose up -d --build
```

Basisadresse `http://host.docker.internal:4997`. Die Standardwerte der Datenquelle passen zum Mock. Für die Umgebung das Feld `attributes.environment` zuordnen.

Automatische Tests: `backend/src/integrations/rest/rest.test.ts` (Adressprüfung, gesperrte Netze, DNS-Prüfung, Pfade, Header, Client gegen Mock) und der REST-Fall in `backend/src/integrations/integration.database.test.ts`.
