# public-transit-mcp

Ein [MCP-Server](https://modelcontextprotocol.io) für Fragen zum öffentlichen Verkehr – läuft als **Cloudflare Worker**, nutzt die Echtzeitdaten der **Deutschen Bahn** und optional **[Transitous](https://transitous.org)** (Tür-zu-Tür-Routing mit Bus, Straßenbahn und U-Bahn) und ist so gebaut, dass weitere Anbieter andocken können.

Damit kann dein KI-Assistent (Claude, Cursor, …) Fragen beantworten wie:

| Frage | Tool |
|---|---|
| „Wann fährt der nächste Zug von Düsseldorf nach Köln?“ | `find_connections` |
| „Wie komme ich von der Königsallee 1 in Düsseldorf zum Wuppertaler Hbf?“ (mit Transitous) | `find_connections` |
| „Mein RE 5 um 16:58 fällt aus – was ist die Alternative?“ | `find_alternatives` |
| „Welcher Bahnhof in der Nähe von Neuss fährt ohne Umstieg nach Wuppertal?“ | `find_direct_connections_nearby` |
| „Was fährt gerade ab Köln Hbf Richtung Bonn?“ | `get_departures` |
| „Welche Züge kommen gleich in Essen an?“ | `get_arrivals` |
| „Wann fährt der nächste Bus am Wuppertaler Döppersberg?“ (mit Transitous) | `get_departures` |
| „Funktionieren die Aufzüge in Düsseldorf Hbf? Gibt es Schließfächer?“ | `get_station_info` |
| „Welche Bahnhöfe gibt es hier in der Nähe?“ | `find_nearby_stations`, `search_stations` |

Alle Antworten enthalten Echtzeitdaten: Verspätungen, Gleiswechsel, Ausfälle, Störungsmeldungen und Verspätungsgründe. Zeiten sind deutsche Ortszeit. Welcher Datenanbieter antwortet, wählt der Server je Tool selbst; jede Antwort nennt ihn (`provider`) und die Datenquelle (`source`).

---

## Schnellstart

Du brauchst: **Node.js ≥ 22.19**, einen kostenlosen **Cloudflare-Account** und einen kostenlosen Account im **DB API Marketplace**. Dauer: ca. 10 Minuten.

### 1. Zugangsdaten für die DB-APIs holen

1. Im [DB API Marketplace](https://developers.deutschebahn.com/db-api-marketplace/apis/) registrieren und anmelden.
2. Unter **Anwendungen** eine neue Anwendung anlegen. Du erhältst eine **Client ID** und einen **API Key** (Client Secret) – beides notieren.
3. Die Anwendung für diese drei APIs **abonnieren** (jeweils kostenloser Tarif reicht):
   - **OpenBoards** – Abfahrts- und Ankunftstafeln in Echtzeit (Pflicht)
   - **StaDa – Station Data** – Bahnhofsdaten mit Koordinaten (Pflicht)
   - **FaSta – Station Facilities Status** – Aufzüge/Rolltreppen (optional; ohne Abo fehlt nur der Aufzugsstatus)

### 2. Projekt installieren

```bash
git clone https://github.com/davidtraum/public-transit-mcp.git
```

```bash
cd public-transit-mcp && npm install
```

### 3. Bei Cloudflare deployen

```bash
npx wrangler login
```

```bash
npm run deploy
```

Wrangler gibt die URL deines Workers aus, z. B. `https://public-transit-mcp.<dein-name>.workers.dev`. Der MCP-Endpunkt ist diese URL plus **`/mcp`**.

### 4. Zugangsdaten als Secrets hinterlegen

Jeder Befehl fragt den Wert interaktiv ab – er landet verschlüsselt bei Cloudflare, nicht im Code:

```bash
npx wrangler secret put DB_CLIENT_ID
```

```bash
npx wrangler secret put DB_API_KEY
```

**Empfohlen:** Den Endpunkt mit einem Token schützen, damit niemand Fremdes dein DB-Kontingent verbraucht. Ein zufälliges Token erzeugen …

```bash
openssl rand -hex 32
```

… und als Secret setzen:

```bash
npx wrangler secret put MCP_AUTH_TOKEN
```

Secrets wirken sofort, ein erneutes Deployment ist nicht nötig. Test: `https://public-transit-mcp.<dein-name>.workers.dev/` zeigt eine kurze Info-Seite, auf der `"configured": true` stehen sollte.

**Optional: Transitous einschalten** (Busse, Straßenbahnen, U-Bahnen, beliebig viele Umstiege, Adressen) – vorher die [Nutzungsbedingungen](#transitous-busse-straßenbahnen-und-tür-zu-tür-routing) lesen. Es braucht nur eine Kontaktadresse (E-Mail oder URL), die bei jeder Anfrage an Transitous mitgeschickt wird:

```bash
npx wrangler secret put TRANSITOUS_CONTACT
```

### 5. Mit deinem KI-Client verbinden

Ersetze `<URL>` durch deine Worker-URL und `<TOKEN>` durch dein `MCP_AUTH_TOKEN` (ohne Token: die Header-/Token-Teile weglassen).

**Claude Code**

```bash
claude mcp add --transport http oepnv <URL>/mcp --header "Authorization: Bearer <TOKEN>"
```

**Claude (Web/Desktop) – benutzerdefinierter Connector**
Einstellungen → Connectors → *Custom Connector hinzufügen* → als URL `<URL>/mcp/<TOKEN>` eintragen. (Hier können keine Header gesetzt werden, deshalb steht das Token im Pfad.)

**Cursor, Windsurf & andere Clients mit `mcp.json`**

```json
{
  "mcpServers": {
    "oepnv": {
      "url": "<URL>/mcp",
      "headers": { "Authorization": "Bearer <TOKEN>" }
    }
  }
}
```

**Clients, die nur lokale (stdio-)Server können** – über [`mcp-remote`](https://www.npmjs.com/package/mcp-remote):

```json
{
  "mcpServers": {
    "oepnv": {
      "command": "npx",
      "args": ["mcp-remote", "<URL>/mcp", "--header", "Authorization: Bearer <TOKEN>"]
    }
  }
}
```

Fertig – frag deinen Assistenten: *„Wann fährt der nächste Zug von Düsseldorf nach Köln?“*

---

## Lokal entwickeln und testen

```bash
cp .dev.vars.example .dev.vars
```

In `.dev.vars` die DB-Zugangsdaten und optional `TRANSITOUS_CONTACT` eintragen (die Datei ist in `.gitignore`), dann:

```bash
npm run dev
```

Der Server läuft unter `http://localhost:8787/mcp`. Zum interaktiven Ausprobieren eignet sich der [MCP Inspector](https://github.com/modelcontextprotocol/inspector) (Transport „Streamable HTTP“, URL `http://localhost:8787/mcp`):

```bash
npx @modelcontextprotocol/inspector
```

Tests und Typprüfung (laufen ohne Netzzugang gegen eine simulierte DB-API und eine simulierte Transitous-API; Anfragen und Antworten werden gegen die OpenAPI-Schemas validiert):

```bash
npm run check
```

---

## Die Tools im Detail

Alle Tools akzeptieren Bahnhofsnamen in Alltagssprache („Köln“, „Düsseldorf Flughafen“, „Frankfurt Hbf“, auch „Koeln“) oder IDs (EVA-Nummer wie `8000085`, Transitous-Haltestellen-ID wie `de-DELFI_de:05124:11376_G`). Mit Transitous gehen auch Bus-/Tram-Haltestellen und – bei `find_connections`/`find_alternatives` – Adressen. Die Antwort nennt immer den tatsächlich verwendeten Bahnhof und – falls der Name nicht eindeutig war – weitere Treffer.

Zeitangaben (`time`, `departure_time`): `jetzt` (Standard), `16:42` (heute), `+30` (in 30 Minuten), `2026-12-24T08:15` (deutsche Ortszeit) oder ISO 8601 mit Zeitzone.

| Tool | Zweck | Wichtige Parameter |
|---|---|---|
| `find_connections` | Nächste Verbindungen A → B mit Abfahrt, Ankunft, Dauer, Gleisen, Verspätungen. Mit Transitous Tür-zu-Tür inkl. Bus, Tram, U-Bahn, Fußwegen und beliebig vielen Umstiegen; sonst (DB) Direktzüge und bei wenigen Direktzügen Verbindungen mit einem Umstieg. | `from`, `to`, `time`, `limit`, `max_transfers`, `regional_only` |
| `find_alternatives` | Status eines bestimmten Zugs oder Busses (pünktlich/verspätet/fällt aus) und Alternativen rund um dessen Abfahrt, sortiert nach Ankunftszeit. | `from`, `to`, `departure_time`, `train` (z. B. `RE 5`) |
| `find_direct_connections_nearby` | Prüft alle Bahnhöfe im Umkreis auf Direktverbindungen zum Ziel und nennt die schnellste. | `to`, `near` **oder** `latitude`/`longitude`, `radius_km` |
| `get_departures` | Abfahrtstafel eines Bahnhofs oder (mit Transitous) einer Bus-/Tram-Haltestelle. Mit `direction` nur Fahrten, die später an einem bestimmten Ort halten. | `station`, `time`, `duration_minutes`, `direction` |
| `get_arrivals` | Ankunftstafel. Mit `coming_from` nur Fahrten aus einer bestimmten Richtung. | `station`, `time`, `coming_from` |
| `get_station_info` | Adresse, Services (Reisezentrum, Schließfächer, WC, WLAN, Lounge …), Öffnungszeiten, Barrierefreiheit, Mobilitätsservice, Live-Status der Aufzüge/Rolltreppen. | `station` |
| `search_stations` | Bahnhofs- und Haltestellensuche nach Namen. | `query` |
| `find_nearby_stations` | Bahnhöfe und Haltestellen im Umkreis eines Ortes oder einer Koordinate. | `near` oder `latitude`/`longitude`, `radius_km` |
| `list_providers` | Datenanbieter mit ihren Rollen, Abdeckung, Auswahlregeln je Tool und aktuelle Serverzeit. | – |

Alle Tools haben zusätzlich den optionalen Parameter `provider` (`db` oder `transitous`). Normalerweise wird er nicht gebraucht – der Server wählt selbst (siehe [Auswahlregeln](#welcher-anbieter-antwortet)); ist er gesetzt, gilt er immer.

**Ziel als Stadt:** Wird als Ziel nur eine Stadt angegeben („Köln“), zählen alle Bahnhöfe dieser Stadt (z. B. auch Köln Messe/Deutz). Mit einem konkreten Bahnhof („Köln Hbf“) nur dieser.

**Deutschlandticket:** `regional_only: true` beschränkt auf Nahverkehr (RE/RB/S-Bahn, mit Transitous auch U-Bahn, Tram und Bus). Verbindungen nur mit Nahverkehr sind in der Antwort markiert.

---

## So funktioniert es

```
MCP-Client ──HTTP──▶ Cloudflare Worker (/mcp)
                      ├─ src/server.ts                MCP-Tools (Eingaben prüfen, Antworten formatieren)
                      ├─ src/providers/selection.ts   welcher Anbieter welches Tool beantwortet
                      ├─ src/core/                    anbieterunabhängig: Verbindungsplaner, Umkreissuche,
                      │                               Bahnhofs-Auflösung, Zeit/Text-Hilfen, Caching
                      ├─ src/providers/db/            Deutsche Bahn: OpenBoards, StaDa, FaSta
                      │        └──▶ apis.deutschebahn.com (DB API Marketplace)
                      └─ src/providers/transitous/    Transitous: MOTIS 2 (Routing, Abfahrten, Geocoding)
                               └──▶ api.transitous.org (optional)
```

**Transitous** hat einen eigenen Routenplaner (MOTIS): Eine Anfrage an `/plan` liefert Tür-zu-Tür-Verbindungen mit beliebig vielen Umstiegen und Fußwegen. Er wird immer genutzt, wenn Transitous die Verbindungssuche beantwortet – Verbindungen werden dann nie aus Tafeln zusammengesetzt.

Die DB-APIs liefern **keine Routensuche**, sondern Abfahrts- und Ankunftstafeln. Jeder Eintrag enthält aber die komplette Haltefolge des Zugs. Daraus berechnet der Server Verbindungen selbst (ohne Transitous oder wenn Transitous ausfällt):

- **Direkt:** Abfahrten am Start, deren folgende Halte das Ziel enthalten. Die Ankunftszeit kommt aus der Ankunftstafel am Ziel (gleiche Fahrt-ID) – inklusive Echtzeit.
- **Ein Umstieg:** Halte, die von Startzügen erreicht werden **und** vor Zielzügen liegen, sind Umstiegskandidaten. Für die zwei vielversprechendsten werden Ankunfts- und Abfahrtstafel geladen und Umstiegszeiten geprüft (Standard: mind. 5 Minuten). Verbindungen, die eine andere klar schlägt (später los, früher da), werden aussortiert.
- **Umkreis:** Die Stationsliste mit Koordinaten (ca. 5.400 Bahnhöfe, StaDa) wird einmal geladen und 24 h gecacht. Für bis zu 15 Bahnhöfe im Umkreis reicht dann **eine** gemeinsame Abfahrtstafel-Anfrage.

Der Server ist zustandslos (Streamable HTTP mit JSON-Antworten) – es werden keine Daten über Nutzer gespeichert.

### Grenzen

- **DB: nur Schienenverkehr** (ICE/IC/EC, IRE/RE/RB, S-Bahn) an Bahnhöfen in Deutschland. Busse, U-Bahnen und Straßenbahnen liefert OpenBoards nicht – dafür gibt es Transitous.
- **DB-Verbindungssuche:** höchstens **ein Umstieg**; geprüft werden die zwei besten Umstiegsbahnhöfe. Das ersetzt keinen vollwertigen Routenplaner, deckt aber die typischen Fragen ab. Mit Transitous entfällt diese Grenze.
- **Transitous:** Echtzeit gibt es für DB-Züge und einige Regionen (z. B. VBB, VBN, KVV), sonst gilt der Sollfahrplan (in der Antwort als „keine Echtzeitdaten“ markiert). Keine Bahnhofsausstattung und kein Aufzugsstatus.
- Pro Anfrage werden bis zu 50 Züge je Zuggattung geladen; bei sehr großen Knoten wird ggf. nachgeladen. Ist das Zeitfenster nicht vollständig ausgewertet, steht das in `notes`.
- **API-Kontingente:** Die DB-APIs haben je nach Tarif Aufruf-Limits (siehe API-Seite im Marketplace). Richtwerte: `get_departures` 1–2 Aufrufe, `find_connections` 2–4 (mit Umstiegssuche bis ca. 10), `find_direct_connections_nearby` 2–6. Suchergebnisse und Stationsdaten werden gecacht.
- **Cloudflare Free-Plan:** reicht für normale Nutzung. Das erstmalige Laden der Stationsliste für die Umkreissuche ist rechenintensiv; erscheint dabei Fehler 1102 („exceeded resource limits“), hilft der Workers-Paid-Plan oder der optionale KV-Cache (unten).

---

## Konfiguration

| Name | Art | Beschreibung |
|---|---|---|
| `DB_CLIENT_ID` | Secret | Client ID aus dem DB API Marketplace (Pflicht) |
| `DB_API_KEY` | Secret | API Key / Client Secret aus dem DB API Marketplace (Pflicht) |
| `MCP_AUTH_TOKEN` | Secret | Optional. Wenn gesetzt, muss jeder Client es senden: `Authorization: Bearer <TOKEN>`, `?token=<TOKEN>` oder Pfad `/mcp/<TOKEN>` |
| `TRANSITOUS_CONTACT` | Secret | Optional. Kontakt (E-Mail oder URL) für den User-Agent, den die Nutzungsbedingungen von Transitous verlangen. Ohne ihn bleibt Transitous aus. Personenbezogen – nur als Secret setzen, nie committen |
| `TRANSITOUS_BASE_URL` | Variable | Basis-URL der MOTIS-2-API (Standard: `https://api.transitous.org/api/`). Für eine eigene MOTIS-Instanz z. B. `http://localhost:8080/api/` |
| `DEFAULT_PROVIDER` | Variable | `auto` (Standard): der Server wählt den Anbieter je Tool. Eine Anbieter-ID (z. B. `db`) erzwingt diesen Anbieter für alle Tools ohne `provider` |
| `RESPONSE_LANGUAGE` | Variable | Sprache der Bahnhofsnamen und Meldungen: `deu` (Standard) oder `eng` |
| `DB_API_BASE_URL` | Variable | Nur für Tests/Proxys: abweichende Basis-URL der DB-APIs |
| `TRANSIT_CACHE` | KV-Binding | Optional, siehe unten |

Variablen stehen in `wrangler.jsonc` unter `vars`, Secrets werden mit `npx wrangler secret put <NAME>` gesetzt.

### Optional: KV-Cache für die Stationsliste

Ohne Zusatz-Setup wird die Stationsliste im Speicher und im Cloudflare-Cache des jeweiligen Rechenzentrums gehalten. Mit einem KV-Namespace wird sie einmal global geladen und von allen Standorten genutzt:

```bash
npx wrangler kv namespace create TRANSIT_CACHE
```

Den ausgegebenen Block (`"kv_namespaces": [...]`) in `wrangler.jsonc` einfügen (dort ist die Stelle auskommentiert vorbereitet) und erneut `npm run deploy` ausführen.

---

## Transitous: Busse, Straßenbahnen und Tür-zu-Tür-Routing

[Transitous](https://transitous.org) ist ein von Freiwilligen betriebener, offener Routing-Dienst auf Basis von [MOTIS 2](https://github.com/motis-project/motis). Für Deutschland nutzt er den bundesweiten DELFI-Fahrplan (alle Busse, Straßenbahnen, U-Bahnen und Züge) plus Echtzeitdaten für DB-Züge und einige Regionen. Damit kann der Server:

- Verbindungen **Tür-zu-Tür** suchen – mit beliebig vielen Umstiegen, Fußwegen und Bus/Tram/U-Bahn, auch von und zu Adressen,
- **Abfahrten an Bus- und Tramhaltestellen** zeigen,
- die Haltestellensuche um Bus-, Tram- und U-Bahn-Haltestellen ergänzen.

### Einschalten

Transitous ist aus, solange kein Kontakt hinterlegt ist. Einschalten mit

```bash
npx wrangler secret put TRANSITOUS_CONTACT
```

und als Wert eine E-Mail-Adresse oder URL, unter der die Transitous-Betreiber dich erreichen. Der Server schickt sie bei jeder Anfrage im User-Agent mit (`public-transit-mcp/<Version> (+<Kontakt>)`). Lokal steht `TRANSITOUS_CONTACT` in `.dev.vars`. Für eine eigene MOTIS-Instanz zusätzlich `TRANSITOUS_BASE_URL` setzen (in `wrangler.jsonc`), Code-Änderungen sind nicht nötig.

### Welcher Anbieter antwortet?

Der Server wählt den Anbieter je Tool. Der Parameter `provider` im Tool-Aufruf gewinnt immer; `DEFAULT_PROVIDER=db` schaltet die automatische Auswahl ab.

| Tool | Anbieter |
|---|---|
| `find_connections`, `find_alternatives` | Transitous. Bei Fehler oder Zeitüberschreitung DB (Abfahrtstafeln, max. 1 Umstieg) – das steht dann in `notes`. EVA-Nummern als Start/Ziel kennt nur die DB, dann direkt DB. |
| `get_departures`, `get_arrivals` | DB, wenn der Ort eindeutig ein DB-Bahnhof ist (StaDa); sonst – z. B. für Bus- und Tramhaltestellen oder Adressen – Transitous. |
| `get_station_info` | DB |
| `find_direct_connections_nearby` | DB (mit Transitous bräuchte es eine `/plan`-Anfrage pro Station) |
| `search_stations`, `find_nearby_stations` | beide; die Listen werden zusammengeführt und Dubletten entfernt. Transitous ergänzt Bus-, Tram- und U-Bahn-Haltestellen. |

Ohne `TRANSITOUS_CONTACT` verhält sich alles wie mit der DB allein. `list_providers` zeigt beide Anbieter mit ihren Rollen und die Regeln.

### Nutzungsbedingungen von Transitous

Transitous ist ein kostenloser Gemeinschaftsdienst ohne Garantie. Laut [API-Seite](https://transitous.org/api/) darfst du ihn nutzen, wenn

- dein Projekt **Open Source** und **nicht kommerziell** ist (kommerzielle Nutzung ist ausgeschlossen),
- es **sparsam** mit den Ressourcen umgeht,
- jede Anfrage einen **User-Agent mit App-Name, Version und Kontakt** trägt (macht der Server, sobald `TRANSITOUS_CONTACT` gesetzt ist),
- die Antworten **sichtbar auf <https://transitous.org/sources/> verlinken** und die Bedingungen dieser Quellen einhalten, inklusive der Namensnennung für OpenStreetMap. Der Server liefert beides in `source` jeder Transitous-Antwort mit – bitte im Client anzeigen.

**Mehr als 720 Anfragen an `/plan` in 24 Stunden** (ebenso viele Nutzer oder automatisierte Abfragen) nur nach Absprache im [Matrix-Kanal von Transitous](https://matrix.to/#/%23transitous:matrix.spline.de). Jeder Aufruf von `find_connections` oder `find_alternatives` kostet **eine** `/plan`-Anfrage. **Teilen sich mehrere Personen eine Instanz** (z. B. ein Team-Connector), sind 720 am Tag schnell erreicht: Endpunkt mit `MCP_AUTH_TOKEN` schützen, Nutzung im Blick behalten und bei Bedarf vorher mit Transitous sprechen – oder eine eigene MOTIS-Instanz betreiben (`TRANSITOUS_BASE_URL`).

Was der Server tut, um Transitous zu schonen: Verbindungen nie aus Tafeln zusammensetzen (immer genau eine `/plan`-Anfrage), keine Polylinien anfordern, Suchfenster auf 4 Stunden begrenzen, Antworten cachen (Haltestellensuche 24 h, Verbindungen 60 s, Abfahrten 30 s). Wer Transitous regelmäßig nutzt, kann [spenden](https://transitous.org/donate/).

---

## Weitere Anbieter hinzufügen

Die Tools und der Verbindungsplaner arbeiten nur mit dem Interface `TransitProvider` (`src/core/provider.ts`). Ein neuer Anbieter – z. B. ein Verkehrsverbund mit Bus- und Straßenbahndaten – braucht:

1. **OpenAPI-Schema** nach `OpenAPI_Schemas/<anbieter-id>/` legen und Typen erzeugen:
   ```bash
   npm run generate:types
   ```
   Das erzeugt `src/providers/<anbieter-id>/generated/*.ts`.
2. **Provider implementieren** in `src/providers/<anbieter-id>/index.ts`: `searchStations`, `getStation`, `getBoard` (Abfahrten/Ankünfte inkl. Haltefolge) und optional `findNearbyStations`, `getStationDetails`. Hat der Anbieter einen eigenen Routenplaner, zusätzlich `planJourneys` implementieren und `capabilities.journeyPlanning` setzen – die Tools nutzen ihn dann statt des Tafel-Planers. Vorlagen: `src/providers/db/` (nur Tafeln) und `src/providers/transitous/` (eigenes Routing).
3. **Factory registrieren** in `src/providers/index.ts` (`PROVIDER_FACTORIES`) und die benötigten Secrets in `missingConfig` angeben. Soll der Anbieter automatisch für bestimmte Tools gewählt werden, die Regeln in `src/providers/selection.ts` ergänzen.
4. Tests nach dem Muster von `test/db-provider.test.ts` bzw. `test/transitous-provider.test.ts` ergänzen.

Danach stehen alle Tools – inklusive Verbindungssuche, Alternativen und Umkreissuche – für den neuen Anbieter zur Verfügung (Parameter `provider`).

---

## Projektstruktur

```
OpenAPI_Schemas/db/          OpenAPI-Schemas der DB-APIs (Quelle für die generierten Typen)
OpenAPI_Schemas/transitous/  OpenAPI-Spezifikation von MOTIS 2.11.4, wie sie Transitous verlinkt
scripts/generate-types.mjs   Typgenerator für alle Schemas
src/
  index.ts                   Worker-Einstieg: Routing, Token-Prüfung, CORS, MCP-Transport
  server.ts                  MCP-Tools
  env.ts                     Bindings/Variablen
  core/                      anbieterunabhängige Logik (Planer, Umkreis, Bahnhofs-Auflösung, Zeit, Cache)
  providers/                 Anbieter-Registry, automatische Auswahl (selection.ts), Implementierungen (db/, transitous/)
  tools/format.ts            Formatierung der Antworten
test/                        Tests inkl. simulierter DB- und Transitous-API (helpers/)
```

---

## Datenquelle & Lizenz der Daten

Daten: Deutsche Bahn AG / DB InfraGO AG über den [DB API Marketplace](https://developers.deutschebahn.com/db-api-marketplace/apis/). Die Stationsdaten (StaDa) stehen unter [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); die Antworten des Servers enthalten deshalb einen Quellenhinweis. Bitte die Nutzungsbedingungen der jeweiligen APIs beachten.

Mit Transitous zusätzlich: Daten von [Transitous](https://transitous.org) aus vielen offenen Quellen – Liste und Lizenzen unter <https://transitous.org/sources/> – sowie Kartendaten © [OpenStreetMap-Mitwirkende](https://www.openstreetmap.org/copyright). Jede Transitous-Antwort enthält diesen Hinweis in `source`.
