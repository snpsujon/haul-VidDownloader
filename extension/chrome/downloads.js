// The full Downloads page: every job this browser session knows about, plus recent history.
// Live: it redraws when the job list or the history changes.

const $ = (id) => document.getElementById(id);
const api = globalThis.browser || chrome;

const ACTIVE_STATES = ['queued', 'running', 'processing'];
let jobs = [];
let history = [];
let filter = 'all';
let settings = {};
let missing = new Set(); // saved files that were moved or deleted

(async () => {
  settings = await getSettings();
  ({ jobs = [] } = await api.storage.session.get('jobs'));
  ({ history = [] } = await api.storage.local.get('history'));
  // The old History page opens this one at #done.
  const start = location.hash.slice(1);
  if (['active', 'paused', 'done', 'failed'].includes(start)) {
    filter = start;
    document.querySelectorAll('[data-f]').forEach((x) => x.setAttribute('aria-selected', String(x.dataset.f === start)));
  }
  render();
  checkFiles();

  $('q').oninput = render;
  document.querySelectorAll('[data-f]').forEach((b) => (b.onclick = () => {
    filter = b.dataset.f;
    document.querySelectorAll('[data-f]').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
    render();
  }));
  $('pauseAll').onclick = () => {
    for (const j of jobs) if (j.engine === 'fetch' && ACTIVE_STATES.includes(j.state)) send({ cmd: 'pause', id: j.id });
  };
  $('resumeAll').onclick = async () => {
    for (const j of jobs) if (j.engine === 'fetch' && j.state === 'paused') await send({ cmd: 'resume', id: j.id });
  };
  $('clearDone').onclick = async () => {
    if (!confirm('Remove all finished and failed downloads from this list, including the history? The files stay where they are.')) return;
    await send({ cmd: 'clearFinished' });
    await api.storage.local.set({ history: [] });
  };
  $('openFolder').onclick = () => send({ cmd: 'openFolder', folder: settings.folder });

  api.storage.onChanged.addListener((c, area) => {
    if (area === 'session' && c.jobs) { jobs = c.jobs.newValue || []; render(); }
    if (area === 'local' && c.history) { history = c.history.newValue || []; render(); checkFiles(); }
    if (area === 'sync' && c.folder) settings.folder = c.folder.newValue;
  });
})();

function send(msg) {
  return api.runtime.sendMessage(msg).catch((e) => ({ ok: false, error: String(e?.message || e) }));
}

// Asks the helper which saved files still exist, so moved or deleted ones say so.
async function checkFiles() {
  const paths = [...new Set(history.map((h) => h.file).filter(Boolean))];
  if (!paths.length) return;
  const r = await send({ cmd: 'stat', paths });
  if (!r?.ok || !Array.isArray(r.exists)) return;
  missing = new Set(paths.filter((_, i) => !r.exists[i]));
  render();
}

function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(today) - start(d)) / 86400000);
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: diff < 7 ? 'long' : undefined, day: 'numeric', month: 'long', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}

// Jobs first (newest first), then history entries that aren't also a job.
function allItems() {
  const ids = new Set(jobs.map((j) => j.id));
  const past = history.filter((h) => !ids.has(h.id)).map((h) => ({ ...h, state: 'done', fromHistory: true }));
  return [...jobs, ...past];
}

function group(state) {
  if (ACTIVE_STATES.includes(state) || state === 'scheduled') return 'active';
  if (state === 'error' || state === 'cancelled') return 'failed';
  return state; // paused, done
}

function render() {
  const q = $('q').value.trim().toLowerCase();
  const all = allItems();
  const counts = { all: all.length, active: 0, paused: 0, done: 0, failed: 0 };
  for (const j of all) counts[group(j.state)] = (counts[group(j.state)] || 0) + 1;
  for (const k of Object.keys(counts)) { const n = $('n-' + k); if (n) n.textContent = counts[k] ? counts[k] : ''; }
  const items = all.filter((j) =>
    (filter === 'all' || group(j.state) === filter)
    && (!q || (j.title || '').toLowerCase().includes(q) || (j.host || '').toLowerCase().includes(q) || (j.url || '').toLowerCase().includes(q)));
  // Running and waiting downloads on top, then the rest by day.
  const out = [];
  let last = null;
  for (const j of items) {
    const now = ACTIVE_STATES.includes(j.state) || j.state === 'paused' || j.state === 'scheduled';
    const label = now ? 'In progress' : dayLabel(j.finished || j.created || Date.now());
    if (label !== last) { out.push(cell('daylabel', label)); last = label; }
    out.push(row(j));
  }
  $('rows').replaceChildren(...out);
  $('empty').hidden = items.length > 0;
  document.querySelector('.thead').hidden = !items.length;
  $('empty').textContent = all.length ? 'Nothing matches.' : 'No downloads yet. Paste a link in the Haul popup, or use the button on a video.';
  $('summary').textContent = counts.active
    ? `${counts.active} downloading now${counts.failed ? ` · ${counts.failed} failed` : ''}`
    : 'Everything Haul is saving on this PC, and what it saved recently.';
  const direct = jobs.filter((j) => j.engine === 'fetch');
  $('pauseAll').disabled = !direct.some((j) => ACTIVE_STATES.includes(j.state));
  $('resumeAll').disabled = !direct.some((j) => j.state === 'paused');
  $('clearDone').disabled = !jobs.some((j) => !ACTIVE_STATES.includes(j.state) && j.state !== 'paused' && j.state !== 'scheduled');
}

function cell(cls, text) {
  const d = document.createElement('div');
  if (cls) d.className = cls;
  if (text != null) d.textContent = text;
  return d;
}

const STATE_TEXT = {
  queued: 'Waiting', running: 'Downloading', processing: 'Finishing', paused: 'Paused', scheduled: 'Scheduled',
  done: 'Done', error: 'Failed', cancelled: 'Cancelled',
};

const ICONS = {
  video: '<path d="M3 6h13v12H3z"/><path d="M16 10l5-3v10l-5-3"/>',
  audio: '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
  file: '<path d="M14 3H6v18h12V7z"/><path d="M14 3v4h4"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  again: '<path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 21v-5h5"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
};
function svg(name) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
}
function iconBtn(name, title, onclick) {
  const b = document.createElement('button');
  b.className = 'iconbtn';
  b.title = title;
  b.setAttribute('aria-label', title);
  b.innerHTML = svg(name);
  b.onclick = () => onclick(b);
  return b;
}

function row(j) {
  const r = cell('trow');
  r.setAttribute('role', 'row');
  const active = ACTIVE_STATES.includes(j.state);
  const direct = j.engine === 'fetch';

  // Name, with an icon for video, audio or a file
  const kind = j.mode === 'audio' ? 'audio' : j.mode === 'file' ? 'file' : 'video';
  const nameBox = cell('namebox');
  const icon = cell('kind ' + kind);
  icon.innerHTML = svg(kind);
  const txt = cell('txt');
  const name = cell('name', j.title || j.url);
  name.title = j.title || j.url;
  const when = j.fromHistory && j.finished ? new Date(j.finished).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  const host = cell('host', [j.host, jobKind(j), when].filter(Boolean).join(' · '));
  host.title = host.textContent;
  txt.append(name, host);
  const gone = j.file && missing.has(j.file);
  if (gone) txt.append(cell('err', 'File moved or deleted'));
  if (j.state === 'error' && j.error) { const e = cell('err', j.error); e.title = j.error; txt.append(e); }
  else if (j.note) txt.append(cell('host', j.note));
  nameBox.append(icon, txt);

  const size = cell('size', j.size || '—');

  // Progress: a bar, then percent and speed or time left under it
  const prog = cell('prog');
  const bar = cell('pbar');
  const fill = document.createElement('i');
  bar.append(fill);
  const line2 = cell('line2');
  if (active || j.state === 'paused') {
    if (j.percent == null || j.state === 'processing') { if (j.state !== 'paused') bar.classList.add('indeterminate'); }
    else fill.style.width = j.percent + '%';
    const left = j.state === 'running' ? [j.speed, j.eta ? j.eta + ' left' : ''].filter(Boolean).join(' · ') : '';
    line2.append(cell('', j.percent != null ? Math.floor(j.percent) + '%' : j.state === 'processing' ? 'Finishing…' : ''), cell('', left));
  } else if (j.state === 'done') {
    bar.classList.add('full');
    line2.append(cell('', '100%'));
  } else if (j.state === 'scheduled') {
    line2.append(cell('', j.waitUntil ? 'Starts ' + new Date(j.waitUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Waiting for download hours'));
  } else {
    if (j.percent) fill.style.width = j.percent + '%';
    line2.append(cell('', j.percent ? `Stopped at ${Math.floor(j.percent)}%` : ''));
  }
  if (bar.classList.length > 1 || fill.style.width) prog.append(bar);
  prog.append(line2);

  const st = cell('', '');
  const pill = document.createElement('span');
  pill.className = 'st ' + j.state;
  pill.textContent = j.state === 'queued' && !j.waiting ? 'Starting' : (STATE_TEXT[j.state] || j.state);
  st.append(pill);

  // Actions: the main one as a button, the rest as small icons
  const acts = cell('acts');
  if (direct && (j.state === 'running' || j.state === 'queued')) acts.append(btn('Pause', () => send({ cmd: 'pause', id: j.id })));
  if (direct && j.state === 'paused') acts.append(btn('Resume', () => send({ cmd: 'resume', id: j.id }), true));
  if (j.state === 'scheduled') acts.append(btn('Start now', () => send({ cmd: 'startNow', id: j.id }), true));
  if (j.state === 'error' || j.state === 'cancelled') acts.append(btn('Retry', (b) => retry(j, b), true));
  if (j.state === 'error') acts.append(btn('Send report', () => window.open('report.html?id=' + encodeURIComponent(j.id), '_blank')));
  if (active || j.state === 'paused' || j.state === 'scheduled') acts.append(btn('Cancel', () => send({ cmd: 'cancel', id: j.id })));
  if (j.state === 'done' && j.file && !gone) {
    acts.append(btn(j.playlist ? 'Open folder' : 'Open', () => send({ cmd: 'open', path: j.file }), true));
    if (!j.playlist) acts.append(iconBtn('folder', 'Show in folder', () => send({ cmd: 'reveal', path: j.file })));
  }
  if (j.state === 'done') acts.append(iconBtn('again', 'Download again', (b) => again(j, b)));
  acts.append(iconBtn('copy', 'Copy link', async (b) => {
    await navigator.clipboard.writeText(j.url);
    b.classList.add('ok');
    b.title = 'Copied';
    setTimeout(() => { b.classList.remove('ok'); b.title = 'Copy link'; }, 1200);
  }));
  if (!active) acts.append(iconBtn('x', 'Remove from list (the file stays)', () => remove(j)));

  r.append(nameBox, size, prog, st, acts);
  return r;
}

function btn(text, onclick, primary) {
  const b = document.createElement('button');
  b.className = 'btn small' + (primary ? ' primary' : '');
  b.textContent = text;
  b.onclick = () => onclick(b);
  return b;
}

async function retry(j, b) {
  b.disabled = true;
  let r;
  if (j.fetch) r = await send({ cmd: 'resume', id: j.id });
  else if (j.engine === 'fetch') r = await send({ cmd: 'smartDownload', url: j.url });
  else {
    const opts = { quality: j.quality, audioFormat: j.audioFormat, playlist: j.playlist, start: j.start, end: j.end };
    r = await send({ cmd: 'download', url: j.url, mode: j.mode, title: j.title, opts });
  }
  if (!r?.ok) {
    b.disabled = false;
    b.textContent = r?.error === 'missing' || r?.error === 'notready' ? 'Helper not set up' : 'Failed';
    b.title = r?.error || '';
  }
}

async function again(j, b) {
  b.disabled = true;
  const opts = { quality: j.quality, audioFormat: j.audioFormat, playlist: j.playlist, start: j.start, end: j.end };
  const r = await send(j.engine === 'fetch'
    ? { cmd: 'smartDownload', url: j.url }
    : { cmd: 'download', url: j.url, mode: j.mode, title: j.title, opts });
  b.disabled = false;
  b.title = r?.ok ? 'Started' : (r?.error === 'missing' || r?.error === 'notready' ? 'Helper not set up' : r?.error || 'Failed');
  b.classList.toggle('ok', !!r?.ok);
}

async function remove(j) {
  if (j.fromHistory) {
    const { history: all = [] } = await api.storage.local.get('history');
    await api.storage.local.set({ history: all.filter((e) => e.id !== j.id) });
  } else {
    await send({ cmd: 'removeJob', id: j.id });
  }
}
