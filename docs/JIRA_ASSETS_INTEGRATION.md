# Jira-Service-Management-Assets-Schnittstelle (#157)

Assets (früher Insight) ist die CMDB in Jira Service Management. Die Anbindung nutzt dieselbe Grundlage wie die [ServiceNow-Schnittstelle](SERVICENOW_INTEGRATION.md): Vorschau, bewusste Übernahme, Metamodellprüfung, Rechte je Typ, optionales Entfernen, Feld-Zuordnung, Schreibschutz, Verlauf und täglicher Abgleich. Hier stehen nur die Unterschiede.

## Was anders ist als bei ServiceNow

| | ServiceNow | Jira Assets |
|---|---|---|
| Adresse | `https://<name>.service-now.com` | `https://<name>.atlassian.net` (Jira Cloud) |
| Anmeldung | Benutzer + Passwort oder OAuth | E-Mail-Adresse + API-Token (Basic) |
| Zuordnung „Klasse“ | CI-Tabelle, z. B. `cmdb_ci_server` | Objekttyp, z. B. `Server` (inkl. Untertypen) |
| Beziehungen | Tabelle `cmdb_rel_ci`, Typ „Depends on::Used by“ | Referenz-Attribute am Objekt, z. B. „Depends on“ |
| Felder | Spaltenname, z. B. `owned_by` | Attributname, z. B. `Owner` |
| Filter | Encoded Query | AQL, wird mit `AND` angehängt |
| Externe ID | `servicenow:<sys_id>` | `jira-assets:<objectId>`, Beziehungen `jira-assets:rel:<von>-<attribut>-<nach>` |

Beziehungen werden nur übernommen, wenn beide Enden im Abgleich enthalten sind.

## Einrichtung

1. **In Atlassian:** Ein Konto mit Leserechten auf die gewünschten Objektschemata. Unter id.atlassian.com → Sicherheit → „API-Token erstellen“.
2. **Im EAM:** *CMDB Integration* → oben auf **Jira Assets** umschalten → Adresse der Jira-Seite, E-Mail-Adresse und API-Token eintragen → „Verbindung testen“ → Zuordnung prüfen → speichern → Vorschau → übernehmen.

Die Workspace-ID wird automatisch über `GET /rest/servicedeskapi/assets/workspace` ermittelt.

### Standard-Zuordnung

| Assets | EAM |
|---|---|
| Objekttyp `Application` | Application |
| Objekttyp `Server` | Technology Node |
| Referenz „Depends on“, „Runs on“ | depends_on |
| Attribute Owner, Version, Environment, Operating System | owner, version, environment, platform |

Name und Beschreibung kommen aus dem Objektnamen (Label) und dem Attribut „Description“ bzw. „Beschreibung“.

## Sicherheit

Wie bei ServiceNow: Der API-Token wird verschlüsselt gespeichert und nie zurückgegeben. Erlaubt sind nur `*.atlassian.net`-Adressen (SSRF-Schutz). Weitere Adressen (Tests, Proxy) nur über `JIRA_ALLOWED_ORIGINS`, kommagetrennt. Der Schreibschutz meldet `409 MANAGED_BY_SOURCE_SYSTEM` mit `source: "jira-assets"`.

## Stand der Erprobung – bitte lesen

Getestet ist die Anbindung **nur gegen einen nachgebauten Assets-Server** (Unit-, Datenbank- und Browsertests), nicht gegen eine echte Jira-Seite. Nach der Atlassian-Dokumentation erstellt, aber noch nicht an einer echten Instanz bestätigt:

- **API-Adresse und Anmeldung:** Wir rufen `https://api.atlassian.com/jsm/assets/workspace/<id>/v1/…` mit Basic-Auth (E-Mail + API-Token) auf. Die offizielle Doku zeigt auch die Form `https://api.atlassian.com/ex/jira/<cloudId>/jsm/assets/…` (für OAuth). Falls die erste Form abgelehnt wird, ist hier anzupassen.
- **Suche:** `POST /object/aql` mit `{ "qlQuery": "…" }` und Seiten über `startAt`/`maxResults`. Das Antwortformat (`values`, `isLast`, `total`) ist aus Community-Beispielen übernommen.
- **Link „In Jira Assets öffnen“:** `https://<name>.atlassian.net/jira/servicedesk/assets/object/<id>`. Das ist das Format der Oberfläche, nicht offiziell dokumentiert.

Für einen echten Test braucht es eine Jira-Cloud-Seite mit Jira Service Management und einen API-Token.

## Lokal testen ohne Jira

```bash
cd backend
npx tsx src/integrations/jira/mockJiraAssets.ts 4998
# E-Mail eam@example.com / API-Token jira-token-123

SERVICENOW_ALLOWED_ORIGINS=http://host.docker.internal:4999 \
JIRA_ALLOWED_ORIGINS=http://host.docker.internal:4998 docker compose up -d --build
```

Im EAM als Adresse `http://host.docker.internal:4998` eintragen. Der Mock enthält 6 Objekte (Anwendungen, Server mit Untertyp „Linux Server“, eine Datenbank) mit Referenzen und liefert höchstens 2 Treffer je Seite, damit die Seitenabfrage mitgetestet wird.

Automatische Tests: `backend/src/integrations/jira/jiraAssets.test.ts` und der Jira-Fall in `backend/src/integrations/integration.database.test.ts`.
