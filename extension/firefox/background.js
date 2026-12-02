// Background page (Firefox): talks to the desktop helper over native messaging and keeps the job list.
// An open native port keeps this page alive, so downloads keep reporting while the popup is closed.
// common.js is loaded before this file by the manifest.

const MAX_JOBS = 30;

let port = null;
let nextReq = 1;
const waiting = new Map(); // request id -> resolve

// ---- Helper connection ----

function connect() {
  if (port) return port;
  port = browser.runtime.connectNative(HOST_NAME);
  port.onMessage.addListener(onHelperMessage);
  sendConfig(port);
  port.onDisconnect.addListener((p) => {
    const error = p.error?.message || 'The Haul helper stopped.';
    port = null;
    for (const resolve of waiting.values()) resolve({ ok: false, error: friendlyError(error) });
    waiting.clear();
    failActiveJobs('The Haul helper stopped before this finished.', 'Stopped. Click Resume to continue.');
  });
  return port;
}

function friendlyError(msg) {
  if (/not found|no such native application/i.test(msg)) return 'missing';
  if (/forbidden|does not have permission/i.test(msg)) return 'The Haul helper is installed for a different copy of this extension.';
  return msg;
}

// Sends a message that expects one reply, matched by `req`.
function request(msg, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const req = nextReq++;
    const timer = setTimeout(() => {
      waiting.delete(req);
      resolve({ ok: false, error: 'The Haul helper did not answer.' });
    }, timeoutMs);
    waiting.set(req, (reply) => { clearTimeout(timer); resolve(reply); });
    try {
      connect().postMessage({ ...msg, req });
    } catch (e) {
      waiting.delete(req);
      clearTimeout(timer);
      resolve({ ok: false, error: friendlyError(String(e.message || e)) });
    }
  });
}

// ---- The qualities a video really has, asked of yt-dlp through the helper ----
// Kept for a while per link, so the popup and the button on the page share one check.

const formatsCache = new Map(); // url -> { at, promise }
const FORMATS_TTL = 20 * 60 * 1000;

function videoFormats(url) {
  if (!isWebUrl(url)) return Promise.resolve({ ok: false, error: 'This page has no link Haul can download.' });
  const hit = formatsCache.get(url);
  if (hit && Date.now() - hit.at < FORMATS_TTL) return hit.promise;
  const promise = (async () => {
    const s = await helperStatus();
    if (!s.ok) return s;
    if (!s.ready) return { ok: false, error: 'notready' };
    return request({ type: 'formats', url }, 70000);
  })();
  formatsCache.set(url, { at: Date.now(), promise });
  promise.then((r) => { if (!r.ok) formatsCache.delete(url); });
  if (formatsCache.size > 60) formatsCache.delete(formatsCache.keys().next().value);
  return promise;
}

// "Check again" drops the open connection when nothing is downloading, so a
// newly installed helper is started instead of the old one that is still running.
async function reconnectHelper() {
  if (!port) return;
  const { jobs = [] } = await browser.storage.session.get('jobs');
  if (jobs.some((j) => ACTIVE.includes(j.state))) return;
  const old = port;
  port = null;
  try { old.disconnect(); } catch (_) {}
  if (browser.storage.local) await browser.storage.local.remove('helperRelease');
}

async function helperStatus() {
  const reply = await request({ type: 'hello' });
  if (reply.ok !== false) helperInfo = { version: reply.version, ytdlp: reply.ytdlp, features: reply.features || [] };
  return reply.ok === false ? reply : { ok: true, ...reply };
}

// ---- Helper updates ----
// The website's newest helper, looked up at most every few hours.

const HELPER_CHECK_EVERY = 6 * 60 * 60 * 1000;

async function helperUpdateCheck(force) {
  const s = await helperStatus();
  if (!s.ok || !s.version) return { ok: false };
  let { helperRelease: rel } = await browser.storage.local.get('helperRelease');
  if (force || !rel || Date.now() - rel.at > HELPER_CHECK_EVERY) {
    try {
      const r = await fetch(RELEASES_URL, { cache: 'no-store' });
      const { helper } = await r.json();
      rel = { at: Date.now(), version: helper?.version || null, url: helper?.url || null };
      await browser.storage.local.set({ helperRelease: rel });
    } catch {
      if (!rel) return { ok: false };
    }
  }
  return {
    ok: true,
    installed: s.version,
    latest: rel.version,
    available: !!rel.version && newerVersion(rel.version, s.version),
    // Helpers from 0.8.0 on update themselves. Older ones need the new file downloaded by hand.
    canSelfUpdate: (s.features || []).includes('selfUpdate'),
    downloadUrl: IS_WINDOWS ? new URL(rel.url || '/get/helper', SITE_URL).href : HELPER_DOWNLOAD_URL,
  };
}

async function updateHelper() {
  const { jobs = [] } = await browser.storage.session.get('jobs');
  if (jobs.some((j) => ACTIVE.includes(j.state))) {
    return { ok: false, error: 'Wait for the downloads to finish, then update the helper.' };
  }
  const r = await request({ type: 'selfUpdate' }, 15 * 60 * 1000);
  if (!r.ok) return r;
  if (r.updated) {
    // The old helper stops after answering. Wait for that, then talk to the new one.
    await new Promise((res) => setTimeout(res, 1500));
    if (port) { try { port.disconnect(); } catch {} port = null; }
    await browser.storage.local.remove('helperRelease');
  }
  const s = await helperStatus();
  return { ok: true, updated: !!r.updated, version: s.ok ? s.version : r.version };
}

function onHelperMessage(msg) {
  if (msg.req && waiting.has(msg.req)) {
    const resolve = waiting.get(msg.req);
    waiting.delete(msg.req);
    resolve(msg);
    return;
  }
  if (!msg.id) return;
  switch (msg.type) {
    case 'title': updateJob(msg.id, { title: msg.title }); break;
    case 'progress': {
      const patch = { state: 'running', waiting: false, percent: msg.percent ?? null, speed: msg.speed, eta: msg.eta };
      if (msg.size) patch.size = msg.size;
      if (msg.item) patch.item = msg.item;
      if (msg.count) patch.count = msg.count;
      updateJob(msg.id, patch);
      break;
    }
    case 'processing': updateJob(msg.id, { state: 'processing', percent: 100, speed: '', eta: '' }); break;
    case 'queued': updateJob(msg.id, { state: 'queued', waiting: true, speed: '', eta: '' }); break;
    case 'paused': onPaused(msg.id); break;
    case 'done':
      updateJob(msg.id, { state: 'done', file: msg.file, percent: 100, saved: msg.saved, note: msg.note })
        .then((j) => { if (j) { notify(j); addHistory(j); usageRecord(j, true); } });
      break;
    case 'cancelled': updateJob(msg.id, { state: 'cancelled' }); break;
    case 'error': onJobError(msg.id, msg.message); break;
  }
}

// ---- Jobs (kept in session storage so the popup can read them after a restart) ----

let jobsLock = Promise.resolve();

function withJobs(fn) {
  // One failed update must not block the ones after it.
  jobsLock = jobsLock.catch(() => {}).then(async () => {
    const { jobs = [] } = await browser.storage.session.get('jobs');
    const result = fn(jobs);
    await browser.storage.session.set({ jobs: jobs.slice(0, MAX_JOBS) });
    await saveUnfinishedFetches(jobs);
    return result;
  });
  return jobsLock;
}

function updateJob(id, patch) {
  return withJobs((jobs) => {
    const j = jobs.find((x) => x.id === id);
    if (j) Object.assign(j, patch);
    return j ? { ...j } : null;
  });
}

const ACTIVE = ['queued', 'running', 'processing'];

// Direct downloads keep their parts, so they pause instead of failing and can be resumed.
function failActiveJobs(message, pausedNote) {
  return withJobs((jobs) => {
    for (const j of jobs) {
      if (!ACTIVE.includes(j.state)) continue;
      if (j.engine === 'fetch' && j.fetch) {
        j.state = 'paused';
        j.waiting = false;
        j.speed = j.eta = '';
        j.pausedNote = pausedNote;
      } else {
        j.state = 'error';
        j.error = message;
      }
    }
  });
}

// 'best', or a resolution the helper reported for the video, like '1080' or '1012'.
const validQuality = (q) => q === 'best' || /^\d{3,4}$/.test(String(q));
const AUDIO_FORMATS = ['mp3', 'm4a', 'opus'];
const CONTAINERS = ['mp4', 'mkv', 'webm'];

// `opts` can set quality / audioFormat for this one job, `playlist`, a clip (`start`/`end` in seconds),
// and `source` (the website origin that asked).
async function startDownload(url, mode, title, opts = {}) {
  if (!isWebUrl(url)) return { ok: false, error: 'This page has no link Haul can download.' };
  if (mode !== 'audio') mode = 'video';
  const status = await helperStatus();
  if (!status.ok) return status;
  if (!status.ready) return { ok: false, error: 'notready' };

  const s = await getSettings();
  const job = {
    id: crypto.randomUUID(),
    url,
    mode,
    title: title || hostOf(url),
    host: hostOf(url),
    quality: validQuality(opts.quality) ? String(opts.quality) : s.quality,
    audioFormat: AUDIO_FORMATS.includes(opts.audioFormat) ? opts.audioFormat : s.audioFormat,
    state: 'queued',
    percent: null,
    created: Date.now(),
  };
  if (opts.source) job.source = opts.source;
  if (Number.isInteger(opts.tabId)) job.tabId = opts.tabId; // its captured streams are the backup if yt-dlp fails
  if (opts.pasted) job.pasted = true;
  job.container = mode === 'video' && CONTAINERS.includes(opts.container) ? opts.container : (mode === 'video' ? s.container : undefined);
  if (typeof opts.audioLang === 'string' && /^[A-Za-z0-9-]{1,20}$/.test(opts.audioLang)) job.audioLang = opts.audioLang;
  job.subs = ['off', 'embed', 'file'].includes(opts.subs) ? opts.subs : s.subs;
  job.subLangs = typeof opts.subLangs === 'string' && /^[A-Za-z0-9,.*_-]{1,60}$/.test(opts.subLangs) ? opts.subLangs : s.subLangs;
  job.sponsorBlock = ['off', 'remove', 'mark'].includes(opts.sponsorBlock) ? opts.sponsorBlock : s.sponsorBlock;
  job.chapters = typeof opts.chapters === 'boolean' ? opts.chapters : !!s.chapters;
  if (opts.playlist) job.playlist = true;
  const start = Number(opts.start) > 0 ? Number(opts.start) : null;
  const end = Number(opts.end) > 0 ? Number(opts.end) : null;
  if (!job.playlist && (start != null || end != null)) {
    if (end != null && end <= (start || 0)) return { ok: false, error: 'The clip has to end after it starts.' };
    job.start = start || 0;
    if (end != null) job.end = end;
  }
  const dl = {
    type: 'download',
    id: job.id,
    url,
    mode,
    quality: job.quality,
    audioFormat: job.audioFormat,
    folder: s.folder,
    playlist: !!job.playlist,
    start: job.start || 0,
    end: job.end || 0,
    subs: job.subs === 'off' ? '' : job.subs,
    subLangs: job.subLangs,
    container: job.container || '',
    audioLang: job.audioLang || '',
    sponsorBlock: job.sponsorBlock === 'off' ? '' : job.sponsorBlock,
    chapters: !!job.chapters,
    thumb: s.thumb === 'off' ? '' : s.thumb,
  };
  // Outside the download hours, the job waits in the list with what it needs to start later.
  const held = opts.force ? null : await scheduleHold();
  if (held) Object.assign(job, { state: 'scheduled', waitUntil: held, dl });
  await withJobs((jobs) => { jobs.unshift(job); });
  if (!held) connect().postMessage(dl);
  return { ok: true, job };
}

// ---- Failure reports (opt-in) ----
// When a download fails and the user turned reports on, the link, the error and the versions go to
// the Haul website, so its admin page shows which sites are breaking. Nothing else is sent.

let helperInfo = {}; // the last hello from the helper: version, yt-dlp version

async function reportFailure(j) {
  if (j.error === 'missing' || j.error === 'notready') return;
  const s = await getSettings();
  if (!s.reports) return askForReports();
  try {
    await fetch(SITE_URL + '/api/reports', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({
        source: 'extension',
        version: browser.runtime.getManifest().version,
        helper: helperInfo.version || null,
        ytdlp: helperInfo.ytdlp || null,
        browser: BROWSER_NAME,
        url: j.url,
        mode: j.mode,
        options: { quality: j.quality, audioFormat: j.audioFormat, container: j.container, clip: j.start != null || j.end != null,
          subs: j.subs !== 'off', sponsorBlock: j.sponsorBlock, chapters: !!j.chapters, playlist: !!j.playlist },
        error: String(j.error || '').slice(0, 500),
      }),
    });
  } catch {}
}

// The first failure asks once whether to turn reports on.
async function askForReports() {
  const { reportsAsked } = await browser.storage.local.get('reportsAsked');
  if (reportsAsked) return;
  await browser.storage.local.set({ reportsAsked: true });
  browser.notifications.create('haul-reports', {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: 'Help fix sites that break',
    message: 'Turn on failure reports in Haul settings, and the link and error of failed downloads are sent so they can be fixed.',
    contextMessage: 'Click to open settings',
  });
}

// ---- History (kept across restarts in local storage) ----

async function addHistory(j) {
  const { history = [] } = await browser.storage.local.get('history');
  const entry = {
    id: j.id, url: j.url, title: j.title, host: j.host, mode: j.mode, quality: j.quality,
    audioFormat: j.audioFormat, file: j.file, finished: Date.now(),
  };
  for (const k of ['playlist', 'start', 'end', 'saved', 'note', 'engine']) if (j[k] != null) entry[k] = j[k];
  history.unshift(entry);
  await browser.storage.local.set({ history: history.slice(0, MAX_HISTORY) });
}

function notify(j) {
  const done = j.state === 'done';
  browser.notifications.create('haul:' + j.id, {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: done ? 'Saved with Haul' : "Haul couldn't save this",
    message: done ? j.title + (j.playlist ? ` (${j.saved || 0} saved)` : '') : (j.title + '\n' + (j.error || '')),
    contextMessage: done ? 'Click to show it in its folder' : j.host,
  });
}

browser.notifications.onClicked.addListener(async (nid) => {
  if (nid === 'haul-reports') { browser.runtime.openOptionsPage(); browser.notifications.clear(nid); return; }
  if (!nid.startsWith('haul:')) return;
  const id = nid.slice(5);
  const { jobs = [] } = await browser.storage.session.get('jobs');
  const j = jobs.find((x) => x.id === id);
  if (j?.file) connect().postMessage({ type: 'reveal', path: j.file });
  else browser.tabs.create({ url: 'downloads.html' });
  browser.notifications.clear(nid);
});

// ---- Messages from the popup and options page ----

browser.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    switch (msg.cmd) {
      case 'site': {
        const origin = siteOrigin(sender);
        if (!origin || !msg.msg || typeof msg.msg !== 'object') return { ok: false, error: 'Not allowed' };
        return onSiteMessage(msg.msg, origin);
      }
      case 'job': {
        // Content scripts can't read session storage in Firefox, so the in-page button asks here.
        const { jobs = [] } = await browser.storage.session.get('jobs');
        return { ok: true, job: jobs.find((j) => j.id === msg.id) || null };
      }
      case 'status': usagePing(); if (msg.fresh) await reconnectHelper(); return helperStatus();
      case 'sendReport': return sendManualReport(String(msg.id || ''), msg.note, msg.email);
      case 'formats': return videoFormats(msg.url);
      case 'download': {
        const opts = { ...(msg.opts || {}) };
        // The page's own streams back the download up, so remember which tab asked.
        const tabId = sender.tab?.id ?? (Number.isInteger(msg.tabId) ? msg.tabId : undefined);
        if (Number.isInteger(tabId)) opts.tabId = tabId;
        return startDownload(msg.url, msg.mode, msg.title, opts);
      }
      case 'smartDownload': return smartDownload(String(msg.url || '').trim());
      case 'streams': return { ok: true, ...(await streamOffers(msg.tabId)) };
      case 'fetchStream': return fetchOffer(msg.tabId, msg.offer, msg.title, msg.pageUrl);
      case 'pause': return pauseJob(msg.id);
      case 'resume': return resumeJob(msg.id);
      case 'startNow': return startScheduled(msg.id);
      case 'open':
        try { connect().postMessage({ type: 'open', path: msg.path }); } catch {}
        return { ok: true };
      case 'stat': return request({ type: 'stat', paths: msg.paths || [] });
      case 'phoneSend': return sendToPhone(msg.url, msg.title, msg.mode);
      case 'pairStart': return pairStart();
      case 'pairCheck': return pairCheck();
      case 'unpair': return unpair();
      case 'cancel': return cancelJob(msg.id);
      case 'reveal':
        try { connect().postMessage({ type: 'reveal', path: msg.path }); } catch {}
        return { ok: true };
      case 'openOptions':
        browser.runtime.openOptionsPage();
        return { ok: true };
      case 'openFolder': return request({ type: 'openFolder', folder: msg.folder });
      case 'updateTools': return request({ type: 'update' }, 120000);
      case 'helperUpdateCheck': return helperUpdateCheck(!!msg.force);
      case 'helperUpdate': return updateHelper();
      case 'removeJob':
        await withJobs((jobs) => {
          const i = jobs.findIndex((j) => j.id === msg.id && ![...ACTIVE, 'paused'].includes(j.state));
          if (i >= 0) jobs.splice(i, 1);
        });
        return { ok: true };
      case 'grabLinks': return grabLinks(msg.tabId, msg.pageUrl, msg.items || []);
      case 'clearFinished':
        await withJobs((jobs) => {
          const keep = jobs.filter((j) => [...ACTIVE, 'paused'].includes(j.state));
          jobs.length = 0;
          jobs.push(...keep);
        });
        return { ok: true };
      default: return { ok: false, error: 'Unknown command' };
    }
  })().then(reply);
  return true;
});

// ---- One-tap send to phone (paired through the Haul website) ----
// local storage: pair = { site, id, sendKey, device }, pairPending = { id, sendKey, token, expires }

async function api(path, body, base = SITE_URL) {
  const r = await fetch(base + path, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' }
    : { cache: 'no-store' });
  let data = {};
  try { data = await r.json(); } catch {}
  return { ...data, status: r.status };
}

const OFFLINE = "Couldn't reach the Haul website. Check your connection.";

async function pairStart() {
  try {
    const r = await api('/api/pair', {});
    if (!r.pair_id) return { ok: false, error: r.error || OFFLINE };
    const pending = {
      id: r.pair_id, sendKey: r.send_key, token: r.receive_token,
      expires: Date.now() + (r.expires_in || 600) * 1000,
    };
    await browser.storage.local.set({ pairPending: pending });
    const qr = 'haul://pair?site=' + encodeURIComponent(SITE_URL) + '&id=' + encodeURIComponent(pending.id)
      + '&token=' + encodeURIComponent(pending.token);
    return { ok: true, qr, expires: pending.expires };
  } catch {
    return { ok: false, error: OFFLINE };
  }
}

async function pairCheck() {
  const { pairPending: p } = await browser.storage.local.get('pairPending');
  if (!p || Date.now() > p.expires) {
    await browser.storage.local.remove('pairPending');
    return { ok: false, error: 'expired' };
  }
  try {
    const r = await api(`/api/pair/status?id=${encodeURIComponent(p.id)}&key=${encodeURIComponent(p.sendKey)}`);
    if (!r.claimed) return { ok: true, claimed: false };
    const pair = { site: SITE_URL, id: p.id, sendKey: p.sendKey, device: r.device_name || 'your phone' };
    await browser.storage.local.set({ pair });
    await browser.storage.local.remove('pairPending');
    return { ok: true, claimed: true, device: pair.device };
  } catch {
    return { ok: true, claimed: false };
  }
}

async function unpair() {
  const { pair } = await browser.storage.local.get('pair');
  if (pair) {
    try { await api('/api/pair/unpair', { pair_id: pair.id, send_key: pair.sendKey }, pair.site); } catch {}
  }
  await browser.storage.local.remove('pair');
  return { ok: true };
}

async function sendToPhone(url, title, mode) {
  if (!isWebUrl(url)) return { ok: false, error: 'This page has no link Haul can send.' };
  const { pair } = await browser.storage.local.get('pair');
  if (!pair) return { ok: false, error: 'notpaired' };
  try {
    const r = await api('/api/pair/send', {
      pair_id: pair.id, send_key: pair.sendKey, url,
      mode: mode === 'audio' ? 'audio' : 'video', title: String(title || '').slice(0, 300),
    }, pair.site);
    if (r.status === 404) {
      await browser.storage.local.remove('pair');
      return { ok: false, error: 'Your phone was disconnected. Pair it again in Haul settings.' };
    }
    if (!r.ok) return { ok: false, error: r.error || "Couldn't send it." };
    return { ok: true, device: pair.device };
  } catch {
    return { ok: false, error: OFFLINE };
  }
}

// Right-click menu and shortcut: send straight to a paired phone, otherwise show the QR page.
async function phoneOrQr(url, title, tab) {
  const r = await sendToPhone(url, title, 'video');
  if (r.ok) {
    browser.notifications.create({ type: 'basic', iconUrl: 'icons/icon128.png', title: 'Sent to ' + r.device, message: title || url });
  } else if (r.error === 'notpaired') {
    browser.tabs.create({ url: 'qr.html?u=' + encodeURIComponent(url) + '&t=' + encodeURIComponent(title || ''), index: tab ? tab.index + 1 : undefined });
  } else {
    browser.notifications.create({ type: 'basic', iconUrl: 'icons/icon128.png', title: "Couldn't send to your phone", message: r.error });
  }
}

// ---- Haul website bridge ----
// The site can ask for downloads on the visitor's own PC. It only sees and controls jobs it started,
// and never gets file paths.

const SITE_ORIGINS = [/^https:\/\/(www\.)?stackforge-pro\.xyz$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];

function siteJob(j) {
  const { id, url, mode, title, quality, audioFormat, state, percent, speed, eta, error } = j;
  return { id, url, mode, title, quality, audioFormat, state, percent, speed, eta, error, hasFile: !!j.file };
}

// Firefox has no externally_connectable, so bridge.js runs on the site and passes its messages on.
function siteOrigin(sender) {
  if (sender.id !== browser.runtime.id || !sender.url) return '';
  const origin = new URL(sender.url).origin;
  return SITE_ORIGINS.some((re) => re.test(origin)) ? origin : '';
}

async function onSiteMessage(msg, origin) {
  const own = async (id) => {
    const { jobs = [] } = await browser.storage.session.get('jobs');
    return jobs.find((j) => j.id === id && j.source === origin);
  };
  switch (msg.cmd) {
    case 'hello': {
      const h = await helperStatus();
      return {
        ok: true,
        version: browser.runtime.getManifest().version,
        helper: h.ok ? { ok: true, ready: !!h.ready, version: h.version, features: h.features || [] } : { ok: false, ready: false, error: h.error },
      };
    }
    case 'download': {
      const title = typeof msg.title === 'string' ? msg.title.slice(0, 300) : '';
      const r = await startDownload(String(msg.url || ''), msg.mode, title,
        { quality: msg.quality, audioFormat: msg.audioFormat, source: origin, start: msg.start, end: msg.end,
          container: msg.container, audioLang: msg.audioLang, subs: msg.subs, subLangs: msg.subLangs,
          sponsorBlock: msg.sponsorBlock, chapters: msg.chapters });
      return r.ok ? { ok: true, job: siteJob(r.job) } : r;
    }
    case 'jobs': {
      const { jobs = [] } = await browser.storage.session.get('jobs');
      const ids = Array.isArray(msg.ids) ? msg.ids : null;
      return { ok: true, jobs: jobs.filter((j) => j.source === origin && (!ids || ids.includes(j.id))).map(siteJob) };
    }
    case 'cancel': {
      if (!(await own(msg.id))) return { ok: false, error: 'No such download.' };
      connect().postMessage({ type: 'cancel', id: msg.id });
      return { ok: true };
    }
    case 'reveal': {
      const j = await own(msg.id);
      if (!j) return { ok: false, error: 'No such download.' };
      if (!j.file) return { ok: false, error: 'Not saved yet.' };
      connect().postMessage({ type: 'reveal', path: j.file });
      return { ok: true };
    }
    default:
      return { ok: false, error: 'Unknown command' };
  }
}

// ---- In-page button (registered only while it's switched on and the site permission is granted) ----

const INPAGE_ID = 'haul-inpage';
const INPAGE_FILES = ['lib/qrcode.js', 'common.js', 'inpage.js'];

async function syncInpage() {
  const { inpageButton } = await getSettings();
  const allowed = await browser.permissions.contains(ALL_SITES);
  let [current] = await browser.scripting.getRegisteredContentScripts({ ids: [INPAGE_ID] });
  if (current?.excludeMatches?.length) {
    // Registered by an earlier version that kept it off YouTube; that's a setting now.
    await browser.scripting.unregisterContentScripts({ ids: [INPAGE_ID] });
    current = undefined;
  }
  if (inpageButton && allowed && !current) {
    await browser.scripting.registerContentScripts([{
      id: INPAGE_ID,
      matches: ['<all_urls>'],
      js: INPAGE_FILES,
      allFrames: true,
      runAt: 'document_idle',
    }]);
    // Pages that are already open get it too, without a reload.
    const tabs = await browser.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    for (const t of tabs) {
      browser.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: INPAGE_FILES }).catch(() => {});
    }
  } else if ((!inpageButton || !allowed) && current) {
    await browser.scripting.unregisterContentScripts({ ids: [INPAGE_ID] });
  }
}

browser.runtime.onStartup.addListener(syncInpage);
browser.permissions.onAdded.addListener(syncInpage);
browser.permissions.onRemoved.addListener(syncInpage);
browser.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.inpageButton) syncInpage();
});

// ---- Keyboard shortcuts ----

browser.commands.onCommand.addListener(async (command, tab) => {
  if (!tab || !isWebUrl(tab.url)) return;
  if (command === 'send-to-phone') return phoneOrQr(tab.url, tab.title, tab);
  const r = await startDownload(tab.url, command === 'download-audio' ? 'audio' : 'video', tab.title, { tabId: tab.id });
  if (r.ok) {
    browser.notifications.create('haul-start:' + r.job.id, {
      type: 'basic', iconUrl: 'icons/icon128.png', title: 'Haul is downloading',
      message: r.job.title, contextMessage: command === 'download-audio' ? 'Audio' : 'Video',
    });
  } else if (r.error === 'missing' || r.error === 'notready') {
    browser.runtime.openOptionsPage();
  } else {
    browser.notifications.create({ type: 'basic', iconUrl: 'icons/icon128.png', title: "Haul couldn't start", message: r.error });
  }
});

// ---- Right-click menu ----

browser.runtime.onInstalled.addListener((details) => {
  syncInpage();
  // New installs: the button on videos is on by default but needs the site permission, which
  // only a click can grant, so open the welcome card on the settings page.
  if (details.reason === 'install') browser.tabs.create({ url: 'options.html#welcome' });
  browser.contextMenus.removeAll(() => {
    const contexts = ['page', 'link', 'video', 'audio'];
    browser.contextMenus.create({ id: 'haul-phone', title: 'Send to phone', contexts });
    browser.contextMenus.create({ id: 'haul-video', title: 'Download video on this PC', contexts });
    browser.contextMenus.create({ id: 'haul-audio', title: 'Download audio on this PC', contexts });
    const lists = ['*://*.youtube.com/*list=*', '*://*.youtube.com/playlist*'];
    browser.contextMenus.create({ id: 'haul-playlist', title: 'Download the whole playlist on this PC', contexts: ['page'], documentUrlPatterns: lists });
    browser.contextMenus.create({ id: 'haul-playlist-link', title: 'Download the whole playlist on this PC', contexts: ['link'], targetUrlPatterns: lists });
    browser.contextMenus.create({ id: 'haul-history', title: 'Downloads and history', contexts: ['action'] });
  });
});

browser.contextMenus.onClicked.addListener(async (info, tab) => {
  // A video element's src is usually a stream or blob, so use the page it sits on.
  const url = info.linkUrl || info.pageUrl;
  const title = info.linkUrl ? '' : tab?.title;
  if (info.menuItemId === 'haul-phone') return phoneOrQr(url, title, tab);
  if (info.menuItemId === 'haul-history') return browser.tabs.create({ url: 'downloads.html' });
  const mode = info.menuItemId === 'haul-audio' ? 'audio' : 'video';
  const playlist = info.menuItemId === 'haul-playlist' || info.menuItemId === 'haul-playlist-link';
  const r = await startDownload(url, mode, title, { playlist, tabId: info.linkUrl ? undefined : tab?.id });
  if (!r.ok) {
    if (r.error === 'missing' || r.error === 'notready') browser.runtime.openOptionsPage();
    else browser.notifications.create({ type: 'basic', iconUrl: 'icons/icon128.png', title: "Haul couldn't start", message: r.error });
  }
});

// =====================================================================================
// IDM-style direct downloads: the helper's own downloader ("fetch"; see the helper's PROTOCOL).
// Used as a backup when yt-dlp can't read a link, for links to plain files, and (optionally) for
// every download the browser starts.
// =====================================================================================

const helperCan = (feature) => (helperInfo.features || []).includes(feature);
const UPDATE_HELPER = 'This needs a newer Haul helper. Update it from the Haul popup, then try again.';

// Starts (or resumes, with the same id) a direct download. `spec` = { kind, url, audioUrl?, name?, headers? }.
// `meta` = { title, mode, pageUrl, tabId, id, note }.
async function startFetch(spec, meta = {}) {
  const status = await helperStatus();
  if (!status.ok) return status;
  if (!helperCan('fetch')) return { ok: false, error: UPDATE_HELPER };
  if (!isWebUrl(spec.url)) return { ok: false, error: 'This link is not a web address Haul can download.' };
  const s = await getSettings();
  const clean = {
    kind: ['file', 'hls', 'dash', 'auto'].includes(spec.kind) ? spec.kind : 'auto',
    url: spec.url,
    name: String(spec.name || '').slice(0, 150),
    headers: cleanHeaders(spec.headers),
  };
  if (clean.kind === 'dash' && isWebUrl(spec.audioUrl)) clean.audioUrl = spec.audioUrl;
  else if (clean.kind === 'dash') clean.kind = 'file';
  const pageUrl = meta.pageUrl && isWebUrl(meta.pageUrl) ? meta.pageUrl : spec.url;
  const id = meta.id || crypto.randomUUID();
  const held = meta.force ? null : await scheduleHold();
  const fields = {
    engine: 'fetch',
    fetch: clean,
    folder: s.folder,
    state: held ? 'scheduled' : 'queued',
    waitUntil: held || undefined,
    waiting: false,
    percent: null,
    speed: '',
    eta: '',
    error: undefined,
  };
  let job;
  await withJobs((jobs) => {
    job = jobs.find((x) => x.id === id);
    if (job) {
      Object.assign(job, fields);
      if (meta.note) job.note = meta.note;
    } else {
      job = {
        id, url: pageUrl, mode: meta.mode || 'video', title: meta.title || clean.name || fileNameOf(spec.url) || hostOf(pageUrl),
        host: hostOf(pageUrl), created: Date.now(), ...fields,
      };
      if (meta.note) job.note = meta.note;
      if (Number.isInteger(meta.tabId)) job.tabId = meta.tabId;
      jobs.unshift(job);
    }
    job = { ...job };
  });
  if (!held) connect().postMessage({ type: 'fetch', id, folder: s.folder, connections: 8, ...clean });
  return { ok: true, job };
}

// Only the headers a download needs. They go to the local helper and nowhere else.
const PASS_HEADERS = { cookie: 'Cookie', referer: 'Referer', 'user-agent': 'User-Agent', origin: 'Origin', authorization: 'Authorization' };

function cleanHeaders(h) {
  const outH = {};
  for (const [k, v] of Object.entries(h || {})) {
    const name = PASS_HEADERS[String(k).toLowerCase()];
    if (name && typeof v === 'string' && v && v.length < 16384) outH[name] = v;
  }
  return outH;
}

function fileNameOf(url) {
  try {
    const last = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    return last.length > 1 ? last.slice(0, 150) : '';
  } catch { return ''; }
}

async function getJob(id) {
  const { jobs = [] } = await browser.storage.session.get('jobs');
  return jobs.find((j) => j.id === id) || null;
}

async function pauseJob(id) {
  const j = await getJob(id);
  if (!j || j.engine !== 'fetch') return { ok: false, error: 'Only direct downloads can be paused.' };
  try { connect().postMessage({ type: 'pause', id }); } catch {}
  return { ok: true };
}

async function resumeJob(id) {
  const j = await getJob(id);
  if (!j?.fetch) return { ok: false, error: 'This download can no longer be resumed.' };
  return startFetch(j.fetch, { id, force: true }); // a click on Resume starts it even outside the download hours
}

async function cancelJob(id) {
  const j = await getJob(id);
  try { connect().postMessage({ type: 'cancel', id, folder: j?.folder || '' }); } catch {}
  // A paused download isn't running in the helper, so nothing would answer.
  if (j && (j.state === 'paused' || j.state === 'scheduled' || (j.engine === 'fetch' && !port))) await updateJob(id, { state: 'cancelled' });
  return { ok: true };
}

// A failed yt-dlp download gets one more try: the stream the page itself was playing, or (for a
// pasted link yt-dlp doesn't know) the link as a plain file.
const UNSUPPORTED = /unsupported url|is not a valid url|no video formats|unable to extract|no media found|generic/i;

async function onJobError(id, message) {
  const j = await getJob(id);
  if (j && j.engine !== 'fetch' && !j.fallbackTried && j.mode !== 'audio' && !j.playlist && j.start == null) {
    await updateJob(id, { fallbackTried: true });
    await helperStatus().catch(() => {});
    if (helperCan('fetch')) {
      let r = null;
      if (j.pasted && UNSUPPORTED.test(message || '')) {
        r = await startFetch({ kind: 'auto', url: j.url }, { id, note: "yt-dlp didn't know this link, so Haul downloaded it as a file" });
      } else if (Number.isInteger(j.tabId)) {
        const { offers, drm } = await streamOffers(j.tabId);
        const best = !drm && offers[0];
        if (best) {
          r = await startFetch(offerSpec(best, j.title), { id, note: "yt-dlp couldn't read this link, so Haul saved the video the page was playing" });
        }
      }
      if (r?.ok) return;
    }
  }
  const failed = await updateJob(id, { state: 'error', error: message });
  if (failed) { notify(failed); usageRecord(failed, false); if (failed.engine !== 'fetch') reportFailure(failed); }
}

// ---- Paste box: any link, video page or file ----

const FILE_EXT = /\.(zip|rar|7z|tar|gz|tgz|bz2|xz|exe|msi|msix|dmg|pkg|deb|rpm|appimage|apk|aab|iso|img|bin|pdf|epub|docx?|xlsx?|pptx?|csv|txt|jpe?g|png|gif|webp|svg|psd|mp4|m4v|mkv|webm|mov|avi|flv|wmv|ts|mp3|m4a|aac|flac|wav|ogg|opus|m3u8|torrent)$/i;

async function smartDownload(url) {
  if (!/^https?:\/\//i.test(url)) {
    if (/^[\w-]+(\.[\w-]+)+(\/|$)/.test(url)) url = 'https://' + url;
    else return { ok: false, error: 'Paste a full link, starting with https://' };
  }
  let path = '';
  try { path = new URL(url).pathname; } catch { return { ok: false, error: "That doesn't look like a link." }; }
  if (FILE_EXT.test(path)) {
    const media = /\.(mp4|m4v|mkv|webm|mov|avi|flv|wmv|ts|m3u8)$/i.test(path);
    return startFetch({ kind: 'auto', url }, { mode: media ? 'video' : 'file', title: fileNameOf(url) });
  }
  return startDownload(url, 'video', '', { pasted: true });
}

// ---- Media the page plays, noted per tab (the "Found on this page" list) ----
// Kept in memory and in session storage (gone when the browser closes). Only the local helper ever
// gets the headers.

const MAX_STREAMS = 40;
const tabStreams = new Map(); // tabId -> { list: [entry], drm: bool }
const pendingHeaders = new Map(); // requestId -> headers
const SEGMENT = /\.(ts|m4s|m4f|aac|vtt|webvtt|srt|key|mpd|ism|f4m)$/i;
const DRM_URL = /widevine|playready|fairplay|\/license|drmtoday|\/drm\//i;

function streamKey(tabId) { return 'streams:' + tabId; }

async function getTabStreams(tabId) {
  let t = tabStreams.get(tabId);
  if (!t) {
    const key = streamKey(tabId);
    const r = await browser.storage.session.get(key);
    t = r[key] || { list: [], drm: false };
    tabStreams.set(tabId, t);
  }
  return t;
}

const saveTimers = new Map();
function saveTabStreams(tabId) {
  clearTimeout(saveTimers.get(tabId));
  saveTimers.set(tabId, setTimeout(() => {
    saveTimers.delete(tabId);
    const t = tabStreams.get(tabId);
    if (t) browser.storage.session.set({ [streamKey(tabId)]: t }).catch(() => {});
  }, 400));
}

function clearTabStreams(tabId) {
  tabStreams.delete(tabId);
  browser.storage.session.remove(streamKey(tabId)).catch(() => {});
}

// Facebook and Instagram ask for pieces of one file with bytestart/byteend; drop those to get the file.
function isMetaCdn(host) { return /(^|\.)(fbcdn\.net|cdninstagram\.com)$/i.test(host); }

function normalizeStreamUrl(url) {
  try {
    const u = new URL(url);
    if (isMetaCdn(u.hostname)) {
      u.searchParams.delete('bytestart');
      u.searchParams.delete('byteend');
    }
    return u.href;
  } catch { return url; }
}

// The "efg" parameter on Meta's CDN is base64 JSON that names the encoding, like "..._audio".
function metaHint(u) {
  const efg = u.searchParams.get('efg');
  if (!efg) return '';
  try { return atob(decodeURIComponent(efg).replace(/-/g, '+').replace(/_/g, '/')); } catch { return ''; }
}

function classify(url, contentType) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const path = u.pathname.toLowerCase();
  const ct = (contentType || '').toLowerCase().split(';')[0].trim();
  if (/mpegurl/.test(ct) || path.endsWith('.m3u8')) return 'hls';
  if (SEGMENT.test(path) || /mp2t|dash\+xml|vnd\.ms-sstr/.test(ct)) return null;
  if (isMetaCdn(u.hostname)) {
    if (!/\.mp4$/.test(path) && !/^(video|audio)\//.test(ct)) return null;
    const hint = metaHint(u);
    return ct.startsWith('audio/') || /audio/i.test(hint) ? 'audio' : 'video';
  }
  if (ct.startsWith('video/') || /\.(mp4|m4v|webm|mov|mkv|flv)$/.test(path)) return 'video';
  if (ct.startsWith('audio/') || /\.(m4a|mp3|ogg|opus|flac|wav)$/.test(path)) return 'audio';
  return null;
}

function headerValue(headers, name) {
  const h = (headers || []).find((x) => x.name.toLowerCase() === name);
  return h ? h.value : '';
}

function totalSize(headers) {
  const range = headerValue(headers, 'content-range').match(/\/(\d+)\s*$/);
  if (range) return Number(range[1]);
  const len = Number(headerValue(headers, 'content-length'));
  return len > 0 ? len : 0;
}

async function noteStream(d) {
  const kind = classify(d.url, headerValue(d.responseHeaders, 'content-type'));
  const headers = pendingHeaders.get(d.requestId) || {};
  pendingHeaders.delete(d.requestId);
  if (!kind || d.statusCode >= 400) return;
  const url = normalizeStreamUrl(d.url);
  let size = totalSize(d.responseHeaders);
  // A Meta piece's length isn't the whole file's.
  if (isMetaCdn(hostOf(url)) && /[?&]bytestart=/.test(d.url) && d.statusCode !== 206) size = 0;
  // Tiny files are previews, icons or ads.
  if (size && size < 150 * 1024 && kind !== 'hls') return;
  const t = await getTabStreams(d.tabId);
  let e = t.list.find((x) => x.url === url);
  if (e) {
    e.at = Date.now();
    if (size > (e.size || 0)) e.size = size;
    if (headers.Cookie && !e.headers.Cookie) e.headers = headers;
  } else {
    e = { url, kind, contentType: headerValue(d.responseHeaders, 'content-type').split(';')[0], size, headers, at: Date.now() };
    t.list.unshift(e);
    if (t.list.length > MAX_STREAMS) t.list.length = MAX_STREAMS;
    if (kind === 'hls') checkPlaylist(d.tabId, e);
  }
  saveTabStreams(d.tabId);
}

// Players load a main playlist, then one per quality. Keep the main one: it has every quality.
async function checkPlaylist(tabId, e) {
  try {
    const r = await fetch(e.url, { credentials: 'include', cache: 'force-cache' });
    const text = (await r.text()).slice(0, 200000);
    if (!/^#EXTM3U/.test(text.trim())) return;
    if (/#EXT-X-STREAM-INF/i.test(text)) e.master = true;
    else if (/#EXT-X-KEY:METHOD=(SAMPLE-AES|ISO-23001)/i.test(text) || /KEYFORMAT="?(com\.widevine|com\.apple\.streamingkeydelivery|com\.microsoft\.playready)/i.test(text)) e.drm = true;
    else e.variant = true;
    saveTabStreams(tabId);
  } catch {}
}

// What the page played, best first: a main HLS playlist, then Facebook-style separate video and
// audio, then single files by size.
async function streamOffers(tabId) {
  if (!Number.isInteger(tabId)) return { offers: [], drm: false };
  const t = await getTabStreams(tabId);
  const list = t.list.filter((e) => !e.drm);
  const offers = [];
  const hls = list.filter((e) => e.kind === 'hls');
  const masters = hls.filter((e) => e.master);
  const hlsShown = masters.length ? masters : hls.filter((e) => !e.variant).length ? hls.filter((e) => !e.variant) : hls.slice(0, 1);
  for (const e of hlsShown) offers.push({ id: 'h:' + e.url, kind: 'hls', url: e.url, size: 0, headers: e.headers, at: e.at });
  const videos = list.filter((e) => e.kind === 'video');
  const audios = list.filter((e) => e.kind === 'audio');
  // Newest first already. Pair the newest video with the newest audio from the same kind of server.
  const v = videos.find((x) => audios.some((a) => isMetaCdn(hostOf(a.url)) === isMetaCdn(hostOf(x.url))));
  const a = v && audios.find((x) => isMetaCdn(hostOf(x.url)) === isMetaCdn(hostOf(v.url)));
  if (v && a) offers.push({ id: 'd:' + v.url, kind: 'dash', url: v.url, audioUrl: a.url, size: (v.size || 0) + (a.size || 0), headers: v.headers, at: v.at });
  for (const e of [...videos].sort((x, y) => (y.size || 0) - (x.size || 0))) {
    offers.push({ id: 'v:' + e.url, kind: 'video', url: e.url, size: e.size || 0, headers: e.headers, at: e.at });
  }
  for (const e of audios) offers.push({ id: 'a:' + e.url, kind: 'audio', url: e.url, size: e.size || 0, headers: e.headers, at: e.at });
  return { offers, drm: !!t.drm || t.list.some((e) => e.drm) };
}

function offerSpec(o, title) {
  const kind = o.kind === 'hls' ? 'hls' : o.kind === 'dash' ? 'dash' : 'file';
  return { kind, url: o.url, audioUrl: o.audioUrl, name: title || '', headers: o.headers };
}

async function fetchOffer(tabId, offerId, title, pageUrl) {
  const { offers } = await streamOffers(tabId);
  const o = offers.find((x) => x.id === offerId);
  if (!o) return { ok: false, error: 'That stream is gone. Play the video again, then try once more.' };
  return startFetch(offerSpec(o, title), { title, pageUrl, tabId, mode: o.kind === 'audio' ? 'audio' : 'video' });
}

// Requests are only visible on sites Haul may see (the same permission as the button on videos).
const SNIFF_TYPES = ['media', 'xmlhttprequest', 'other'];
const SNIFF_FILTER = { urls: ['http://*/*', 'https://*/*'], types: SNIFF_TYPES };

if (browser.webRequest) {
  browser.webRequest.onBeforeSendHeaders.addListener((d) => {
    if (d.tabId < 0) return;
    if (DRM_URL.test(d.url) && d.method === 'POST') {
      getTabStreams(d.tabId).then((t) => { t.drm = true; saveTabStreams(d.tabId); });
      return;
    }
    const h = {};
    for (const x of d.requestHeaders || []) {
      const name = PASS_HEADERS[x.name.toLowerCase()];
      if (name && x.value) h[name] = x.value;
    }
    pendingHeaders.set(d.requestId, h);
    if (pendingHeaders.size > 400) pendingHeaders.delete(pendingHeaders.keys().next().value);
  }, SNIFF_FILTER, ['requestHeaders']); // Firefox shows Cookie without Chrome's 'extraHeaders'

  browser.webRequest.onHeadersReceived.addListener((d) => {
    if (d.tabId < 0) return;
    noteStream(d).catch(() => {});
  }, SNIFF_FILTER, ['responseHeaders']);

  browser.webRequest.onErrorOccurred.addListener((d) => { pendingHeaders.delete(d.requestId); }, SNIFF_FILTER);

  // A new page in the tab starts a fresh list (moving around inside an app like Facebook doesn't).
  browser.webRequest.onBeforeRequest.addListener((d) => {
    if (d.tabId >= 0 && d.frameId === 0) clearTabStreams(d.tabId);
  }, { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] });
}

browser.tabs.onRemoved.addListener((tabId) => clearTabStreams(tabId));

// ---- Grab links: many links from one page at once (links.html) ----
// Files go to the helper's direct downloader with the page's cookies; video pages go to yt-dlp.

async function grabLinks(tabId, pageUrl, items) {
  const status = await helperStatus();
  if (!status.ok) return status;
  if (!status.ready) return { ok: false, error: 'notready' };
  if (!isWebUrl(pageUrl)) pageUrl = '';
  const tid = Number.isInteger(tabId) ? tabId : undefined;
  let started = 0;
  let failed = 0;
  for (const it of items.slice(0, 300)) {
    if (!isWebUrl(it?.url)) { failed++; continue; }
    let r;
    try {
      if (it.offer) {
        r = await fetchOffer(tid, it.offer, it.name || '', pageUrl);
      } else if (it.kind === 'page') {
        pageQueue.push({ url: it.url, title: it.name || '' });
        r = { ok: true };
      } else {
        const headers = {};
        if (pageUrl) headers.Referer = pageUrl;
        if (browser.cookies) {
          try {
            const c = await browser.cookies.getAll({ url: it.url });
            if (c.length) headers.Cookie = c.map((x) => `${x.name}=${x.value}`).join('; ');
          } catch {}
        }
        const mode = it.type === 'audio' ? 'audio' : it.type === 'video' ? 'video' : 'file';
        r = await startFetch({ kind: 'auto', url: it.url, headers }, { mode, title: fileNameOf(it.url) || it.name || '', pageUrl, tabId: tid });
      }
    } catch (e) {
      r = { ok: false, error: String(e?.message || e) };
    }
    if (r?.ok) started++; else failed++;
    if (it.kind !== 'page') await new Promise((res) => setTimeout(res, 250)); // the helper queues them; this keeps the order
  }
  pumpPages();
  return { ok: true, started, failed };
}

// yt-dlp downloads aren't queued by the helper, so grabbed video pages start two at a time.
const pageQueue = [];
let pageTimer = 0;

async function pumpPages() {
  clearTimeout(pageTimer);
  pageTimer = 0;
  if (!pageQueue.length) return;
  const { jobs = [] } = await browser.storage.session.get('jobs');
  let running = jobs.filter((j) => j.engine !== 'fetch' && ACTIVE.includes(j.state)).length;
  while (pageQueue.length && running < 2) {
    const p = pageQueue.shift();
    const r = await startDownload(p.url, 'video', p.title, {}).catch(() => null);
    if (r?.ok) running++;
  }
  if (pageQueue.length) pageTimer = setTimeout(pumpPages, 3000);
}

// ---- Catch all downloads (optional; needs the "downloads" and "cookies" permissions) ----

async function onDownloadCreated(item) {
  const url = item.finalUrl || item.url;
  if (!isWebUrl(url) || item.byExtensionId === browser.runtime.id || item.state !== 'in_progress') return;
  const s = await getSettings();
  if (!s.catchDownloads) return;
  // Without a working helper, the browser keeps the download.
  const status = await helperStatus();
  if (!status.ok || !helperCan('fetch')) return;
  let cookie = '';
  try {
    if (browser.cookies) cookie = (await browser.cookies.getAll({ url })).map((c) => `${c.name}=${c.value}`).join('; ');
  } catch {}
  try {
    await browser.downloads.cancel(item.id);
    await browser.downloads.erase({ id: item.id });
  } catch {
    return; // already finished or gone: leave it to the browser
  }
  const headers = { 'User-Agent': navigator.userAgent };
  if (cookie) headers.Cookie = cookie;
  if (item.referrer) headers.Referer = item.referrer;
  const name = (item.filename || '').split(/[\\/]/).pop() || fileNameOf(url);
  const r = await startFetch({ kind: 'file', url, name, headers }, { mode: 'file', title: name || hostOf(url), pageUrl: url });
  if (!r.ok) {
    // Give the download back to the browser.
    browser.downloads.download({ url }).catch(() => {});
  }
}

let catchingDownloads = false;
function syncCatchDownloads() {
  if (catchingDownloads || !browser.downloads?.onCreated) return;
  browser.downloads.onCreated.addListener(onDownloadCreated);
  catchingDownloads = true;
}
syncCatchDownloads();
browser.permissions.onAdded.addListener(syncCatchDownloads);

// ---- Direct downloads survive a browser restart (they keep their parts and resume) ----

async function saveUnfinishedFetches(jobs) {
  const keep = jobs.filter((j) => (j.engine === 'fetch' && j.fetch && [...ACTIVE, 'paused', 'scheduled'].includes(j.state))
    || (j.state === 'scheduled' && j.dl));
  const { unfinished = [] } = await browser.storage.local.get('unfinished');
  if (!keep.length && !unfinished.length) return;
  await browser.storage.local.set({ unfinished: keep.slice(0, MAX_JOBS) });
}

browser.runtime.onStartup.addListener(async () => {
  const { unfinished = [] } = await browser.storage.local.get('unfinished');
  if (!unfinished.length) return;
  await withJobs((jobs) => {
    for (const u of unfinished) {
      if (jobs.some((j) => j.id === u.id)) continue;
      if (u.state === 'scheduled') jobs.push({ ...u, waiting: false, speed: '', eta: '' });
      else jobs.push({ ...u, state: 'paused', waiting: false, speed: '', eta: '', pausedNote: 'Stopped when the browser closed. Click Resume to continue.' });
    }
  });
});

// ---- Speed limit and download hours ----

// The helper gets the speed limit each time it starts, and again whenever it changes.
async function sendConfig(p) {
  const s = await getSettings();
  try { p.postMessage({ type: 'config', limitKBps: Number(s.speedLimitKBps) || 0 }); } catch {}
}

const SCHEDULE_START = 'haul-schedule-start';
const SCHEDULE_END = 'haul-schedule-end';

function minutesOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

async function getSchedule() {
  const s = await getSettings();
  const sc = { ...DEFAULTS.schedule, ...(s.schedule || {}) };
  const start = minutesOf(sc.start);
  const end = minutesOf(sc.end);
  return { ...sc, on: !!sc.on && start != null && end != null && start !== end, startMin: start, endMin: end };
}

// Inside the hours? The window can wrap midnight, like 23:00 to 06:00.
function inWindow(sc, date = new Date()) {
  if (!sc.on) return true;
  const now = date.getHours() * 60 + date.getMinutes();
  return sc.startMin < sc.endMin ? now >= sc.startMin && now < sc.endMin : now >= sc.startMin || now < sc.endMin;
}

// null when a download may start now, otherwise the time it will start, like "02:00".
async function scheduleHold() {
  const sc = await getSchedule();
  return inWindow(sc) ? null : sc.start;
}

// The next time the clock shows hh:mm, as a timestamp.
function nextAt(min) {
  const d = new Date();
  d.setSeconds(0, 0);
  d.setHours(Math.floor(min / 60), min % 60);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

async function syncScheduleAlarms() {
  if (!browser.alarms) return;
  await browser.alarms.clear(SCHEDULE_START);
  await browser.alarms.clear(SCHEDULE_END);
  const sc = await getSchedule();
  if (!sc.on) return startScheduledJobs(); // switched off: anything waiting starts now
  browser.alarms.create(SCHEDULE_START, { when: nextAt(sc.startMin), periodInMinutes: 24 * 60 });
  browser.alarms.create(SCHEDULE_END, { when: nextAt(sc.endMin), periodInMinutes: 24 * 60 });
  if (inWindow(sc)) startScheduledJobs();
  else holdRunningFetches(sc.start);
}

// Starts a waiting download (the alarm, or a click on "Start now").
async function startScheduled(id) {
  const j = await getJob(id);
  if (!j || j.state !== 'scheduled') return { ok: false, error: 'This download is not waiting.' };
  if (j.engine === 'fetch' && j.fetch) return startFetch(j.fetch, { id, force: true });
  if (j.dl) {
    const status = await helperStatus();
    if (!status.ok) return status;
    if (!status.ready) return { ok: false, error: 'notready' };
    await updateJob(id, { state: 'queued', waitUntil: undefined, dl: undefined });
    connect().postMessage(j.dl);
    return { ok: true };
  }
  return { ok: false, error: 'This download can no longer be started.' };
}

async function startScheduledJobs() {
  const { jobs = [] } = await browser.storage.session.get('jobs');
  // Oldest first, so they start in the order they were added.
  for (const j of jobs.filter((x) => x.state === 'scheduled').reverse()) {
    await startScheduled(j.id).catch(() => {});
  }
}

// When the hours end, direct downloads pause (keeping their parts) and wait for next time.
// yt-dlp downloads can't pause, so those finish.
const holdingIds = new Set(); // jobs being paused for the download hours
async function holdRunningFetches(start) {
  const { jobs = [] } = await browser.storage.session.get('jobs');
  for (const j of jobs) {
    if (j.engine !== 'fetch' || !ACTIVE.includes(j.state)) continue;
    holdingIds.add(j.id);
    await updateJob(j.id, { state: 'scheduled', waitUntil: start, waiting: false, speed: '', eta: '' });
    try { connect().postMessage({ type: 'pause', id: j.id }); } catch {}
  }
}

function onPaused(id) {
  const held = holdingIds.delete(id);
  return withJobs((jobs) => {
    const j = jobs.find((x) => x.id === id);
    if (!j) return;
    // Paused for the download hours: it stays "waiting" (a late progress report may have said "running").
    const state = held || j.state === 'scheduled' ? 'scheduled' : 'paused';
    Object.assign(j, { state, waiting: false, speed: '', eta: '' });
  });
}

if (browser.alarms) {
  browser.alarms.onAlarm.addListener(async (alarm) => {
    const sc = await getSchedule();
    if (!sc.on) return;
    if (alarm.name === SCHEDULE_START) startScheduledJobs();
    if (alarm.name === SCHEDULE_END) holdRunningFetches(sc.start);
  });
}

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  if (changes.speedLimitKBps && port) sendConfig(port);
  if (changes.schedule) syncScheduleAlarms();
});
browser.runtime.onInstalled.addListener(() => { syncScheduleAlarms(); });
// After a restart, give the unfinished downloads a moment to come back, then start any whose time has come.
browser.runtime.onStartup.addListener(() => { setTimeout(syncScheduleAlarms, 2000); });
