# ServiceNow-CMDB-Schnittstelle (#157)

## Wozu?

Die CMDB in ServiceNow ist die führende Quelle für den technischen Bestand: Anwendungen, Server, Datenbanken und ihre Abhängigkeiten. Das EAM ergänzt die fachliche Sicht (Capabilities, Prozesse, Verantwortliche, Bewertungen). Ohne Schnittstelle müsste derselbe Bestand doppelt gepflegt werden und würde auseinanderlaufen.

## Was die Schnittstelle tut

- **Nur lesend: ServiceNow → EAM.** In ServiceNow wird nichts verändert. Es gibt nur GET-Anfragen auf die Table API.
- **Gleiche Regeln wie beim Excel/CSV-Import.** Erst kommt eine Vorschau, dann die bewusste Übernahme. Es gelten die Metamodellprüfung und die Rechte je Typ, und jede Übernahme landet im Protokoll.
- **Abgleich über die `sys_id`.** Jedes CI bekommt die Externe ID `servicenow:<sys_id>`, jede Beziehung `servicenow:rel:<sys_id>`. Ein in ServiceNow umbenanntes CI wird deshalb aktualisiert und nicht doppelt angelegt.
- **Was überschrieben wird:**
  - Bei Komponenten aus ServiceNow: Name, Typ und Beschreibung.
  - Bei Verbindungen: Typ, Quelle und Ziel.
  - Eigene Eigenschaften, Diagramme und Kataloge im EAM bleiben unverändert.
  - Das Detail-Panel zeigt den Hinweis „ServiceNow“.
- **Entfernen nur auf Wunsch.** Die Vorschau listet unter „Nicht mehr in ServiceNow“ übernommene Elemente, die nicht mehr im Abgleichsumfang liegen (gelöscht, ausgefiltert oder Klasse nicht mehr zugeordnet).
  - Entfernt werden sie nur, wenn man das Häkchen setzt.
  - Angehängte Verbindungen (auch selbst angelegte) und Diagramm-Einträge verschwinden dann mit.
  - Nötig ist das volle Löschrecht am Typ; „Eigene löschen“ reicht nicht, weil der Abgleich die Elemente angelegt hat.
  - Zum Schutz vor Massenlöschen ist Entfernen gesperrt, wenn eine Obergrenze erreicht wurde oder ServiceNow gar keine CIs geliefert hat (z. B. Tippfehler im Filter).
- **Täglicher automatischer Abgleich (optional).** Läuft einmal pro Tag im Backend. Er übernimmt nur gültige Einträge und entfernt nie etwas. Im Protokoll steht er als „ServiceNow-Abgleich (automatisch)“. Schlägt er fehl, zeigt die Seite *Integrationen* den Grund; nach einer Stunde wird es erneut versucht.
- **Übernahme nur mit unverändertem Stand.** Die Vorschau liefert einen Fingerabdruck der gelesenen Daten. Hat sich zwischen Vorschau und Übernahme etwas in ServiceNow oder im Modell geändert, lehnt der Server mit 409 ab. Dann bitte die Vorschau neu laden.

## Einrichtung

### 1. In ServiceNow (einmalig)

1. Zum Ausprobieren eine kostenlose Entwickler-Instanz (PDI) unter developer.servicenow.com anlegen. Die Adresse lautet dann `https://devNNNNN.service-now.com`.
2. Einen eigenen Benutzer für die Schnittstelle anlegen, z. B. `eam.integration`:
   - Unter *Web service access only* einen Haken setzen.
   - Nur Leserechte vergeben, z. B. die Rolle `cmdb_read`.
   - Kein Admin-Konto verwenden.
3. Entwickler-Instanzen schlafen nach einiger Zeit ein. Dann liefert ServiceNow HTML statt JSON, und das EAM meldet das verständlich. Die Instanz im Developer-Portal wieder aufwecken.

### 2. Im EAM

1. Als Admin unter **Integrationen** die Anmeldeart wählen und **Verbindung testen** klicken:
   - **Benutzer & Passwort:** Adresse, Benutzer und Passwort eintragen.
   - **OAuth (Client Credentials):** In ServiceNow unter *System OAuth → Application Registry* einen OAuth-Client anlegen und ihm einen Benutzer mit Leserechten zuordnen. Die Systemeigenschaft `glide.oauth.inbound.client.credential.grant_type.enabled` muss auf `true` stehen. Im EAM Client-ID und Client-Secret eintragen.
2. **Zuordnung** prüfen:
   - Welche CI-Klasse (Tabelle) wird zu welchem Komponententyp?
   - Welcher Beziehungstyp wird zu welchem Verbindungstyp?
   - Unterklassen sind automatisch enthalten: `cmdb_ci_server` liefert auch Linux- und Windows-Server. Die genaueste Zuordnung gewinnt.
3. Optional einen **Filter** als Encoded Query setzen, z. B. `operational_status=1` (nur CIs im Betrieb).
4. Optional die **Obergrenze** anpassen: Standard 1000, höchstens 5000 CIs. Für Beziehungen gilt eine feste Grenze von 10 000.
5. Optional **Täglich automatisch abgleichen** einschalten.
6. **Einstellungen speichern** und anschließend **Vorschau laden** und **Übernehmen** klicken.

Den Abgleich darf jede Person mit dem Recht „Excel/CSV-Import ausführen“ starten, also z. B. auch Architekten. Zugang und Zuordnung ändern darf nur, wer „Integrationen verwalten“ hat (Admin oder eine eigene Rolle mit diesem Recht).

### Standard-Zuordnung (passend zum Standard-Metamodell)

| ServiceNow | EAM |
|---|---|
| `cmdb_ci_business_app`, `cmdb_ci_appl` | Application |
| `cmdb_ci_server`, `cmdb_ci_db_instance` | Technology Node |
| `Depends on::Used by`, `Runs on::Runs`, `Hosted on::Hosts` | depends_on |

Beziehungen, die das Metamodell nicht erlaubt, erscheinen in der Vorschau als Fehler. Sie lassen sich bewusst überspringen.

## Sicherheit

- **Passwort bzw. Client-Secret:**
  - Wird verschlüsselt gespeichert (AES-256-GCM) und nie an den Browser zurückgegeben.
  - Steht nie im Protokoll; dort steht nur „Passwort geändert: ja/nein“.
  - Der Schlüssel kommt aus `INTEGRATION_SECRET_KEY` (mindestens 16 Zeichen), sonst aus `JWT_SECRET`. Wird einer davon geändert, muss das Passwort im EAM neu eingegeben werden.
- **Nur echte ServiceNow-Adressen:**
  - Erlaubt ist nur `https://<name>.service-now.com`: ohne Pfad, ohne eigenen Port und ohne Weiterleitungen.
  - So kann der Server nicht als Sprungbrett ins interne Netz missbraucht werden (SSRF).
  - Weitere Adressen (Tests, eigener Proxy) nur ausdrücklich über `SERVICENOW_ALLOWED_ORIGINS`, kommagetrennt.
- **Gespeichertes Geheimnis nur ans gespeicherte Ziel:** Werden Adresse, Anmeldeart oder Benutzer/Client-ID geändert, muss es neu eingegeben werden.
- **Automatischer Abgleich mit Minimalrechten:** Er läuft ohne Person, darf nur Komponenten und Verbindungen anlegen und ändern und nichts löschen.
- **Grenzen:** 15 Sekunden Zeitlimit je Anfrage und höchstens 10 MB je Antwort, dazu die Mengenobergrenzen oben.

## Lokal testen ohne ServiceNow

Ein nachgebauter ServiceNow-Server liegt bei:

```bash
cd backend
npx tsx src/integrations/servicenow/mockServiceNow.ts 4999
# Benutzer eam.integration / Passwort geheim-123
# OAuth: Client-ID eam-client / Client-Secret client-geheim-456

# Docker-Backend darf den Mock erreichen:
SERVICENOW_ALLOWED_ORIGINS=http://host.docker.internal:4999 docker compose up -d --build
```

Im EAM dann als Adresse `http://host.docker.internal:4999` eintragen. Der Mock enthält:

- 7 CIs (Anwendungen, Server, Datenbank; ein Server ist ausgemustert)
- 7 Beziehungen

Automatische Tests:

- `backend/src/integrations/servicenow/servicenow.test.ts`: Adressprüfung, Verschlüsselung, Client, Zuordnung
- `backend/src/integrations/integration.database.test.ts`: Rechte, Speicherung, Vorschau, Übernahme, Konflikte; gegen PostgreSQL

## API

| Methode | Pfad | Recht |
|---|---|---|
| GET | `/api/integrations/servicenow` | angemeldet (ohne Passwort; Benutzername nur für Verwaltende) |
| PUT | `/api/integrations/servicenow` | `integration:manage`, mit `version` (optimistische Sperre) |
| POST | `/api/integrations/servicenow/test` | `integration:manage` |
| POST | `/api/integrations/servicenow/preview` | `import:run` |
| POST | `/api/integrations/servicenow/commit?expectedRevision=…&sourceHash=…[&skipInvalid=true][&removeMissing=true]` | `import:run`; Entfernen zusätzlich Löschrecht am Typ |

## Bewusst nicht enthalten: Zurückschreiben nach ServiceNow

Das EAM schreibt nicht ins CMDB. Das CMDB ist die führende Quelle für den technischen Bestand: Discovery, Service Mapping und der Betrieb pflegen es. Schriebe das EAM zurück, gäbe es zwei Quellen, die sich gegenseitig überschreiben. Fachliche Informationen (Capabilities, Bewertungen, Verantwortliche) gehören ins EAM. Sollen sie in ServiceNow sichtbar werden, ist ein eigener, klar abgegrenzter Export (z. B. in ein eigenes Feld oder per APM-Modul) der sauberere Weg.
