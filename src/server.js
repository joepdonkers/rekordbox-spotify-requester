import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express from 'express';
import QRCode from 'qrcode';
import { config, configProblems } from './config.js';
import * as store from './db.js';
import * as spotify from './spotify.js';
import { desktopNotificationsEnabled, notifyDesktop } from './notify.js';

const problems = configProblems();
if (problems.length) {
  console.error('\nKan niet starten. Vul .env aan (zie .env.example):\n');
  for (const p of problems) console.error(`  - ${p}`);
  console.error('');
  process.exit(1);
}

if (!config.sessionSecret) {
  config.sessionSecret = crypto.randomBytes(32).toString('hex');
  console.warn('SESSION_SECRET ontbreekt: je moet na elke herstart opnieuw inloggen op het dashboard.');
}

const PUBLIC_DIR = path.join(import.meta.dirname, '..', 'public');
const DAY = 24 * 60 * 60 * 1000;

if (!store.getSetting('event_code')) store.setSetting('event_code', newEventCode());
if (store.getSetting('requests_open') == null) store.setSetting('requests_open', '1');

const app = express();
app.set('trust proxy', config.trustProxy);
app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));
app.use(cookieParser());
app.use('/static', express.static(PUBLIC_DIR, { maxAge: 0 }));

// --- helpers --------------------------------------------------------------

function newEventCode() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(6), (b) => alphabet[b % alphabet.length]).join('');
}

const clientIp = (req) => (req.ip || req.socket.remoteAddress || '').replace(/^::ffff:/, '');

function deviceId(req, res) {
  let id = req.cookies.rid;
  if (!id || !/^[0-9a-f-]{36}$/.test(id)) {
    id = crypto.randomUUID();
    res.cookie('rid', id, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 30 * DAY });
  }
  return id;
}

function cleanName(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 30);
}

function waitText(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m ? `${m}:${String(s).padStart(2, '0')} min` : `${s} sec`;
}

// Best guess at this machine's address on the local network (prefers home/venue Wi-Fi ranges).
function lanAddress() {
  const ips = Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))
    .map((i) => i.address);
  return ips.find((ip) => ip.startsWith('192.168.')) ?? ips.find((ip) => ip.startsWith('10.')) ?? ips[0] ?? null;
}

function guestUrl(req) {
  let base = config.publicUrl;
  if (!base) {
    // A QR code pointing at localhost is useless on a guest's phone, so swap in the LAN address.
    const host = req.get('host') ?? '';
    const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(host);
    const lan = isLocal ? lanAddress() : null;
    base = lan ? `${req.protocol}://${lan}:${config.port}` : `${req.protocol}://${host}`;
  }
  return `${base}/r/${store.getSetting('event_code')}`;
}

// Minutes between requests per phone. Set live from the dashboard; .env is only the starting value.
const COOLDOWN_STEPS = [0, 1, 2, 3, 5, 10, 15, 20, 30, 45, 60];
function cooldownMinutes() {
  const stored = store.getSetting('cooldown_minutes');
  return stored == null ? config.cooldownMinutes : Number(stored);
}

// How long this device/IP still has to wait ({ seconds: 0 } if it may request now).
function cooldown(device, ip) {
  const windowMs = cooldownMinutes() * 60 * 1000;
  const now = Date.now();
  const since = now - windowMs;
  const last = store.lastRequestAtByDevice(device, since);
  if (last) return { seconds: Math.ceil((last + windowMs - now) / 1000), reason: 'device' };
  // Everyone on the venue Wi-Fi shares one IP, so the IP limit is loose on purpose.
  const times = store.requestTimesByIp(ip, since);
  if (times.length >= config.ipMaxPerCooldown) {
    return { seconds: Math.ceil((times[times.length - config.ipMaxPerCooldown] + windowMs - now) / 1000), reason: 'network' };
  }
  return { seconds: 0, reason: null };
}

function eventProblem(code) {
  if (!code || code !== store.getSetting('event_code')) {
    return { status: 404, error: 'Deze link werkt niet (meer). Scan de QR-code bij de DJ opnieuw.' };
  }
  if (store.getSetting('requests_open') !== '1') {
    return { status: 403, error: 'De DJ neemt op dit moment geen verzoekjes aan.' };
  }
  if (!spotify.isConnected()) {
    return { status: 503, error: 'Verzoekjes staan nog niet klaar. Probeer het zo nog eens.' };
  }
  return null;
}

// Tiny fixed-window limiter for cheap endpoints (search, login).
function windowLimiter({ max, windowMs }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, v] of hits) if (v.reset < now) hits.delete(key);
  }, windowMs).unref();
  return (key) => {
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.reset < now) {
      hits.set(key, { count: 1, reset: now + windowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= max;
  };
}

const searchLimit = windowLimiter({ max: 40, windowMs: 60 * 1000 });
const loginLimit = windowLimiter({ max: 10, windowMs: 10 * 60 * 1000 });

// Run queue mutations one at a time so two people adding the same song can't both add it.
let chain = Promise.resolve();
function serial(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

function spotifyFailure(res, err) {
  console.error(err);
  const message =
    err.status === 429 ? 'Spotify is even druk. Probeer het over een minuut nog eens.' : 'Spotify gaf een fout. Probeer het nog eens.';
  return res.status(502).json({ error: message });
}

// --- live updates for the dashboard (server-sent events) ------------------

const streams = new Set();
function broadcast() {
  for (const res of streams) res.write(`event: update\ndata: ${Date.now()}\n\n`);
}
setInterval(() => {
  for (const res of streams) res.write(': ping\n\n');
}, 25 * 1000).unref();

// --- guest ----------------------------------------------------------------

app.get('/', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

app.get('/r/:code', (req, res) => {
  deviceId(req, res);
  res.sendFile(path.join(PUBLIC_DIR, 'guest.html'));
});

app.get('/api/guest/status', (req, res) => {
  const problem = eventProblem(String(req.query.code || ''));
  if (problem) return res.status(problem.status).json({ error: problem.error });
  const wait = cooldown(deviceId(req, res), clientIp(req));
  res.json({ ok: true, cooldownSeconds: wait.seconds, cooldownReason: wait.reason, cooldownMinutes: cooldownMinutes() });
});

app.get('/api/guest/search', async (req, res) => {
  const problem = eventProblem(String(req.query.code || ''));
  if (problem) return res.status(problem.status).json({ error: problem.error });
  if (!searchLimit(clientIp(req))) return res.status(429).json({ error: 'Rustig aan met zoeken, probeer het zo nog eens.' });

  const q = String(req.query.q || '').trim().slice(0, 200);
  if (q.length < 2) return res.json({ tracks: [] });

  try {
    const linked = q.match(/(?:open\.spotify\.com\/(?:intl-[a-z]+\/)?track\/|spotify:track:)([A-Za-z0-9]{22})/);
    const tracks = linked ? [await spotify.getTrack(linked[1])] : await spotify.searchTracks(q);
    res.json({ tracks });
  } catch (err) {
    if (err.status === 404) return res.json({ tracks: [] });
    spotifyFailure(res, err);
  }
});

app.post('/api/guest/request', async (req, res) => {
  const code = String(req.body?.code || '');
  const problem = eventProblem(code);
  if (problem) return res.status(problem.status).json({ error: problem.error });

  const name = cleanName(req.body?.name);
  if (!name) return res.status(400).json({ error: 'Vul je naam in.' });
  const trackId = String(req.body?.trackId || '');
  if (!/^[A-Za-z0-9]{22}$/.test(trackId)) return res.status(400).json({ error: 'Kies een nummer uit de lijst.' });

  const device = deviceId(req, res);
  const ip = clientIp(req);
  const cooldownTotal = cooldownMinutes() * 60;

  try {
    const result = await serial(async () => {
      const wait = cooldown(device, ip);
      if (wait.seconds > 0) {
        return {
          status: 429,
          body: {
            error: `Je kunt over ${waitText(wait.seconds)} weer een nummer aanvragen.`,
            cooldownSeconds: wait.seconds,
            cooldownReason: wait.reason,
          },
        };
      }

      const existing = store.findQueuedByTrack(trackId);
      if (existing) {
        store.addRequester(existing.id, name, device, ip);
        return {
          status: 200,
          body: {
            ok: true,
            duplicate: true,
            count: store.requesterCount(existing.id),
            track: { title: existing.title, artists: existing.artists, albumArt: existing.album_art },
            cooldownSeconds: cooldownTotal,
          },
        };
      }

      if (store.countQueued() >= config.maxQueue) {
        return { status: 429, body: { error: 'De wachtrij zit vol. Probeer het over een paar minuten nog eens.' } };
      }

      const track = await spotify.getTrack(trackId);
      await spotify.addToPlaylist(track.uri);
      const id = store.insertRequest(track, code);
      store.addRequester(id, name, device, ip);
      return {
        status: 200,
        body: { ok: true, duplicate: false, count: 1, track, cooldownSeconds: cooldownTotal },
      };
    });

    if (result.status === 200) {
      broadcast();
      const { track, duplicate, count } = result.body;
      notifyDesktop({
        title: `🎧 ${track.title} – ${track.artists}`,
        body: duplicate
          ? `Nog een aanvraag, van ${name} (${count}×)`
          : `Aangevraagd door ${name}. Refresh je playlist in rekordbox.`,
      });
    }
    res.status(result.status).json(result.body);
  } catch (err) {
    spotifyFailure(res, err);
  }
});

// --- DJ auth --------------------------------------------------------------

const djToken = () => crypto.createHmac('sha256', config.sessionSecret).update(`dj:${config.djPin}`).digest('hex');

function isDj(req) {
  const given = Buffer.from(String(req.cookies.dj || ''));
  const expected = Buffer.from(djToken());
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function requireDj(req, res, next) {
  if (isDj(req)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Log eerst in.' });
  return res.redirect('/dj');
}

app.post('/api/dj/login', (req, res) => {
  if (!loginLimit(clientIp(req))) return res.status(429).json({ error: 'Te veel pogingen. Wacht 10 minuten.' });
  const given = crypto.createHash('sha256').update(String(req.body?.pin || '')).digest();
  const expected = crypto.createHash('sha256').update(config.djPin).digest();
  if (!crypto.timingSafeEqual(given, expected)) return res.status(401).json({ error: 'Verkeerde pincode.' });
  // 'lax', not 'strict': the redirect back from Spotify's login page must still carry this cookie.
  res.cookie('dj', djToken(), { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 30 * DAY });
  res.json({ ok: true });
});

app.post('/api/dj/logout', (req, res) => {
  res.clearCookie('dj');
  res.json({ ok: true });
});

// --- DJ dashboard ---------------------------------------------------------

app.get('/dj', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'dj.html')));

app.get('/api/dj/state', requireDj, async (req, res) => {
  const url = guestUrl(req);
  res.json({
    open: store.getSetting('requests_open') === '1',
    spotifyConnected: spotify.isConnected(),
    mock: spotify.isMock(),
    guestUrl: url,
    qrSvg: await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }),
    cooldownMinutes: cooldownMinutes(),
    cooldownSteps: COOLDOWN_STEPS,
    maxQueue: config.maxQueue,
    desktopNotifications: desktopNotificationsEnabled(),
    playlistSync: { seconds: config.playlistSyncSeconds, error: playlistSync.error },
    queued: store.listQueued(),
    recent: store.listRecent(20),
  });
});

app.get('/api/dj/stream', requireDj, (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  streams.add(res);
  req.on('close', () => streams.delete(res));
});

function requestAction(handler) {
  return async (req, res) => {
    const request = store.getRequest(Number(req.params.id));
    if (!request) return res.status(404).json({ error: 'Verzoek niet gevonden.' });
    try {
      const result = await serial(() => handler(request));
      if (result?.error) return res.status(result.status ?? 400).json({ error: result.error });
      broadcast();
      res.json({ ok: true });
    } catch (err) {
      spotifyFailure(res, err);
    }
  };
}

async function takeOut(request, status) {
  if (request.status !== 'queued') return { status: 409, error: 'Dit nummer staat niet meer in de wachtrij.' };
  await spotify.removeFromPlaylist(request.track_uri);
  store.setStatus(request.id, status);
}

app.post('/api/dj/requests/:id/played', requireDj, requestAction((r) => takeOut(r, 'played')));
app.post('/api/dj/requests/:id/remove', requireDj, requestAction((r) => takeOut(r, 'removed')));

app.post(
  '/api/dj/requests/:id/requeue',
  requireDj,
  requestAction(async (request) => {
    if (request.status === 'queued') return { status: 409, error: 'Staat al in de wachtrij.' };
    if (store.findQueuedByTrack(request.track_id)) return { status: 409, error: 'Dit nummer is opnieuw aangevraagd en staat al in de wachtrij.' };
    await spotify.addToPlaylist(request.track_uri);
    store.requeue(request.id);
  }),
);

app.post('/api/dj/open', requireDj, (req, res) => {
  store.setSetting('requests_open', req.body?.open ? '1' : '0');
  broadcast();
  res.json({ ok: true });
});

app.post('/api/dj/cooldown', requireDj, (req, res) => {
  const minutes = Number(req.body?.minutes);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 120) {
    return res.status(400).json({ error: 'Kies een wachttijd tussen 0 en 120 minuten.' });
  }
  store.setSetting('cooldown_minutes', minutes);
  broadcast();
  res.json({ ok: true });
});

app.post('/api/dj/test-notification', requireDj, (req, res) => {
  if (!desktopNotificationsEnabled()) return res.status(400).json({ error: 'Windows-meldingen staan uit (DESKTOP_NOTIFICATIONS=0) of dit is geen Windows.' });
  notifyDesktop({ title: '🎧 Testmelding', body: 'Zo ziet een nieuw verzoek eruit. Klik om het dashboard te openen.' });
  res.json({ ok: true });
});

app.post('/api/dj/new-link', requireDj, (req, res) => {
  store.setSetting('event_code', newEventCode());
  broadcast();
  res.json({ ok: true });
});

app.post('/api/dj/clear', requireDj, async (req, res) => {
  try {
    await serial(async () => {
      for (const r of store.listQueued()) {
        await spotify.removeFromPlaylist(r.uri);
        store.setStatus(r.id, 'removed');
      }
    });
    broadcast();
    res.json({ ok: true });
  } catch (err) {
    broadcast();
    spotifyFailure(res, err);
  }
});

// --- Spotify koppelen -----------------------------------------------------

app.get('/auth/login', requireDj, (req, res) => {
  if (spotify.isMock()) return res.redirect('/dj');
  const state = crypto.randomBytes(16).toString('hex');
  res.cookie('spotify_state', state, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 10 * 60 * 1000 });
  res.redirect(spotify.authorizeUrl(state));
});

app.get('/auth/callback', requireDj, async (req, res) => {
  const { code, state, error } = req.query;
  res.clearCookie('spotify_state');
  if (error) return res.redirect(`/dj?spotify=${encodeURIComponent(String(error))}`);
  if (!state || state !== req.cookies.spotify_state) return res.redirect('/dj?spotify=state');
  try {
    await spotify.exchangeCode(String(code));
    broadcast();
    res.redirect('/dj?spotify=ok');
  } catch (err) {
    console.error(err);
    res.redirect('/dj?spotify=token');
  }
});

app.post('/api/dj/spotify/disconnect', requireDj, (req, res) => {
  spotify.disconnect();
  broadcast();
  res.json({ ok: true });
});

// --- playlist sync ----------------------------------------------------------
// Tracks deleted from the Spotify playlist elsewhere (e.g. in rekordbox) leave the queue as "played".

const SYNC_GRACE_MS = 60 * 1000; // a just-added track may not show up in Spotify's playlist read yet
const playlistSync = { error: null, running: false };

async function syncPlaylist() {
  if (playlistSync.running || !spotify.isConnected()) return;
  playlistSync.running = true;
  try {
    const removed = await serial(async () => {
      const queued = store.listQueued();
      if (!queued.length) return 0;
      const inPlaylist = await spotify.getPlaylistUris();
      const cutoff = Date.now() - SYNC_GRACE_MS;
      let count = 0;
      for (const r of queued) {
        if (r.createdAt > cutoff || inPlaylist.has(r.uri)) continue;
        store.setStatus(r.id, 'played', 'playlist');
        count += 1;
      }
      return count;
    });
    const hadError = playlistSync.error;
    playlistSync.error = null;
    if (removed) console.log(`Playlist-sync: ${removed} nummer(s) niet meer in de playlist, uit de wachtrij gehaald.`);
    if (removed || hadError) broadcast();
  } catch (err) {
    const message = err.status === 429 ? 'Spotify vraagt om even te wachten.' : 'Playlist ophalen bij Spotify mislukt.';
    if (playlistSync.error !== message) {
      console.error(err);
      playlistSync.error = message;
      broadcast();
    }
  } finally {
    playlistSync.running = false;
  }
}

if (spotify.isMock()) spotify.mockSeedPlaylist(store.listQueued().map((r) => r.uri));
if (config.playlistSyncSeconds) setInterval(syncPlaylist, config.playlistSyncSeconds * 1000).unref();

if (spotify.isMock()) {
  // Test helper: simulate deleting a track in rekordbox.
  app.post('/api/dj/mock/delete-from-playlist/:id', requireDj, (req, res) => {
    const request = store.getRequest(Number(req.params.id));
    if (!request) return res.status(404).json({ error: 'Verzoek niet gevonden.' });
    spotify.mockDeleteFromPlaylist(request.track_uri);
    res.json({ ok: true });
  });
}

// --- start ----------------------------------------------------------------

app.listen(config.port, () => {
  const lan = lanAddress();
  console.log(`\nVerzoekjes-app draait${spotify.isMock() ? ' (MOCK-modus, geen echte Spotify)' : ''}`);
  console.log(`  DJ-dashboard:  http://127.0.0.1:${config.port}/dj`);
  if (lan) console.log(`  Op je wifi:    http://${lan}:${config.port}/dj`);
  console.log('');
});
