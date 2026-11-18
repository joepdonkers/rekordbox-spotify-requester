import { config } from './config.js';
import { getSetting, setSetting } from './db.js';

const API = 'https://api.spotify.com/v1';
const ACCOUNTS = 'https://accounts.spotify.com';
const SCOPES = ['playlist-modify-private', 'playlist-modify-public', 'playlist-read-private'];

export class SpotifyError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export const isMock = () => config.spotify.mock;
export const isConnected = () => isMock() || Boolean(getSetting('spotify_refresh_token'));

// --- auth -----------------------------------------------------------------

export function authorizeUrl(state) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: config.spotify.clientId,
    scope: SCOPES.join(' '),
    redirect_uri: config.spotify.redirectUri,
    state,
  });
  return `${ACCOUNTS}/authorize?${params}`;
}

async function tokenRequest(params) {
  const basic = Buffer.from(`${config.spotify.clientId}:${config.spotify.clientSecret}`).toString('base64');
  const res = await fetch(`${ACCOUNTS}/api/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new SpotifyError(`Token-aanvraag mislukt: ${data.error_description || data.error || res.status}`, res.status);
  return data;
}

function saveTokens(data) {
  setSetting('spotify_access_token', data.access_token);
  setSetting('spotify_access_expires', Date.now() + (data.expires_in - 60) * 1000);
  if (data.refresh_token) setSetting('spotify_refresh_token', data.refresh_token);
}

export async function exchangeCode(code) {
  saveTokens(await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: config.spotify.redirectUri }));
}

export function disconnect() {
  for (const key of ['spotify_access_token', 'spotify_access_expires', 'spotify_refresh_token']) setSetting(key, null);
}

let refreshing = null;

async function accessToken() {
  const token = getSetting('spotify_access_token');
  if (token && Date.now() < Number(getSetting('spotify_access_expires') || 0)) return token;
  const refreshToken = getSetting('spotify_refresh_token');
  if (!refreshToken) throw new SpotifyError('Spotify is niet gekoppeld.', 401);
  refreshing ??= tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken })
    .then((data) => {
      saveTokens(data);
      return data.access_token;
    })
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

async function api(method, path, body, retried = false) {
  const token = await accessToken();
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && !retried) {
    setSetting('spotify_access_expires', 0);
    return api(method, path, body, true);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const detail = data?.error?.message || text || res.statusText;
    throw new SpotifyError(`Spotify ${method} ${path.split('?')[0]} gaf ${res.status}: ${detail}`, res.status);
  }
  return data;
}

// --- tracks ---------------------------------------------------------------

function pickImage(images = []) {
  if (!images.length) return null;
  const sorted = [...images].sort((a, b) => (a.width ?? 0) - (b.width ?? 0));
  return (sorted.find((img) => (img.width ?? 0) >= 120) ?? sorted.at(-1)).url;
}

function toTrack(t) {
  return {
    id: t.id,
    uri: t.uri,
    title: t.name,
    artists: (t.artists ?? []).map((a) => a.name).join(', '),
    albumArt: pickImage(t.album?.images),
    durationMs: t.duration_ms ?? null,
    explicit: Boolean(t.explicit),
  };
}

export async function searchTracks(query) {
  if (isMock()) return mockSearch(query);
  // An explicit market instead of 'from_token': that one needs the extra user-read-private scope.
  const params = new URLSearchParams({ q: query, type: 'track', limit: '10', market: config.spotify.market });
  const data = await api('GET', `/search?${params}`);
  return (data?.tracks?.items ?? []).filter(Boolean).map(toTrack);
}

export async function getTrack(id) {
  if (isMock()) {
    const track = MOCK_TRACKS.find((t) => t.id === id);
    if (!track) throw new SpotifyError('Nummer niet gevonden.', 404);
    return track;
  }
  return toTrack(await api('GET', `/tracks/${encodeURIComponent(id)}?market=${config.spotify.market}`));
}

export async function addToPlaylist(uri) {
  if (isMock()) {
    mockPlaylist.add(uri);
    return console.log(`[mock] + playlist: ${uri}`);
  }
  await api('POST', `/playlists/${config.spotify.playlistId}/items`, { uris: [uri] });
}

export async function removeFromPlaylist(uri) {
  if (isMock()) {
    mockPlaylist.delete(uri);
    return console.log(`[mock] - playlist: ${uri}`);
  }
  await api('DELETE', `/playlists/${config.spotify.playlistId}/items`, { items: [{ uri }] });
}

// Every track URI currently in the request playlist (all pages).
export async function getPlaylistUris() {
  if (isMock()) return new Set(mockPlaylist);
  const uris = new Set();
  let path = `/playlists/${config.spotify.playlistId}/items?limit=50&offset=0`;
  while (path) {
    const page = await api('GET', path);
    const entries = page?.items ?? [];
    let parsed = 0;
    for (const entry of entries) {
      // Feb 2026 renamed several playlist fields; accept both the old and the new name.
      const uri = (entry?.item ?? entry?.track)?.uri;
      if (uri) {
        uris.add(uri);
        parsed += 1;
      }
    }
    // Entries we can't read must never look like an empty playlist: that would empty the whole queue.
    if (entries.length && !parsed) throw new SpotifyError('Onbekend formaat van de playlist bij Spotify.', 500);
    path = page?.next ? page.next.replace(API, '') : null;
  }
  return uris;
}

// Mock mode only: pretend the DJ deleted a track in rekordbox.
export function mockDeleteFromPlaylist(uri) {
  mockPlaylist.delete(uri);
}

// Mock mode only: after a restart the fake playlist should match the queue in the database.
export function mockSeedPlaylist(uris) {
  for (const uri of uris) mockPlaylist.add(uri);
}

// --- mock mode (SPOTIFY_MOCK=1): test the whole flow without a Spotify account

const mockPlaylist = new Set();

const MOCK_TRACKS = [
  ['Midnight Lasers', 'Neon Harbor'],
  ['Basement Sunrise', 'Kolja & The Static'],
  ['Disco Mirage', 'Velvet Unit'],
  ['Hands Up Amsterdam', 'DJ Tulp'],
  ['Late Train Home', 'The Overnights'],
  ['Bassline Theory', 'Subfloor'],
  ['Summer In Rotterdam', 'Haven Kids'],
  ['Strobe Light Love', 'Mira Vance'],
  ['One More Tune', 'Selecta Joe'],
  ['Afterparty Anthem', 'Neon Harbor'],
  ['Warehouse 98', 'Concrete Bloom'],
  ['Kiss The Drop', 'Lena Volt'],
].map(([title, artists], i) => {
  const id = `mocktrack${String(i + 1).padStart(13, '0')}`;
  return { id, uri: `spotify:track:${id}`, title, artists, albumArt: null, durationMs: 200000 + i * 7000, explicit: false };
});

function mockSearch(query) {
  const q = query.toLowerCase();
  const hits = MOCK_TRACKS.filter((t) => `${t.title} ${t.artists}`.toLowerCase().includes(q));
  return (hits.length ? hits : MOCK_TRACKS).slice(0, 10);
}
