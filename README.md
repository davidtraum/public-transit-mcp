# public-transit-mcp

Ein [MCP-Server](https://modelcontextprotocol.io) für Fragen zum öffentlichen Verkehr – läuft als **Cloudflare Worker**, startet mit den Echtzeitdaten der **Deutschen Bahn** und ist so gebaut, dass weitere Anbieter (Verkehrsverbünde, andere Länder) andocken können.

Damit kann dein KI-Assistent (Claude, Cursor, …) Fragen beantworten wie:

| Frage | Tool |
|---|---|
| „Wann fährt der nächste Zug von Düsseldorf nach Köln?“ | `find_connections` |
| „Mein RE 5 um 16:58 fällt aus – was ist die Alternative?“ | `find_alternatives` |
| „Welcher Bahnhof in der Nähe von Neuss fährt ohne Umstieg nach Wuppertal?“ | `find_direct_connections_nearby` |
| „Was fährt gerade ab Köln Hbf Richtung Bonn?“ | `get_departures` |
| „Welche Züge kommen gleich in Essen an?“ | `get_arrivals` |
| „Funktionieren die Aufzüge in Düsseldorf Hbf? Gibt es Schließfächer?“ | `get_station_info` |
| „Welche Bahnhöfe gibt es hier in der Nähe?“ | `find_nearby_stations`, `search_stations` |

Alle Antworten enthalten Echtzeitdaten: Verspätungen, Gleiswechsel, Ausfälle, Störungsmeldungen und Verspätungsgründe. Zeiten sind deutsche Ortszeit.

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

In `.dev.vars` die DB-Zugangsdaten eintragen (die Datei ist in `.gitignore`), dann:

```bash
npm run dev
```

Der Server läuft unter `http://localhost:8787/mcp`. Zum interaktiven Ausprobieren eignet sich der [MCP Inspector](https://github.com/modelcontextprotocol/inspector) (Transport „Streamable HTTP“, URL `http://localhost:8787/mcp`):

```bash
npx @modelcontextprotocol/inspector
```

Tests und Typprüfung (laufen ohne DB-Zugang gegen eine simulierte DB-API, deren Antworten gegen die OpenAPI-Schemas validiert werden):

```bash
npm run check
```

---

## Die Tools im Detail

Alle Tools akzeptieren Bahnhofsnamen in Alltagssprache („Köln“, „Düsseldorf Flughafen“, „Frankfurt Hbf“, auch „Koeln“) oder IDs (EVA-Nummer wie `8000085`). Die Antwort nennt immer den tatsächlich verwendeten Bahnhof und – falls der Name nicht eindeutig war – weitere Treffer.

Zeitangaben (`time`, `departure_time`): `jetzt` (Standard), `16:42` (heute), `+30` (in 30 Minuten), `2026-12-24T08:15` (deutsche Ortszeit) oder ISO 8601 mit Zeitzone.

| Tool | Zweck | Wichtige Parameter |
|---|---|---|
| `find_connections` | Nächste Verbindungen A → B: Direktzüge, bei wenigen Direktzügen zusätzlich Verbindungen mit einem Umstieg. Mit Abfahrt, Ankunft, Dauer, Gleisen, Verspätungen. | `from`, `to`, `time`, `limit`, `max_transfers` (0/1), `regional_only` |
| `find_alternatives` | Status eines bestimmten Zugs (pünktlich/verspätet/fällt aus) und Alternativen rund um dessen Abfahrt, sortiert nach Ankunftszeit. | `from`, `to`, `departure_time`, `train` (z. B. `RE 5`) |
| `find_direct_connections_nearby` | Prüft alle Bahnhöfe im Umkreis auf Direktverbindungen zum Ziel und nennt die schnellste. | `to`, `near` **oder** `latitude`/`longitude`, `radius_km` |
| `get_departures` | Abfahrtstafel. Mit `direction` nur Züge, die später an einem bestimmten Ort halten. | `station`, `time`, `duration_minutes`, `direction` |
| `get_arrivals` | Ankunftstafel. Mit `coming_from` nur Züge aus einer bestimmten Richtung. | `station`, `time`, `coming_from` |
| `get_station_info` | Adresse, Services (Reisezentrum, Schließfächer, WC, WLAN, Lounge …), Öffnungszeiten, Barrierefreiheit, Mobilitätsservice, Live-Status der Aufzüge/Rolltreppen. | `station` |
| `search_stations` | Bahnhofssuche nach Namen. | `query` |
| `find_nearby_stations` | Bahnhöfe im Umkreis eines Bahnhofs oder einer Koordinate. | `near` oder `latitude`/`longitude`, `radius_km` |
| `list_providers` | Konfigurierte Datenanbieter, Abdeckung und aktuelle Serverzeit. | – |

**Ziel als Stadt:** Wird als Ziel nur eine Stadt angegeben („Köln“), zählen alle Bahnhöfe dieser Stadt (z. B. auch Köln Messe/Deutz). Mit einem konkreten Bahnhof („Köln Hbf“) nur dieser.

**Deutschlandticket:** `regional_only: true` beschränkt auf Nahverkehr (RE/RB/S-Bahn). Verbindungen nur mit Nahverkehr sind in der Antwort markiert.

---

## So funktioniert es

```
MCP-Client ──HTTP──▶ Cloudflare Worker (/mcp)
                      ├─ src/server.ts        MCP-Tools (Eingaben prüfen, Antworten formatieren)
                      ├─ src/core/            anbieterunabhängig: Verbindungsplaner, Umkreissuche,
                      │                       Bahnhofs-Auflösung, Zeit/Text-Hilfen, Caching
                      └─ src/providers/db/    Deutsche Bahn: OpenBoards, StaDa, FaSta
                                                   │
                                                   ▼
                                     apis.deutschebahn.com (DB API Marketplace)
```

Die DB-APIs liefern **keine Routensuche**, sondern Abfahrts- und Ankunftstafeln. Jeder Eintrag enthält aber die komplette Haltefolge des Zugs. Daraus berechnet der Server Verbindungen selbst:

- **Direkt:** Abfahrten am Start, deren folgende Halte das Ziel enthalten. Die Ankunftszeit kommt aus der Ankunftstafel am Ziel (gleiche Fahrt-ID) – inklusive Echtzeit.
- **Ein Umstieg:** Halte, die von Startzügen erreicht werden **und** vor Zielzügen liegen, sind Umstiegskandidaten. Für die zwei vielversprechendsten werden Ankunfts- und Abfahrtstafel geladen und Umstiegszeiten geprüft (Standard: mind. 5 Minuten). Verbindungen, die eine andere klar schlägt (später los, früher da), werden aussortiert.
- **Umkreis:** Die Stationsliste mit Koordinaten (ca. 5.400 Bahnhöfe, StaDa) wird einmal geladen und 24 h gecacht. Für bis zu 15 Bahnhöfe im Umkreis reicht dann **eine** gemeinsame Abfahrtstafel-Anfrage.

Der Server ist zustandslos (Streamable HTTP mit JSON-Antworten) – es werden keine Daten über Nutzer gespeichert.

### Grenzen

- **Nur Schienenverkehr** (ICE/IC/EC, IRE/RE/RB, S-Bahn) an Bahnhöfen in Deutschland. Busse, U-Bahnen und Straßenbahnen liefert OpenBoards nicht.
- Höchstens **ein Umstieg**; geprüft werden die zwei besten Umstiegsbahnhöfe. Das ersetzt keinen vollwertigen Routenplaner, deckt aber die typischen Fragen ab.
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
| `DEFAULT_PROVIDER` | Variable | Standard-Anbieter, wenn ein Tool keinen nennt (Standard: `db`) |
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

## Weitere Anbieter hinzufügen

Die Tools und der Verbindungsplaner arbeiten nur mit dem Interface `TransitProvider` (`src/core/provider.ts`). Ein neuer Anbieter – z. B. ein Verkehrsverbund mit Bus- und Straßenbahndaten – braucht:

1. **OpenAPI-Schema** nach `OpenAPI_Schemas/<anbieter-id>/` legen und Typen erzeugen:
   ```bash
   npm run generate:types
   ```
   Das erzeugt `src/providers/<anbieter-id>/generated/*.ts`.
2. **Provider implementieren** in `src/providers/<anbieter-id>/index.ts`: `searchStations`, `getStation`, `getBoard` (Abfahrten/Ankünfte inkl. Haltefolge) und optional `findNearbyStations`, `getStationDetails`. Die DB-Implementierung in `src/providers/db/` dient als Vorlage.
3. **Factory registrieren** in `src/providers/index.ts` (`PROVIDER_FACTORIES`) und die benötigten Secrets in `missingConfig` angeben.
4. Tests nach dem Muster von `test/db-provider.test.ts` ergänzen.

Danach stehen alle Tools – inklusive Verbindungssuche, Alternativen und Umkreissuche – für den neuen Anbieter zur Verfügung (Parameter `provider`).

---

## Projektstruktur

```
OpenAPI_Schemas/db/        OpenAPI-Schemas der DB-APIs (Quelle für die generierten Typen)
scripts/generate-types.mjs Typgenerator für alle Schemas
src/
  index.ts                 Worker-Einstieg: Routing, Token-Prüfung, CORS, MCP-Transport
  server.ts                MCP-Tools
  env.ts                   Bindings/Variablen
  core/                    anbieterunabhängige Logik (Planer, Umkreis, Bahnhofs-Auflösung, Zeit, Cache)
  providers/               Anbieter-Registry und Implementierungen (db/)
  tools/format.ts          Formatierung der Antworten
test/                      Tests inkl. simulierter DB-API (helpers/mock-db-api.ts)
```

---

## Datenquelle & Lizenz der Daten

Daten: Deutsche Bahn AG / DB InfraGO AG über den [DB API Marketplace](https://developers.deutschebahn.com/db-api-marketplace/apis/). Die Stationsdaten (StaDa) stehen unter [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); die Antworten des Servers enthalten deshalb einen Quellenhinweis. Bitte die Nutzungsbedingungen der jeweiligen APIs beachten.
