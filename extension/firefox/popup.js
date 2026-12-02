const $ = (id) => document.getElementById(id);

let settings;
let page = { url: '', title: '', tabId: null };
let scope = 'one'; // 'one' | 'all' (whole playlist)

init();

async function init() {
  settings = await getSettings();
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  page = { url: tab?.url || '', title: tab?.title || '', tabId: tab?.id };

  $('settings').onclick = (e) => { e.preventDefault(); browser.runtime.openOptionsPage(); };
  $('allDownloads').onclick = (e) => { e.preventDefault(); browser.tabs.create({ url: 'downloads.html' }); };

  // The paste box and the downloads list work on any tab.
  $('paste').onsubmit = pasteDownload;
  $('openFolder').onclick = () => browser.runtime.sendMessage({ cmd: 'openFolder', folder: settings.folder });
  $('clear').onclick = () => browser.runtime.sendMessage({ cmd: 'clearFinished' });
  renderJobs();
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes.jobs) renderJobs(changes.jobs.newValue);
  });

  if (!isWebUrl(page.url)) {
    $('pageTitle').textContent = 'Nothing to save here';
    $('pageTools').hidden = true;
    $('noPage').hidden = false;
    return;
  }
  $('pageTitle').textContent = page.title || page.url;
  $('pageHost').textContent = hostOf(page.url);
  $('grabLinks').hidden = false;
  $('grabLinks').onclick = grabLinks;

  document.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
  showTab(settings.tab);

  // Phone
  renderQr();
  renderPair();
  $('sendPhone').onclick = sendPhone;
  $('showQr').onclick = () => { $('qrBox').hidden = !$('qrBox').hidden; };
  $('pairLink').onclick = (e) => { e.preventDefault(); browser.tabs.create({ url: 'options.html#pair' }); };
  $('copy').onclick = async () => {
    await navigator.clipboard.writeText(page.url);
    flash($('copy'), 'Copied');
  };
  $('switchMode').onclick = async () => {
    settings.qrMode = settings.qrMode === 'haul' ? 'plain' : 'haul';
    await saveSettings({ qrMode: settings.qrMode });
    renderQr();
  };

  // PC
  document.querySelectorAll('[data-mode]').forEach((b) => (b.onclick = () => setMode(b.dataset.mode)));
  STATIC_QUALITIES = [...$('quality').options].map((o) => [o.value, o.textContent]);
  renderQualities();
  $('audioFormat').value = settings.audioFormat;
  $('quality').onchange = () => {
    settings.quality = $('quality').value;
    saveSettings({ quality: settings.quality });
  };
  $('audioFormat').onchange = () => saveSettings({ audioFormat: $('audioFormat').value });
  setMode(settings.mode);
  $('download').onclick = download;

  // Playlist and clip
  if (isPlaylistUrl(page.url)) {
    $('scopeRow').hidden = false;
    document.querySelectorAll('[data-scope]').forEach((b) => (b.onclick = () => setScope(b.dataset.scope)));
    setScope(isPlaylistOnly(page.url) ? 'all' : 'one');
  }
  $('clipOn').onchange = () => { $('clipBox').hidden = !$('clipOn').checked; };
  $('fromNow').onclick = async () => { const t = await videoTime(); if (t != null) $('clipFrom').value = fmtTime(t); };
  $('toNow').onclick = async () => { const t = await videoTime(); if (t != null) $('clipTo').value = fmtTime(t); };
  $('setup').onclick = () => browser.tabs.create({ url: 'options.html#desktop' });
  $('getHelper').onclick = () => browser.tabs.create({ url: HELPER_DOWNLOAD_URL });

  if (settings.appPromo) {
    $('appPromo').hidden = false;
    $('promoClose').onclick = () => { $('appPromo').hidden = true; saveSettings({ appPromo: false }); };
    $('promoOpen').onclick = () => browser.tabs.create({ url: SITE_URL + '/#gethaul' });
    $('promoQr').onclick = () => {
      const show = $('promoQrBox').hidden;
      $('promoQrBox').hidden = $('promoHint').hidden = !show;
      if (show) drawQr($('promoCanvas'), ANDROID_URL, 180);
    };
  }
  if (!settings.inpageButton || !(await browser.permissions.contains(ALL_SITES))) {
    $('tip').hidden = false;
    $('tipOn').onclick = (e) => { e.preventDefault(); browser.tabs.create({ url: settings.inpageButton ? 'options.html#welcome' : 'options.html#inpage' }); };
  }
}

function showTab(name) {
  document.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  $('phone').hidden = name !== 'phone';
  $('pc').hidden = name !== 'pc';
  saveSettings({ tab: name });
  if (name === 'pc') checkHelper();
}

function renderQr() {
  drawQr($('qr'), phoneLink(page.url, settings.qrMode), 220);
  if (settings.qrMode === 'haul') {
    $('qrHint').textContent = 'Scan with your phone camera. It opens straight in Haul.';
    $('switchMode').textContent = 'Not opening Haul?';
    $('switchMode').title = 'Use the plain page link instead, then share it to Haul on your phone';
  } else {
    $('qrHint').textContent = 'Scan with your phone camera, then tap Share and pick Haul.';
    $('switchMode').textContent = 'Open in Haul directly';
    $('switchMode').title = 'Needs the latest Haul app on your phone';
  }
}

let helperChecked = false;
async function checkHelper() {
  if (helperChecked) return;
  helperChecked = true;
  const s = await browser.runtime.sendMessage({ cmd: 'status' });
  $('pcChecking').hidden = true;
  if (!s.ok || !s.ready) {
    $('pcMissing').hidden = false;
    return;
  }
  $('pcReady').hidden = false;
  loadFormats();
  loadFound();
  checkHelperUpdate();
}

// ---- "Helper update available" ----

async function checkHelperUpdate() {
  const u = await browser.runtime.sendMessage({ cmd: 'helperUpdateCheck' });
  if (!u?.ok || !u.available) return;
  $('helperUpdateText').textContent = `Helper ${u.latest} is available`;
  $('helperUpdate').hidden = false;
  $('helperUpdateBtn').onclick = async () => {
    if (!u.canSelfUpdate) {
      // Helpers older than 0.8.0 can't update themselves: get the new one once by hand.
      browser.tabs.create({ url: u.downloadUrl });
      return;
    }
    $('helperUpdateBtn').disabled = true;
    $('helperUpdateBtn').textContent = 'Updating…';
    $('helperUpdateText').textContent = `Downloading helper ${u.latest}…`;
    const r = await browser.runtime.sendMessage({ cmd: 'helperUpdate' });
    $('helperUpdateBtn').hidden = true;
    if (r?.ok) {
      $('helperUpdateText').textContent = r.updated ? `Updated to helper ${r.version}` : 'The helper is up to date';
      $('helperUpdate').classList.add('done');
    } else {
      $('helperUpdateText').textContent = r?.error || 'The update failed. Try again later.';
      $('helperUpdate').classList.add('failed');
    }
  };
}

// ---- The qualities this video really has, with sizes (the helper asks yt-dlp) ----

let STATIC_QUALITIES = [];
let formats = null;

async function loadFormats() {
  $('formatsNote').hidden = false;
  const r = await browser.runtime.sendMessage({ cmd: 'formats', url: page.url });
  $('formatsNote').hidden = true;
  if (!r?.ok) return; // an older helper, or a page yt-dlp can't read: keep the usual list
  formats = r;
  renderQualities();
}

function renderQualities() {
  const sel = $('quality');
  const one = formats && scope !== 'all'; // a playlist's videos can all differ, so it keeps the usual list
  if (one && formats.video?.length) {
    const pick = pickQuality(formats.video, settings.quality);
    sel.replaceChildren(...formats.video.map((q) => new Option(
      [qualityName(q.res), fmtSize(q.size, q.approx)].filter(Boolean).join(' · '), String(q.res), false, q === pick)));
  } else if (one) {
    sel.replaceChildren(new Option('Original quality', settings.quality, true, true));
  } else {
    const list = [...STATIC_QUALITIES];
    if (!list.some(([v]) => v === settings.quality)) list.push([settings.quality, 'Up to ' + qualityName(Number(settings.quality))]);
    sel.replaceChildren(...list.map(([v, text]) => new Option(text, v, false, v === settings.quality)));
  }
  for (const o of $('audioFormat').options) {
    o.dataset.name ||= o.textContent;
    const size = one ? audioSize(formats.audio, o.value) : '';
    o.textContent = [o.dataset.name, size].filter(Boolean).join(' · ');
  }
}

function setMode(mode) {
  settings.mode = mode;
  saveSettings({ mode });
  document.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.mode === mode)));
  $('quality').hidden = mode !== 'video';
  $('audioFormat').hidden = mode !== 'audio';
}

async function download() {
  $('pcError').hidden = true;
  const opts = { playlist: scope === 'all' };
  if (!opts.playlist && $('clipOn').checked) {
    const from = parseTime($('clipFrom').value);
    const to = parseTime($('clipTo').value);
    $('clipFrom').classList.toggle('bad', Number.isNaN(from));
    $('clipTo').classList.toggle('bad', Number.isNaN(to));
    if (Number.isNaN(from) || Number.isNaN(to)) return showError('Write times like 1:20 or 1:02:03.');
    if (to != null && to <= (from || 0)) return showError('The clip has to end after it starts.');
    opts.start = from || 0;
    if (to != null) opts.end = to;
  }
  $('download').disabled = true;
  const r = await browser.runtime.sendMessage({ cmd: 'download', url: page.url, mode: settings.mode, title: page.title, opts, tabId: page.tabId });
  $('download').disabled = false;
  if (!r.ok) {
    if (r.error === 'missing' || r.error === 'notready') {
      $('pcReady').hidden = true;
      $('pcMissing').hidden = false;
    } else {
      showError(r.error);
    }
  }
}

function showError(text) {
  $('pcError').textContent = text;
  $('pcError').hidden = false;
}

function setScope(s) {
  scope = s;
  document.querySelectorAll('[data-scope]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.scope === s)));
  $('clipRow').hidden = s === 'all';
  $('clipBox').hidden = s === 'all' || !$('clipOn').checked;
  $('download').textContent = s === 'all' ? 'Download all' : 'Download';
  renderQualities();
}

// The current time of the biggest video on the page.
async function videoTime() {
  try {
    const [res] = await browser.scripting.executeScript({
      target: { tabId: page.tabId },
      func: () => {
        const vids = [...document.querySelectorAll('video')].sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
        return vids[0] ? vids[0].currentTime : null;
      },
    });
    if (res?.result == null) showError('No video found on this page.');
    return res?.result ?? null;
  } catch {
    showError("Couldn't read the video's time on this page.");
    return null;
  }
}

// ---- Phone ----

async function renderPair() {
  const { pair } = await browser.storage.local.get('pair');
  $('paired').hidden = !pair;
  $('qrBox').hidden = !!pair;
  $('showQr').hidden = !pair;
  $('switchMode').hidden = !!pair;
  $('pairTip').hidden = !!pair;
  if (pair) $('deviceName').textContent = pair.device;
}

async function sendPhone() {
  const b = $('sendPhone');
  b.disabled = true;
  $('sendStatus').textContent = 'Sending…';
  const r = await browser.runtime.sendMessage({ cmd: 'phoneSend', url: page.url, title: page.title, mode: 'video' });
  b.disabled = false;
  $('sendStatus').textContent = r.ok ? `Sent. It'll open in Haul on ${r.device}.` : r.error;
  if (!r.ok) renderPair();
}

async function renderJobs(jobs) {
  if (!jobs) ({ jobs = [] } = await browser.storage.session.get('jobs'));
  const list = $('jobs');
  list.replaceChildren();
  for (const j of jobs) {
    const li = document.createElement('li');
    li.className = j.state;
    const active = ['queued', 'running', 'processing'].includes(j.state);
    const direct = j.engine === 'fetch';

    const top = document.createElement('div');
    top.className = 'top';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = j.title;
    name.title = j.title;
    const kind = document.createElement('span');
    kind.className = 'kind';
    kind.textContent = jobKind(j);
    top.append(name, kind);
    if (active || j.state === 'paused' || j.state === 'scheduled') {
      const x = document.createElement('button');
      x.className = 'x';
      x.textContent = '×';
      x.title = 'Cancel';
      x.onclick = () => browser.runtime.sendMessage({ cmd: 'cancel', id: j.id });
      top.append(x);
    }
    li.append(top);

    if (active) {
      const bar = document.createElement('div');
      bar.className = 'bar' + (j.percent == null || j.state === 'processing' ? ' indeterminate' : '');
      const fill = document.createElement('i');
      if (j.percent != null && j.state !== 'processing') fill.style.width = j.percent + '%';
      bar.append(fill);
      li.append(bar);
    }

    const line = document.createElement('div');
    line.className = 'line';
    const text = document.createElement('span');
    text.textContent = jobLine(j);
    line.append(text);
    if (direct && (j.state === 'running' || j.state === 'queued')) {
      line.append(linkButton('Pause', () => browser.runtime.sendMessage({ cmd: 'pause', id: j.id })));
    } else if (direct && (j.state === 'paused' || (j.state === 'error' && j.fetch))) {
      line.append(linkButton(j.state === 'error' ? 'Try again' : 'Resume', () => browser.runtime.sendMessage({ cmd: 'resume', id: j.id })));
    } else if (j.state === 'scheduled') {
      line.append(linkButton('Start now', () => browser.runtime.sendMessage({ cmd: 'startNow', id: j.id })));
    }
    if (j.state === 'error') {
      line.append(linkButton('Send report', () => browser.tabs.create({ url: 'report.html?id=' + encodeURIComponent(j.id) })));
    }
    if (j.state === 'done' && j.file) {
      const show = document.createElement('button');
      show.className = 'link';
      show.textContent = j.playlist ? 'Open folder' : 'Show in folder';
      show.onclick = () => browser.runtime.sendMessage({ cmd: j.playlist ? 'open' : 'reveal', path: j.file });
      line.append(show);
    }
    li.append(line);
    list.append(li);
  }
  $('jobsActions').hidden = jobs.length === 0;
}

function flash(btn, text) {
  const old = btn.textContent;
  btn.textContent = text;
  setTimeout(() => (btn.textContent = old), 1200);
}

function linkButton(label, onclick) {
  const b = document.createElement('button');
  b.className = 'link';
  b.textContent = label;
  b.onclick = onclick;
  return b;
}

// ---- Grab all links on this page (opens links.html) ----

// Runs inside the page: its links, plus media files the page embeds. Must not use anything outside itself.
function collectLinks() {
  const out = [];
  const add = (url, text, extra) => { if (url && !/^(blob|data|javascript|mailto|tel):/i.test(url)) out.push({ url, text: text || '', ...extra }); };
  for (const a of document.querySelectorAll('a[href]')) add(a.href, a.textContent.replace(/\s+/g, ' ').trim() || a.title || a.getAttribute('aria-label') || '');
  for (const m of document.querySelectorAll('video, audio')) {
    const kind = m.tagName === 'AUDIO' ? 'audio' : 'video';
    add(m.currentSrc || m.src, document.title, { media: kind });
    for (const s of m.querySelectorAll('source[src]')) add(s.src, document.title, { media: kind });
  }
  for (const img of document.querySelectorAll('img[src]')) {
    if (img.naturalWidth >= 400 && img.naturalHeight >= 300) add(img.currentSrc || img.src, img.alt, { big: true });
  }
  return out.slice(0, 3000);
}

async function grabLinks() {
  const b = $('grabLinks');
  b.disabled = true;
  b.lastChild.textContent = ' Looking…';
  let results;
  try {
    results = await browser.scripting.executeScript({ target: { tabId: page.tabId, allFrames: true }, func: collectLinks });
  } catch {
    try { results = await browser.scripting.executeScript({ target: { tabId: page.tabId }, func: collectLinks }); } catch {}
  }
  if (!results) {
    b.disabled = false;
    b.lastChild.textContent = " Can't read page";
    return;
  }
  const links = results.flatMap((r) => r.result || []);
  await browser.storage.session.set({ ['grab:' + page.tabId]: { pageUrl: page.url, title: page.title, links, at: Date.now() } });
  browser.tabs.create({ url: 'links.html?tab=' + page.tabId });
  window.close();
}

// ---- Paste any link ----

async function pasteDownload(e) {
  e.preventDefault();
  const url = $('pasteUrl').value.trim();
  const msg = $('pasteMsg');
  if (!url) return;
  $('pasteGo').disabled = true;
  const r = await browser.runtime.sendMessage({ cmd: 'smartDownload', url });
  $('pasteGo').disabled = false;
  msg.hidden = false;
  msg.classList.toggle('bad', !r?.ok);
  if (r?.ok) {
    msg.textContent = 'Added to your downloads.';
    $('pasteUrl').value = '';
    setTimeout(() => { msg.hidden = true; }, 2500);
  } else if (r?.error === 'missing' || r?.error === 'notready') {
    msg.textContent = 'Set up the Haul PC helper first (Settings, Download on this PC).';
  } else {
    msg.textContent = r?.error || "Couldn't start that download.";
  }
}

// ---- Streams the page played (backup for links yt-dlp can't read) ----

const FOUND_LABEL = { hls: 'Video stream', dash: 'Video with sound', video: 'Video only (no sound)', audio: 'Sound only' };
const FOUND_NOTE = { hls: 'All qualities', dash: 'What is playing', video: '', audio: '' };
let foundOpen = false;

async function loadFound() {
  const r = await browser.runtime.sendMessage({ cmd: 'streams', tabId: page.tabId });
  if (!r?.ok) return;
  // One row per kind and size: the same video often shows up several times.
  const seen = new Set();
  const offers = r.offers.filter((o) => {
    const key = o.kind + ':' + (o.size || o.url);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 8);
  $('found').hidden = !offers.length && !r.drm;
  $('foundDrm').hidden = !r.drm;
  $('foundCount').textContent = offers.length ? String(offers.length) : '';
  const shown = foundOpen ? offers : offers.slice(0, 1);
  $('foundMore').hidden = offers.length < 2;
  $('foundMore').textContent = foundOpen ? 'Show less' : `Show ${offers.length - 1} more`;
  $('foundMore').onclick = () => { foundOpen = !foundOpen; loadFound(); };
  $('foundList').replaceChildren(...shown.map((o, i) => {
    const li = document.createElement('li');
    const what = document.createElement('div');
    what.className = 'what';
    const b = document.createElement('b');
    b.textContent = FOUND_LABEL[o.kind] || 'Media';
    const sub = document.createElement('span');
    if (i === 0) {
      const best = document.createElement('span');
      best.className = 'best';
      best.style.display = 'inline';
      best.textContent = 'Best · ';
      sub.append(best);
    }
    sub.append([FOUND_NOTE[o.kind], fmtSize(o.size)].filter(Boolean).join(' · ') || 'Size unknown');
    what.append(b, sub);
    what.title = o.url;
    const go = document.createElement('button');
    go.className = 'btn small' + (i === 0 ? ' primary' : '');
    go.textContent = 'Save';
    go.onclick = async () => {
      go.disabled = true;
      const res = await browser.runtime.sendMessage({ cmd: 'fetchStream', tabId: page.tabId, offer: o.id, title: page.title, pageUrl: page.url });
      go.disabled = false;
      if (!res?.ok) showError(res?.error || "Couldn't start that download.");
      else go.textContent = 'Added';
    };
    li.append(what, go);
    return li;
  }));
}
