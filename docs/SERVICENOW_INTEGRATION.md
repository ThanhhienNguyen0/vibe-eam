# ServiceNow-CMDB-Schnittstelle (#157)

> Die Schnittstelle ist allgemein gebaut: Vorschau, Übernahme, Entfernen, Feld-Zuordnung, Schreibschutz, Verlauf und automatischer Abgleich gelten für jedes angebundene System. Außerdem angebunden: **Jira Service Management Assets** ([JIRA_ASSETS_INTEGRATION.md](JIRA_ASSETS_INTEGRATION.md)) und **jede andere CMDB per REST/JSON** ([REST_CMDB_INTEGRATION.md](REST_CMDB_INTEGRATION.md)). Unter *CMDB Integration* schaltet man oben zwischen den Systemen um.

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
- **Täglicher automatischer Abgleich (optional).** Läuft einmal pro Tag im Backend. Er übernimmt nur gültige Einträge und entfernt nie etwas. Im Protokoll steht er als „ServiceNow-Abgleich (automatisch)“. Schlägt er fehl, zeigt die Seite *CMDB Integration* den Grund; nach einer Stunde wird es erneut versucht.
- **Übernahme nur mit unverändertem Stand.** Die Vorschau liefert einen Fingerabdruck der gelesenen Daten. Hat sich zwischen Vorschau und Übernahme etwas in ServiceNow oder im Modell geändert, lehnt der Server mit 409 ab. Dann bitte die Vorschau neu laden.

## Einrichtung

### 1. In ServiceNow (einmalig)

1. Zum Ausprobieren eine kostenlose Entwickler-Instanz (PDI) unter developer.servicenow.com anlegen. Die Adresse lautet dann `https://devNNNNN.service-now.com`.
2. Einen eigenen Benutzer für die Schnittstelle anlegen, z. B. `eam.integration`:
   - Unter *Web service access only* einen Haken setzen.
   - Nur Leserechte vergeben, z. B. die Rolle `cmdb_read`.
   - Kein Admin-Konto verwenden. Auf neueren Instanzen geht das ohnehin nicht: Für `admin` ist MFA erzwungen, deshalb lehnt die API Benutzer/Passwort mit 401 ab, obwohl der Browser-Login klappt. Konten mit *Web service access only* sind davon ausgenommen.
3. Entwickler-Instanzen schlafen nach einiger Zeit ein. Dann liefert ServiceNow HTML statt JSON, und das EAM meldet das verständlich. Die Instanz im Developer-Portal wieder aufwecken.

### Erprobt an einer echten Instanz

Getestet am 16.12.2026 mit einer Entwickler-Instanz und deren Demo-Daten (Integrationskonto nur mit `cmdb_read`):

- Verbindungstest etwa 0,5 s, kompletter Abzug etwa 2 s.
- Mit der Standard-Zuordnung wurden 56 CIs (40 Server, 16 Anwendungen) und 22 Beziehungen gelesen und übernommen.
- Web-, Mail- und Java-App-Server sind in ServiceNow Unterklassen von `cmdb_ci_appl` und kommen daher als Application.
- `os` → platform war bei 39 Servern gefüllt. Referenzfelder kommen als Name.
- Eine Beziehung (Technology Node → Application) erlaubt das Standard-Metamodell nicht. Sie erscheint als Fehler und wird bewusst übersprungen.
- Der zweite Abgleich meldet „Alles aktuell“ und nennt den dauerhaft übersprungenen Eintrag.

### 2. Im EAM

1. Als Admin unter **CMDB Integration** die Anmeldeart wählen und **Verbindung testen** klicken:
   - **Benutzer & Passwort:** Adresse, Benutzer und Passwort eintragen.
   - **OAuth (Client Credentials):** In ServiceNow unter *System OAuth → Application Registry* einen OAuth-Client anlegen und ihm einen Benutzer mit Leserechten zuordnen. Die Systemeigenschaft `glide.oauth.inbound.client.credential.grant_type.enabled` muss auf `true` stehen. Im EAM Client-ID und Client-Secret eintragen.
2. **Zuordnung** prüfen:
   - Welche CI-Klasse (Tabelle) wird zu welchem Komponententyp?
   - Welcher Beziehungstyp wird zu welchem Verbindungstyp?
   - Unterklassen sind automatisch enthalten: `cmdb_ci_server` liefert auch Linux- und Windows-Server. Die genaueste Zuordnung gewinnt.
3. Optional einen **Filter** als Encoded Query setzen, z. B. `operational_status=1` (nur CIs im Betrieb).
4. Optional die **Obergrenze** anpassen: Standard 1000, höchstens 5000 CIs. Für Beziehungen gilt eine feste Grenze von 10 000.
5. Optional **Täglich automatisch abgleichen** einschalten. Das geht erst, wenn die Verbindung mit diesem Zugang einmal funktioniert hat.
6. **Einstellungen speichern** und anschließend **Vorschau laden** und **Übernehmen** klicken.

Die Adresse darf auch ohne `https://` eingegeben werden (`firma.service-now.com`); das Schema wird ergänzt.

### Status der Anbindung

| Status | Bedeutung |
|---|---|
| Nicht eingerichtet | Noch kein Zugang gespeichert. |
| Gespeichert, nicht geprüft | Gespeichert, aber die Verbindung hat mit diesem Zugang noch nie funktioniert (z. B. Instanz nicht erreichbar). Der Server prüft beim Speichern selbst; Test, Vorschau oder Abgleich holen die Prüfung nach. |
| Zuordnung unvollständig | Ein zugeordneter Typ oder eine Eigenschaft fehlt im Metamodell. Vorschau und täglicher Abgleich ruhen, bis die Zuordnung korrigiert und gespeichert ist. |
| Eingerichtet | Zugang funktioniert, Zuordnung vollständig. Nur dann ist der Punkt am Reiter grün. |

### Was die Zuordnung zulässt

- Nur Tabellen der CMDB-Hierarchie (`cmdb_ci…`). `sys_user` und andere Tabellen sind gesperrt, damit keine Personendaten ins EAM gelangen.
- Nur fachliche EAM-Komponententypen, keine BPMN-Elemente (Ereignisse, Gateways, Pools, Aufgaben) und keine abstrakten Typen.
- Ein Beziehungstyp lässt sich nur auf einen Verbindungstyp abbilden, den mindestens eine Connection Rule zwischen den zugeordneten Komponententypen erlaubt.
- Ein Komponenten- oder Verbindungstyp, den eine Zuordnung verwendet, lässt sich nicht löschen (409 `TYPE_IN_USE`, die Meldung nennt die Zuordnung).
- Jede Änderung der Einstellungen steht mit „vorher/nachher“ je Punkt im Protokoll (z. B. „ServiceNow-Einstellungen geändert (Obergrenze, Täglicher Abgleich)“).

Den Abgleich darf jede Person mit dem Recht „Excel/CSV-Import ausführen“ starten, also z. B. auch Architekten. Zugang und Zuordnung ändern darf nur, wer „Integrationen verwalten“ hat (Admin oder eine eigene Rolle mit diesem Recht).

### Standard-Zuordnung (passend zum Standard-Metamodell)

| ServiceNow | EAM |
|---|---|
| `cmdb_ci_business_app`, `cmdb_ci_appl` | Application |
| `cmdb_ci_server`, `cmdb_ci_db_instance` | Technology Node |
| `Depends on::Used by`, `Runs on::Runs`, `Hosted on::Hosts` | depends_on |

Beziehungen, die das Metamodell nicht erlaubt, erscheinen in der Vorschau als Fehler. Sie lassen sich bewusst überspringen.

Warum nicht „Server“, „Database“ und „runs on“? Im Standard-Metamodell gibt es für diese Typen keine Connection Rules mit Application. Jede übernommene Beziehung wäre damit regelwidrig. Wer sie nutzen will, legt zuerst passende Connection Rules an und ändert dann die Zuordnung.

### Felder → Eigenschaften

Zusätzlich zu Name und Beschreibung lassen sich beliebige CI-Felder auf Eigenschaften der Komponententypen abbilden. Vorbelegt sind:

| Feld in ServiceNow | Eigenschaft im EAM |
|---|---|
| `owned_by` | owner (Application) |
| `version` | version (Application) |
| `environment` | environment (Technology Node) |
| `os` | platform (Technology Node) |

- Referenzfelder (z. B. `owned_by`, `support_group`) kommen als lesbarer Name, nicht als sys_id (`sysparm_display_value=all`).
- Ein Feld wird nur bei Typen gesetzt, die die Eigenschaft haben. Fehlt sie bei einem Typ, bleibt sie dort unberührt.
- Ist das Feld in ServiceNow leer, wird die Eigenschaft im EAM geleert.

### Was ServiceNow pflegt (Schreibschutz)

Solange die Schnittstelle eingerichtet ist, gelten bei Elementen aus ServiceNow folgende Felder als führend in der CMDB:

- **Komponenten:** Name, Typ, Beschreibung, Externe ID und die zugeordneten Eigenschaften.
- **Verbindungen:** Typ, Quelle, Ziel und Externe ID.

Der Server lehnt Änderungen daran ab (409, `MANAGED_BY_SOURCE_SYSTEM`, mit `source: "servicenow"`). So geht nichts beim nächsten Abgleich stillschweigend verloren. Frei bleiben eigene Eigenschaften, Name und Beschreibung von Verbindungen, Diagramme und eigene Verbindungen. Das Detail-Panel zeigt die gesperrten Felder schreibgeschützt an und verlinkt den Datensatz in ServiceNow.

### Verlauf und Fehlerhinweis

Jeder Abgleich (manuell oder automatisch) und jeder fehlgeschlagene automatische Versuch landet im Verlauf. Gespeichert werden die letzten 20, mit Zeitpunkt, Auslöser und Ergebnis. Ist der letzte Versuch fehlgeschlagen, zeigt der Reiter „CMDB Integration“ einen roten Punkt.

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

Die gleichen Pfade gibt es für Jira Assets unter `/api/integrations/jira-assets` und für andere CMDBs unter `/api/integrations/rest`.

| Methode | Pfad | Recht |
|---|---|---|
| GET | `/api/integrations/servicenow` | angemeldet (ohne Passwort; Benutzername nur für Verwaltende) |
| PUT | `/api/integrations/servicenow` | `integration:manage`, mit `version` (optimistische Sperre) |
| POST | `/api/integrations/servicenow/test` | `integration:manage` |
| POST | `/api/integrations/servicenow/preview` | `import:run` |
| POST | `/api/integrations/servicenow/commit?expectedRevision=…&sourceHash=…[&skipInvalid=true][&removeMissing=true]` | `import:run`; Entfernen zusätzlich Löschrecht am Typ |

## Bewusst nicht enthalten: Zurückschreiben nach ServiceNow

Das EAM schreibt nicht ins CMDB. Das CMDB ist die führende Quelle für den technischen Bestand: Discovery, Service Mapping und der Betrieb pflegen es. Schriebe das EAM zurück, gäbe es zwei Quellen, die sich gegenseitig überschreiben. Fachliche Informationen (Capabilities, Bewertungen, Verantwortliche) gehören ins EAM. Sollen sie in ServiceNow sichtbar werden, ist ein eigener, klar abgegrenzter Export (z. B. in ein eigenes Feld oder per APM-Modul) der sauberere Weg.
