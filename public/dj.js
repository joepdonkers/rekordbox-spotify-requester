const $ = (id) => document.getElementById(id);
const NEW_MS = 3 * 60 * 1000;

let state = null;
let knownIds = null;
let stream = null;
let toastTimer = null;
let wakeLock = null;

// --- helpers --------------------------------------------------------------

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    showLogin();
    throw new Error(data.error || 'Log eerst in.');
  }
  if (!res.ok) throw new Error(data.error || 'Er ging iets mis.');
  return data;
}

const post = (path, body = {}) => api(path, { method: 'POST', body: JSON.stringify(body) });

function toast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3500);
}

const clock = (ms) => new Date(ms).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });

function ago(ms) {
  const min = Math.floor((Date.now() - ms) / 60000);
  if (min < 1) return 'net';
  if (min < 60) return `${min} min geleden`;
  return `${Math.floor(min / 60)} u ${min % 60} min geleden`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function artNode(r) {
  if (r.albumArt) {
    const img = el('img', 'art');
    img.src = r.albumArt;
    img.alt = '';
    img.loading = 'lazy';
    return img;
  }
  return el('div', 'art', '♪');
}

// --- rendering ------------------------------------------------------------

function whoLine(r, { showTime }) {
  const who = el('div', 'who');
  const [first, ...rest] = r.requesters;
  if (Date.now() - r.createdAt < NEW_MS && r.status === 'queued') who.append(el('span', 'badge', 'NIEUW'));
  if (r.requesters.length > 1) who.append(el('span', 'badge count', `${r.requesters.length}×`));
  who.append(el('strong', null, first?.name ?? 'Onbekend'));
  if (rest.length) who.append(` + ${rest.map((p) => p.name).join(', ')}`);
  if (showTime && first) who.append(el('span', 'time', ` · ${clock(first.at)} (${ago(first.at)})`));
  return who;
}

function actionButton(label, className, title, onClick) {
  const b = el('button', className, label);
  b.type = 'button';
  b.title = title;
  b.setAttribute('aria-label', title);
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await onClick();
    } catch (err) {
      toast(err.message, true);
      b.disabled = false;
    }
  });
  return b;
}

function renderQueue(items, fresh) {
  const list = $('queue');
  if (!items.length) {
    list.replaceChildren(el('li', 'empty', 'Nog geen verzoekjes. Hang de QR-code op en wacht maar af.'));
    return;
  }
  list.replaceChildren(
    ...items.map((r, i) => {
      const li = el('li', 'req');
      if (Date.now() - r.createdAt < NEW_MS) li.classList.add('is-new');
      if (fresh.has(r.id)) li.classList.add('flash');

      const text = el('div', 'track-text');
      text.append(el('div', 'track-title', r.title), el('div', 'track-artist', r.artists), whoLine(r, { showTime: true }));

      const actions = el('div', 'req-actions');
      actions.append(actionButton('Weg', null, 'Uit de wachtrij en de Spotify-playlist halen', () => post(`/api/dj/requests/${r.id}/remove`)));

      li.append(el('span', 'pos', String(i + 1)), artNode(r), text, actions);
      return li;
    }),
  );
}

function renderRecent(items) {
  const list = $('recent');
  if (!items.length) {
    list.replaceChildren(el('li', 'empty', 'Hier komen nummers die je weghaalt.'));
    return;
  }
  list.replaceChildren(
    ...items.map((r) => {
      const li = el('li', 'req');
      const text = el('div', 'track-text');
      const status =
        r.removedBy === 'playlist'
          ? `uit de playlist verwijderd (rekordbox/Spotify) om ${clock(r.updatedAt)}`
          : r.status === 'played'
            ? `gedraaid om ${clock(r.updatedAt)}`
            : `weggehaald om ${clock(r.updatedAt)}`;
      text.append(el('div', 'track-title', r.title), el('div', 'track-artist', r.artists), whoLine(r, { showTime: false }), el('div', 'status', status));
      const actions = el('div', 'req-actions');
      actions.append(actionButton('↺', null, 'Terugzetten in de wachtrij', () => post(`/api/dj/requests/${r.id}/requeue`)));
      li.append(artNode(r), text, actions);
      return li;
    }),
  );
}

function render() {
  const s = state;
  const ids = new Set(s.queued.map((r) => r.id));
  const fresh = knownIds ? new Set([...ids].filter((id) => !knownIds.has(id))) : new Set();
  knownIds = ids;

  const openPill = $('open-pill');
  openPill.className = `pill ${s.open ? 'on' : 'off'}`;
  openPill.lastElementChild.textContent = s.open ? 'Verzoekjes open' : 'Gepauzeerd';
  const toggle = $('toggle-open');
  toggle.textContent = s.open ? 'Pauzeren' : 'Openzetten';
  toggle.className = s.open ? '' : 'primary';

  $('count-pill').textContent = `${s.queued.length} / ${s.maxQueue} in wachtrij`;
  $('cd-label').textContent = s.cooldownMinutes === 0 ? 'Geen wachttijd' : `1 per ${s.cooldownMinutes} min`;
  $('cd-down').disabled = !s.cooldownSteps.some((m) => m < s.cooldownMinutes);
  $('cd-up').disabled = !s.cooldownSteps.some((m) => m > s.cooldownMinutes);
  $('mock-pill').hidden = !s.mock;
  $('spotify-banner').hidden = s.spotifyConnected;
  $('disconnect').hidden = s.mock || !s.spotifyConnected;
  $('test-notification').hidden = !s.desktopNotifications;
  $('queue-sub').textContent = s.playlistSync.seconds
    ? 'zelfde volgorde als je playlist · verwijderen in rekordbox werkt ook'
    : 'zelfde volgorde als je playlist';
  $('sync-banner').hidden = !s.playlistSync.error;
  $('sync-banner').textContent = s.playlistSync.error
    ? `${s.playlistSync.error} Nummers die je in rekordbox verwijdert, verdwijnen nu niet vanzelf van het dashboard.`
    : '';

  $('qr').innerHTML = s.qrSvg; // generated server-side by the qrcode library
  $('guest-link').textContent = s.guestUrl;
  $('limits').textContent = `Limieten: ${
    s.cooldownMinutes === 0 ? 'geen wachttijd per telefoon' : `1 verzoek per ${s.cooldownMinutes} min per telefoon`
  }, maximaal ${s.maxQueue} nummers in de wachtrij. Wachttijd aanpassen kan bovenaan met − en +.`;

  renderQueue(s.queued, fresh);
  renderRecent(s.recent);
  $('recent-count').textContent = s.recent.length ? ` (${s.recent.length})` : '';

  const newCount = s.queued.filter((r) => Date.now() - r.createdAt < NEW_MS).length;
  document.title = newCount ? `(${newCount}) Verzoekjes · DJ` : 'Verzoekjes · DJ';
  if (fresh.size) {
    toast(fresh.size === 1 ? 'Nieuw verzoek! Refresh je playlist in rekordbox.' : `${fresh.size} nieuwe verzoeken! Refresh in rekordbox.`);
    navigator.vibrate?.(150);
  }
}

// --- data -----------------------------------------------------------------

async function load() {
  state = await api('/api/dj/state');
  showApp();
  render();
}

function connectStream() {
  stream?.close();
  stream = new EventSource('/api/dj/stream');
  const pill = $('conn-pill');
  stream.addEventListener('open', () => {
    pill.className = 'pill on';
    pill.lastElementChild.textContent = 'Live';
  });
  stream.addEventListener('update', () => load().catch(() => {}));
  stream.addEventListener('error', () => {
    pill.className = 'pill off';
    pill.lastElementChild.textContent = 'Verbinding kwijt…';
  });
}

async function keepAwake() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock.request('screen');
  } catch {
    /* not supported or denied: fine */
  }
}

// --- screens --------------------------------------------------------------

function showLogin() {
  stream?.close();
  $('app').hidden = true;
  $('login').hidden = false;
  $('pin').focus();
}

function showApp() {
  if (!$('app').hidden) return;
  $('login').hidden = true;
  $('app').hidden = false;
  connectStream();
  keepAwake();
}

// --- events ---------------------------------------------------------------

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').textContent = '';
  try {
    await post('/api/dj/login', { pin: $('pin').value });
    $('pin').value = '';
    await load();
  } catch (err) {
    $('login-error').textContent = err.message;
  }
});

$('toggle-open').addEventListener('click', () => post('/api/dj/open', { open: !state.open }).catch((err) => toast(err.message, true)));

$('copy-link').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(state.guestUrl);
    toast('Link gekopieerd.');
  } catch {
    toast('Kopiëren lukt niet, selecteer de link met de hand.', true);
  }
});

$('new-link').addEventListener('click', async () => {
  if (!confirm('Nieuwe link maken? De oude QR-code werkt daarna niet meer.')) return;
  await post('/api/dj/new-link').catch((err) => toast(err.message, true));
});

async function stepCooldown(direction) {
  const steps = state.cooldownSteps;
  const next =
    direction > 0 ? steps.find((m) => m > state.cooldownMinutes) : [...steps].reverse().find((m) => m < state.cooldownMinutes);
  if (next == null) return;
  try {
    await post('/api/dj/cooldown', { minutes: next });
    toast(next === 0 ? 'Geen wachttijd meer tussen verzoeken.' : `Wachttijd nu ${next} min per telefoon.`);
  } catch (err) {
    toast(err.message, true);
  }
}

$('cd-down').addEventListener('click', () => stepCooldown(-1));
$('cd-up').addEventListener('click', () => stepCooldown(1));

$('test-notification').addEventListener('click', async () => {
  try {
    await post('/api/dj/test-notification');
    toast('Testmelding verstuurd. Niks gezien? Check "Niet storen" in Windows.');
  } catch (err) {
    toast(err.message, true);
  }
});

$('clear').addEventListener('click', async () => {
  if (!confirm(`Alle ${state.queued.length} nummers uit de wachtrij én de Spotify-playlist halen?`)) return;
  await post('/api/dj/clear').catch((err) => toast(err.message, true));
});

$('disconnect').addEventListener('click', async () => {
  if (!confirm('Spotify ontkoppelen? Gasten kunnen dan niks meer aanvragen tot je opnieuw koppelt.')) return;
  await post('/api/dj/spotify/disconnect').catch((err) => toast(err.message, true));
});

$('logout').addEventListener('click', async () => {
  await post('/api/dj/logout').catch(() => {});
  showLogin();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    keepAwake();
    load().catch(() => {});
  }
});

// Keep "NIEUW" badges and "x min geleden" honest without a server push.
setInterval(() => state && render(), 30 * 1000);

// --- start ----------------------------------------------------------------

const spotifyResult = new URLSearchParams(location.search).get('spotify');
if (spotifyResult) {
  const banner = $('flash-banner');
  banner.hidden = false;
  banner.classList.toggle('error', spotifyResult !== 'ok');
  banner.textContent =
    spotifyResult === 'ok' ? 'Spotify is gekoppeld. Gasten kunnen nu aanvragen.' : `Spotify koppelen mislukt (${spotifyResult}). Probeer het opnieuw.`;
  history.replaceState(null, '', '/dj');
}

load().catch(() => {});
