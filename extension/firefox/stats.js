// Anonymous usage stats and "Send report", loaded by the background page (manifest: common.js, stats.js, background.js).
//
// Usage stats ("Send anonymous usage stats" in settings, on unless turned off): when the browser
// starts or Haul is used, at most every few hours, a small ping goes to the Haul website with a
// random ID this extension made for itself (not a browser ID), the extension, browser, system and
// helper versions, CPU type, language, and how many downloads were made since the last ping,
// counted per site name, video or audio, quality and whether they worked. Never links, titles,
// file names or browsing history.
//
// Send report: the Downloads page and popup offer it on a failed download; the person can add a
// note and an email for a reply, and the report shows on the website's admin Failures page.

const USAGE_GAP_MS = 3 * 60 * 60 * 1000;

async function usageOn() {
  const { usageStats } = await browser.storage.sync.get({ usageStats: true });
  return usageStats !== false;
}

async function usageId() {
  const { usageId: id } = await browser.storage.local.get('usageId');
  if (id) return id;
  const fresh = crypto.randomUUID();
  await browser.storage.local.set({ usageId: fresh });
  return fresh;
}

function usageDay(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function usageQuality(j) {
  if (j.mode === 'audio') return String(j.audioFormat || '').toLowerCase().slice(0, 20);
  if (j.engine === 'fetch') return 'file';
  const q = String(j.quality || '');
  return /^\d{3,4}$/.test(q) ? q + 'p' : q === 'best' ? 'best' : '';
}

let usageLock = Promise.resolve();
function usageLocked(fn) {
  usageLock = usageLock.catch(() => {}).then(fn);
  return usageLock;
}

// Counts one finished (ok) or failed download.
function usageRecord(j, ok) {
  return usageLocked(async () => {
    if (!j || !(await usageOn())) return;
    let host = '';
    try { host = new URL(j.url).hostname.toLowerCase().replace(/^(www|m)\./, ''); } catch { return; }
    const kind = j.engine === 'fetch' && j.mode !== 'audio' ? 'file' : j.mode === 'audio' ? 'audio' : 'video';
    const key = [usageDay(), host.slice(0, 100), kind, usageQuality(j), ok ? 1 : 0].join('|');
    const { usagePending = {} } = await browser.storage.local.get('usagePending');
    if (Object.keys(usagePending).length > 250 && !(key in usagePending)) return;
    usagePending[key] = (usagePending[key] || 0) + 1;
    await browser.storage.local.set({ usagePending });
  }).catch(() => {});
}

async function usageBrowser() {
  const brands = navigator.userAgentData?.brands || [];
  const b = brands.find((x) => /Edge|Opera|Chrome|Brave/i.test(x.brand) && !/Not/i.test(x.brand));
  if (b) return `${b.brand.replace('Google ', '').replace('Microsoft ', '')} ${b.version}`.slice(0, 40);
  const m = navigator.userAgent.match(/(Firefox|Edg|Chrome)\/(\d+)/);
  return m ? `${m[1] === 'Edg' ? 'Edge' : m[1]} ${m[2]}` : BROWSER_NAME;
}

// Sends the ping if the last one was long enough ago (or force). Safe to call often.
function usagePing(force) {
  return usageLocked(async () => {
    if (!(await usageOn())) return;
    const now = Date.now();
    const { usageLast = 0, usageLastDay = '', usagePending = {} } = await browser.storage.local.get(['usageLast', 'usageLastDay', 'usagePending']);
    if (!force && now - usageLast < USAGE_GAP_MS && usageLastDay === usageDay()) return;
    const info = await browser.runtime.getPlatformInfo().catch(() => ({}));
    const OS = { win: 'Windows', mac: 'macOS', linux: 'Linux', cros: 'ChromeOS', android: 'Android', openbsd: 'OpenBSD' };
    const downloads = Object.entries(usagePending).map(([k, n]) => {
      const [day, site, kind, quality, ok] = k.split('|');
      return { day, site: site || '?', kind, quality: quality || null, ok: ok === '1', n: Math.min(1000, n) };
    });
    const helper = typeof helperInfo === 'object' && helperInfo ? helperInfo.version : null;
    const body = {
      source: 'extension', id: await usageId(), version: browser.runtime.getManifest().version,
      os: OS[info.os] || info.os || null, cpu: (info.arch || '').slice(0, 30) || null, browser: await usageBrowser(),
      helper: helper || null, lang: (navigator.language || '').slice(0, 12) || null, downloads,
    };
    let status = 0;
    try {
      const r = await fetch(SITE_URL + '/api/usage', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store', body: JSON.stringify(body),
      });
      status = r.status;
    } catch { return; }
    if ((status >= 200 && status < 300) || status === 422) {
      // Forget the counts that went; keep any added while the ping was on its way.
      const { usagePending: now2 = {} } = await browser.storage.local.get('usagePending');
      for (const [k, n] of Object.entries(usagePending)) {
        const rest = (now2[k] || 0) - n;
        if (rest > 0) now2[k] = rest; else delete now2[k];
      }
      await browser.storage.local.set({ usagePending: now2, usageLast: now, usageLastDay: usageDay() });
    }
  }).catch(() => {});
}

// Turning the setting off drops counts that weren't sent.
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync' || !changes.usageStats) return;
  if (changes.usageStats.newValue === false) browser.storage.local.remove(['usagePending', 'usageLast', 'usageLastDay']);
  else usagePing(true);
});

// ---- Send report (by hand, from a failed download) ----

async function findJob(id) {
  const { jobs = [] } = await browser.storage.session.get('jobs');
  const j = jobs.find((x) => x.id === id);
  if (j) return j;
  const { history = [] } = await browser.storage.local.get('history');
  return history.find((x) => x.id === id) || null;
}

async function sendManualReport(id, note, email) {
  const j = await findJob(id);
  if (!j || !j.url) return { ok: false, error: "That download isn't in the list any more." };
  const helper = typeof helperInfo === 'object' && helperInfo ? helperInfo : {};
  try {
    const r = await fetch(SITE_URL + '/api/reports', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({
        source: 'extension',
        version: browser.runtime.getManifest().version,
        helper: helper.version || null,
        ytdlp: helper.ytdlp || null,
        browser: (await usageBrowser()).slice(0, 60),
        url: j.url,
        mode: j.mode === 'audio' ? 'audio' : 'video',
        options: { quality: j.quality, audioFormat: j.audioFormat, container: j.container, clip: j.start != null || j.end != null,
          subs: !!j.subs && j.subs !== 'off', sponsorBlock: j.sponsorBlock, chapters: !!j.chapters, playlist: !!j.playlist, engine: j.engine || 'yt-dlp' },
        error: String(j.error || 'No error message').slice(0, 2000),
        log: String(j.error || '').slice(-8000) || null,
        manual: true,
        note: String(note || '').trim().slice(0, 1000) || null,
        email: String(email || '').trim().slice(0, 200) || null,
      }),
    });
    if (r.ok) {
      const { reported = [] } = await browser.storage.local.get('reported');
      await browser.storage.local.set({ reported: [id, ...reported.filter((x) => x !== id)].slice(0, 200) });
      return { ok: true };
    }
    const d = await r.json().catch(() => ({}));
    return { ok: false, error: typeof d.detail === 'string' ? d.detail : `The website said no (${r.status}). Try again later.` };
  } catch {
    return { ok: false, error: "Couldn't reach the Haul website. Check your connection and try again." };
  }
}

browser.runtime.onStartup.addListener(() => { setTimeout(() => usagePing(), 5000); });
browser.runtime.onInstalled.addListener(() => { setTimeout(() => usagePing(true), 5000); });
