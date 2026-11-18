# rekordbox-spotify-requester

Verzoekjes zonder geschreeuw in je oor.

Gasten scannen een QR-code (of tikken een NFC-tag), zoeken een nummer en sturen het in met hun naam.
Het nummer komt direct in een Spotify-playlist die in rekordbox klaarstaat.
Gedraaid? Eén tik op ✓ en het verdwijnt weer uit de playlist.

> Status: versie 0.1 werkt in mock-modus (zonder Spotify). Nog niet getest met een echt Spotify-account.

---

## Snel starten

### 1. Testen zonder Spotify (2 minuten)

```bash
npm install
cp .env.example .env
```

Zet in `.env`: `SPOTIFY_MOCK=1` en een `DJ_PIN`. Dan:

```bash
npm start
```

- Dashboard: http://127.0.0.1:3000/dj (log in met je pincode)
- De gastlink en QR-code staan onder **QR-code & instellingen**. Scan hem met je telefoon (zelfde wifi).

### 2. Echte Spotify koppelen (±10 minuten, eenmalig)

1. Ga naar https://developer.spotify.com/dashboard en maak een app aan.
   - Redirect URI: `http://127.0.0.1:3000/auth/callback` (let op: `127.0.0.1`, niet `localhost`)
   - API: **Web API**
2. Zet **Client ID** en **Client secret** in `.env`.
3. Maak in Spotify een (privé) playlist **Verzoekjes**. Kopieer de link (Delen > Link kopiëren) naar `SPOTIFY_PLAYLIST_ID`.
4. Zet `SPOTIFY_MOCK=0`, herstart (`npm start`).
5. Open **http://127.0.0.1:3000/dj** (precies dit adres) en klik **Koppel Spotify**.

Je hebt Spotify Premium nodig (eis van Spotify voor Development Mode, en voor rekordbox).

---

## Hoe het werkt

```
 Gast (telefoon)                Server                       DJ
 ───────────────                ──────                       ──
 1. Scant QR / NFC / link  ──►
 2. Vult naam in
 3. Zoekt nummer
 4. "Aanvragen"            ──►  5. Checkt limieten
                                6. Slaat op: wie, wanneer
                                7. Zet nummer onderaan in
                                   playlist "Verzoekjes"  ──►  8. Dashboard: "Nieuw verzoek!"
                                                               9. Refresh playlist in rekordbox
                                                              10. Draait het nummer
                               12. Haalt het uit de      ◄──  11. Tikt ✓ op het dashboard
                                   Spotify-playlist
```

- Alleen de DJ logt in bij Spotify. Gasten hebben geen Spotify nodig, een browser is genoeg.
- De playlist is privé. Alleen de app voegt toe of verwijdert. Gasten zien de playlist nooit.
- Volgorde in dashboard = volgorde in de playlist: van boven naar beneden draaien.

### Gast-pagina

- Zoeken op titel/artiest, of een Spotify-link plakken.
- Naam wordt onthouden op de telefoon.
- Na aanvragen: aftelklok tot het volgende verzoek mag.

### DJ-dashboard (`/dj`)

- Per verzoek: titel, artiest, **naam**, **tijd**, badge **NIEUW** (eerste 3 min) en **2×** bij dubbele aanvragen.
- ✓ = gedraaid, ✕ = weghalen zonder draaien. Allebei halen het nummer uit de Spotify-playlist.
- ↺ zet een afgevinkt nummer terug (onderaan).
- Live updates, melding + trilling bij een nieuw verzoek, scherm blijft aan.
- **Pauzeren**: gasten kunnen tijdelijk niks aanvragen.
- **Nieuwe link maken**: oude QR-code werkt niet meer. Doe dit per avond.
- **Wachtrij leegmaken**: alles eruit, ook uit Spotify.

### Anti-spam

| Regel | Standaard | Instelling in `.env` |
|---|---|---|
| Verzoeken per telefoon | 1 per 5 min (via cookie) | `REQUEST_COOLDOWN_MINUTES` |
| Verzoeken per netwerk (IP) | 10 per 5 min | `IP_MAX_PER_COOLDOWN` |
| Maximale wachtrij | 25 nummers | `MAX_QUEUE` |
| Dubbel verzoek | wordt een teller, geen extra regel | – |
| Link per avond | oude link werkt niet na "Nieuwe link" | – |

Waarom niet alleen op IP: iedereen op de wifi van de zaal deelt één IP-adres.
Een IP-limiet van 1 zou na het eerste verzoek de hele zaal blokkeren. Daarom telt de cookie per telefoon, en is de IP-limiet een ruime extra rem.
Niet waterdicht: wie cookies wist, mag opnieuw. Met de maximale wachtrij en de pauzeknop blijft het beheersbaar.

---

## Waar draait de app tijdens een optreden?

| Optie | Werkt voor | Nadeel |
|---|---|---|
| **Op je laptop** (`npm start`) | Gasten op dezelfde wifi als je laptop | Gasten op 4G/5G kunnen er niet bij |
| **Laptop + Cloudflare Tunnel** | Iedereen, ook op 4G | Tunnel opzetten, laptop moet online zijn |
| **Online hosting** (Railway, Fly.io, Render) | Iedereen, ook op 4G | Kleine maandprijs, Redirect URI moet https worden |

Nog te kiezen. Voor de eerste test thuis is de laptop genoeg.
Bij online hosting: zet `PUBLIC_URL` op het publieke adres, `TRUST_PROXY=1`, en voeg `https://<jouw-domein>/auth/callback` toe als Redirect URI.

---

## Techniek

- **Node.js 22.13+**, Express, ingebouwde SQLite (`node:sqlite`). Eén proces, één databasebestand (`data/requests.db`).
- Gewone HTML/CSS/JS, geen build-stap.
- Live updates via server-sent events.
- **Spotify Web API** (Development Mode):
  - `GET /search` (max 10 resultaten), `GET /tracks/{id}`
  - `POST /playlists/{id}/items` en `DELETE /playlists/{id}/items`
- Sinds februari 2026 is Development Mode beperkter: één Client ID, Premium vereist, playlist *aanmaken* via de API kan 403 geven. Daarom maak je de playlist met de hand aan.

```
src/
  server.js    routes, limieten, DJ-login, live updates
  spotify.js   Spotify-koppeling + mock-modus
  db.js        SQLite: verzoeken, aanvragers, instellingen
  config.js    leest .env
public/
  guest.*      gastpagina (/r/<code>)
  dj.*         DJ-dashboard (/dj)
```

---

## Getest in rekordbox (spike)

| Test | Resultaat |
|---|---|
| Nummer toegevoegd aan playlist | ✅ Zichtbaar na refresh van de playlist in rekordbox |
| Nummer verwijderd uit playlist | ✅ Weg na refresh |
| Gedraaid nummer in Spotify-geschiedenis? | ❌ Nee, rekordbox meldt niks aan Spotify |
| Gedraaid nummer in rekordbox History? | ✅ Ja |

Gevolg: "gedraaid" is in v0.1 een tik op ✓. Automatisch kan later via de rekordbox History.

---

## Later

1. **Automatisch "gedraaid"**: klein programma op de DJ-laptop leest de rekordbox History (bijv. via `pyrekordbox`).
2. **Bericht aan de DJ** ("voor de jarige Sanne!").
3. **Blokkeerlijst** (artiesten/nummers die je nooit draait).
4. **Eerst goedkeuren**-modus.
5. **Online hosting**, zodat gasten op 4G er ook bij kunnen.

## Open vragen

- Controller (DDJ) of CDJ's/XDJ's? Bepaalt hoe automatisch "gedraaid" detecteren kan.
- Waar draait de app tijdens een optreden? (Zie tabel hierboven.)
