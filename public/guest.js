const code = location.pathname.split('/').filter(Boolean)[1] ?? '';
const $ = (id) => document.getElementById(id);

const els = {
  loading: $('loading'),
  blocked: $('blocked'),
  blockedText: $('blocked-text'),
  form: $('form'),
  name: $('name'),
  q: $('q'),
  hint: $('hint'),
  results: $('results'),
  done: $('done'),
  doneEmoji: $('done-emoji'),
  doneTitle: $('done-title'),
  doneText: $('done-text'),
  cooldownLine: $('cooldown-line'),
  countdown: $('countdown'),
  again: $('again'),
  dialog: $('confirm'),
  confirmArt: $('confirm-art'),
  confirmTitle: $('confirm-title'),
  confirmArtist: $('confirm-artist'),
  confirmName: $('confirm-name'),
  confirmError: $('confirm-error'),
  send: $('send'),
};

let selected = null;
let searchSeq = 0;
let searchTimer = null;
let countdownTimer = null;

// --- helpers --------------------------------------------------------------

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Er ging iets mis. Probeer het nog eens.'), { data, status: res.status });
  return data;
}

function show(section) {
  for (const el of [els.loading, els.blocked, els.form, els.done]) el.hidden = el !== section;
}

function setHint(text, isError = false) {
  els.hint.textContent = text;
  els.hint.classList.toggle('error', isError);
}

function artNode(track, className = 'art') {
  if (track.albumArt) {
    const img = document.createElement('img');
    img.className = className;
    img.src = track.albumArt;
    img.alt = '';
    img.loading = 'lazy';
    return img;
  }
  const div = document.createElement('div');
  div.className = className;
  div.textContent = '♪';
  return div;
}

const storage = {
  get(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* private mode: fine */
    }
  },
};

// --- screens --------------------------------------------------------------

function showBlocked(message) {
  els.blockedText.textContent = message;
  show(els.blocked);
}

function showForm() {
  show(els.form);
  els.again.hidden = true;
  (els.name.value ? els.q : els.name).focus();
}

function startCountdown(seconds) {
  clearInterval(countdownTimer);
  const end = Date.now() + seconds * 1000;
  const tick = () => {
    const left = Math.max(0, Math.round((end - Date.now()) / 1000));
    els.countdown.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    if (left === 0) {
      clearInterval(countdownTimer);
      els.cooldownLine.hidden = true;
      els.again.hidden = false;
    }
  };
  els.cooldownLine.hidden = false;
  els.again.hidden = true;
  tick();
  countdownTimer = setInterval(tick, 1000);
}

function showDone({ duplicate, count, track, cooldownSeconds }) {
  els.doneEmoji.textContent = duplicate ? '🙌' : '🎉';
  els.doneTitle.textContent = duplicate ? 'Stond er al in!' : 'Staat erin!';
  els.doneText.textContent = duplicate
    ? `${track.title} van ${track.artists} was al aangevraagd. Je naam staat er nu ook bij (${count}× aangevraagd).`
    : `${track.title} van ${track.artists} staat in de wachtrij van de DJ.`;
  show(els.done);
  startCountdown(cooldownSeconds);
}

function showCooldown(seconds, reason) {
  els.doneEmoji.textContent = '⏳';
  els.doneTitle.textContent = 'Even wachten';
  els.doneText.textContent =
    reason === 'network'
      ? 'Er worden via dit netwerk net heel veel nummers aangevraagd. Probeer het zo nog eens, of zet je wifi uit.'
      : 'Je hebt net al een nummer aangevraagd.';
  show(els.done);
  startCountdown(seconds);
}

// --- search ---------------------------------------------------------------

function renderResults(tracks) {
  els.results.replaceChildren(
    ...tracks.map((track) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'result';

      const text = document.createElement('div');
      text.className = 'track-text';
      const title = document.createElement('div');
      title.className = 'track-title';
      title.textContent = track.title;
      const artist = document.createElement('div');
      artist.className = 'track-artist';
      if (track.explicit) {
        const e = document.createElement('span');
        e.className = 'explicit';
        e.textContent = 'E';
        artist.append(e);
      }
      artist.append(track.artists);
      text.append(title, artist);

      btn.append(artNode(track), text);
      btn.addEventListener('click', () => openConfirm(track));
      li.append(btn);
      return li;
    }),
  );
}

async function runSearch() {
  const q = els.q.value.trim();
  const seq = ++searchSeq;
  if (q.length < 2) {
    renderResults([]);
    setHint('');
    return;
  }
  setHint('Zoeken…');
  try {
    const { tracks } = await api(`/api/guest/search?code=${encodeURIComponent(code)}&q=${encodeURIComponent(q)}`);
    if (seq !== searchSeq) return;
    renderResults(tracks);
    setHint(tracks.length ? 'Tik op een nummer om het aan te vragen.' : 'Niks gevonden. Probeer een andere zoekterm.');
  } catch (err) {
    if (seq !== searchSeq) return;
    if ([403, 404, 503].includes(err.status)) return showBlocked(err.message);
    setHint(err.message, true);
  }
}

els.q.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 350);
});

els.q.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    clearTimeout(searchTimer);
    runSearch();
    els.q.blur();
  }
});

els.name.addEventListener('input', () => storage.set('requester-name', els.name.value));
els.name.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') els.q.focus();
});

// --- confirm + send -------------------------------------------------------

function openConfirm(track) {
  const name = els.name.value.trim();
  if (!name) {
    setHint('Vul eerst je naam in.', true);
    els.name.focus();
    return;
  }
  selected = track;
  els.confirmArt.replaceWith((els.confirmArt = artNode(track)));
  els.confirmArt.id = 'confirm-art';
  els.confirmTitle.textContent = track.title;
  els.confirmArtist.textContent = track.artists;
  els.confirmName.textContent = `Aangevraagd door ${name}`;
  els.confirmError.textContent = '';
  els.send.disabled = false;
  els.dialog.showModal();
}

$('cancel').addEventListener('click', () => els.dialog.close());

els.send.addEventListener('click', async () => {
  if (!selected) return;
  els.send.disabled = true;
  els.confirmError.textContent = '';
  try {
    const result = await api('/api/guest/request', {
      method: 'POST',
      body: JSON.stringify({ code, name: els.name.value.trim(), trackId: selected.id }),
    });
    els.dialog.close();
    els.q.value = '';
    renderResults([]);
    setHint('');
    showDone(result);
  } catch (err) {
    if (err.data?.cooldownSeconds) {
      els.dialog.close();
      return showCooldown(err.data.cooldownSeconds, err.data.cooldownReason);
    }
    if ([403, 404, 503].includes(err.status)) {
      els.dialog.close();
      return showBlocked(err.message);
    }
    els.confirmError.textContent = err.message;
    els.send.disabled = false;
  }
});

els.again.addEventListener('click', init);
$('retry').addEventListener('click', init);

// --- start ----------------------------------------------------------------

async function init() {
  show(els.loading);
  els.name.value = storage.get('requester-name') ?? '';
  try {
    const status = await api(`/api/guest/status?code=${encodeURIComponent(code)}`);
    if (status.cooldownSeconds > 0) return showCooldown(status.cooldownSeconds, status.cooldownReason);
    showForm();
  } catch (err) {
    showBlocked(err.message);
  }
}

init();
