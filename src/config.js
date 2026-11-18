import fs from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
const envPath = path.join(root, '.env');
if (fs.existsSync(envPath)) process.loadEnvFile(envPath);

const env = process.env;

const positive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

// Accepts a bare ID, a spotify:playlist:ID URI or an open.spotify.com link.
function parsePlaylistId(value) {
  if (!value) return '';
  const match = String(value).match(/playlist[/:]([A-Za-z0-9]+)/);
  return match ? match[1] : String(value).trim();
}

function parseTrustProxy(value) {
  if (!value || value === '0' || value === 'false') return false;
  if (value === 'true') return true;
  const n = Number(value);
  return Number.isInteger(n) ? n : value;
}

const port = positive(env.PORT, 3000);

export const config = {
  port,
  publicUrl: (env.PUBLIC_URL || '').trim().replace(/\/$/, ''),
  djPin: (env.DJ_PIN || '').trim(),
  sessionSecret: env.SESSION_SECRET || '',
  trustProxy: parseTrustProxy(env.TRUST_PROXY),
  dbPath: path.resolve(root, env.DB_PATH || 'data/requests.db'),
  cooldownMinutes: positive(env.REQUEST_COOLDOWN_MINUTES, 5),
  ipMaxPerCooldown: positive(env.IP_MAX_PER_COOLDOWN, 10),
  maxQueue: positive(env.MAX_QUEUE, 25),
  // How often to re-read the Spotify playlist; tracks deleted there (e.g. in rekordbox) leave the queue. 0 = off.
  playlistSyncSeconds: env.PLAYLIST_SYNC_SECONDS === '0' ? 0 : Math.max(5, positive(env.PLAYLIST_SYNC_SECONDS, 15)),
  desktopNotifications: env.DESKTOP_NOTIFICATIONS !== '0',
  notificationSound: env.DESKTOP_NOTIFICATION_SOUND === '1',
  spotify: {
    mock: env.SPOTIFY_MOCK === '1',
    clientId: (env.SPOTIFY_CLIENT_ID || '').trim(),
    clientSecret: (env.SPOTIFY_CLIENT_SECRET || '').trim(),
    redirectUri: (env.SPOTIFY_REDIRECT_URI || `http://127.0.0.1:${port}/auth/callback`).trim(),
    playlistId: parsePlaylistId(env.SPOTIFY_PLAYLIST_ID),
    // Country code: search only returns tracks playable in this country.
    market: /^[A-Z]{2}$/.test((env.SPOTIFY_MARKET || '').trim().toUpperCase()) ? env.SPOTIFY_MARKET.trim().toUpperCase() : 'NL',
  },
};

export function configProblems() {
  const problems = [];
  if (!config.djPin) problems.push('DJ_PIN ontbreekt (pincode voor het DJ-dashboard).');
  if (!config.spotify.mock) {
    if (!config.spotify.clientId) problems.push('SPOTIFY_CLIENT_ID ontbreekt.');
    if (!config.spotify.clientSecret) problems.push('SPOTIFY_CLIENT_SECRET ontbreekt.');
    if (!config.spotify.playlistId) problems.push('SPOTIFY_PLAYLIST_ID ontbreekt.');
  }
  return problems;
}
