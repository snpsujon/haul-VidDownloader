// "Grab links": every link and media file the popup found on a page, to pick and download at once.
// The popup collects them and keeps them in session storage under "grab:<tabId>".

const $ = (id) => document.getElementById(id);
const api = globalThis.browser || chrome;

const TYPES = [
  ['video', 'Videos', /\.(mp4|m4v|mkv|webm|mov|avi|flv|wmv|mpe?g|3gp|ts|m3u8)$/i],
  ['audio', 'Audio', /\.(mp3|m4a|aac|ogg|oga|opus|flac|wav|wma)$/i],
  ['archive', 'Archives', /\.(zip|rar|7z|tar|gz|tgz|bz2|xz|zst)$/i],
  ['doc', 'Documents', /\.(pdf|epub|mobi|docx?|xlsx?|pptx?|odt|ods|odp|csv|txt|rtf)$/i],
  ['program', 'Programs', /\.(exe|msi|msix|dmg|pkg|deb|rpm|appimage|apk|aab|iso|img|bin|jar)$/i],
  ['image', 'Images', /\.(jpe?g|png|gif|webp|avif|bmp|tiff?|svg|heic)$/i],
  ['page', 'Video pages', null],
  ['other', 'Other links', null],
];

// Links to one video on a site yt-dlp knows well.
const VIDEO_PAGE = [
  [/(^|\.)youtube\.com$/, /^\/(watch|shorts\/|live\/)/],
  [/^youtu\.be$/, /^\/[\w-]{6,}/],
  [/(^|\.)vimeo\.com$/, /^\/(\d+|.+\/videos?\/\d+)/],
  [/(^|\.)tiktok\.com$/, /\/video\/\d+/],
  [/(^|\.)instagram\.com$/, /^\/(p|reels?|tv)\//],
  [/(^|\.)facebook\.com$/, /\/(videos|reel|watch)\b|^\/share\/[vr]\//],
  [/^fb\.watch$/, /^\/./],
  [/(^|\.)(x|twitter)\.com$/, /\/status\/\d+/],
  [/(^|\.)dailymotion\.com$/, /^\/video\//],
  [/(^|\.)twitch\.tv$/, /\/(videos\/\d+|clip\/)/],
  [/(^|\.)soundcloud\.com$/, /^\/[^/]+\/[^/]+$/],
  [/(^|\.)reddit\.com$/, /\/comments\//],
  [/(^|\.)bilibili\.com$/, /^\/video\//],
];

const params = new URLSearchParams(location.search);
const tabId = Number(params.get('tab'));
let items = [];       // { url, text, type, host }
let picked = new Set();
let shown = new Set(TYPES.map(([t]) => t).filter((t) => t !== 'other' && t !== 'image'));
let pageUrl = '';
let pageTitle = '';

(async () => {
  const key = 'grab:' + tabId;
  const data = (await api.storage.session.get(key))[key];
  if (!data) {
    $('from').textContent = 'This list has expired. Open Haul on the page again and click "Grab all links".';
    $('empty').hidden = false;
    return;
  }
  pageUrl = data.pageUrl || '';
  pageTitle = data.title || '';
  $('from').textContent = 'From ' + (pageTitle || pageUrl) + (pageTitle ? ' · ' + hostOf(pageUrl) : '');
  document.title = 'Grab links · ' + (pageTitle || hostOf(pageUrl));
  items = classifyAll(data.links || []);
  // Media the page actually played (the "Found on this page" list) goes on top.
  try {
    const r = await api.runtime.sendMessage({ cmd: 'streams', tabId });
    for (const o of r?.offers || []) {
      if (o.kind === 'dash' || items.some((i) => i.url === o.url)) continue;
      items.unshift({ url: o.url, text: (o.kind === 'hls' ? 'Stream' : o.kind === 'audio' ? 'Audio' : 'Video') + ' this page played', type: o.kind === 'audio' ? 'audio' : 'video', host: hostOf(o.url), offer: o.id });
    }
  } catch {}
  // Videos, audio and files start ticked; plain links and images don't.
  for (const i of items) if (!['other', 'image', 'page'].includes(i.type)) picked.add(i.url);

  $('q').oninput = render;
  $('all').onclick = () => { for (const i of visible()) picked.add(i.url); render(); };
  $('none').onclick = () => { picked.clear(); render(); };
  $('go').onclick = go;
  render();
})();

function typeOf(u) {
  const path = u.pathname.toLowerCase();
  for (const [t, , re] of TYPES) if (re && re.test(path)) return t;
  const host = u.hostname.replace(/^www\.|^m\./, '');
  if (VIDEO_PAGE.some(([h, p]) => h.test(host) && p.test(u.pathname + u.search))) return 'page';
  return 'other';
}

function classifyAll(links) {
  const seen = new Set();
  const out = [];
  for (const l of links) {
    let u;
    try { u = new URL(l.url); } catch { continue; }
    if (!/^https?:$/.test(u.protocol)) continue;
    u.hash = '';
    const url = u.href;
    if (seen.has(url) || url === pageUrl) continue;
    seen.add(url);
    const type = l.media ? (l.media === 'audio' ? 'audio' : 'video') : typeOf(u);
    if (type === 'image' && !l.big) continue; // icons and thumbnails
    out.push({ url, text: (l.text || '').trim().slice(0, 200), type, host: hostOf(url) });
  }
  return out;
}

function visible() {
  const q = $('q').value.trim().toLowerCase();
  return items.filter((i) => shown.has(i.type) && (!q || i.url.toLowerCase().includes(q) || i.text.toLowerCase().includes(q)));
}

function render() {
  const counts = {};
  for (const i of items) counts[i.type] = (counts[i.type] || 0) + 1;
  $('chips').replaceChildren(...TYPES.filter(([t]) => counts[t]).map(([t, label]) => {
    const c = document.createElement('button');
    c.className = 'chip';
    c.setAttribute('aria-pressed', String(shown.has(t)));
    c.textContent = label;
    const n = document.createElement('span');
    n.className = 'n';
    n.textContent = counts[t];
    c.append(n);
    c.onclick = () => { shown.has(t) ? shown.delete(t) : shown.add(t); render(); };
    return c;
  }));

  const list = visible();
  $('list').replaceChildren(...list.map((i) => {
    const li = document.createElement('li');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = picked.has(i.url);
    box.onchange = () => { box.checked ? picked.add(i.url) : picked.delete(i.url); updateGo(); };
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = (TYPES.find(([x]) => x === i.type) || [, 'Other'])[1];
    const u = document.createElement('label');
    u.className = 'u';
    const a = document.createElement('div');
    a.textContent = i.text || fileName(i.url) || i.url;
    a.title = i.url;
    const h = document.createElement('div');
    h.className = 'h';
    h.textContent = i.url;
    u.append(a, h);
    u.onclick = () => { box.checked = !box.checked; box.onchange(); };
    li.append(box, t, u);
    return li;
  }));
  $('empty').hidden = list.length > 0;
  $('empty').textContent = items.length ? 'Nothing matches. Turn on more types above.' : 'No links found on this page.';
  updateGo();
}

function updateGo() {
  const n = items.filter((i) => picked.has(i.url)).length;
  $('go').disabled = n === 0;
  $('go').textContent = n ? `Download ${n} selected` : 'Download selected';
}

function fileName(url) {
  try { return decodeURIComponent(new URL(url).pathname.split('/').pop() || ''); } catch { return ''; }
}

async function go() {
  const chosen = items.filter((i) => picked.has(i.url));
  if (!chosen.length) return;
  $('go').disabled = true;
  $('msg').textContent = 'Starting…';
  const r = await api.runtime.sendMessage({
    cmd: 'grabLinks', tabId, pageUrl,
    items: chosen.map((i) => ({ url: i.url, kind: i.type === 'page' ? 'page' : 'file', type: i.type, name: i.text, offer: i.offer })),
  }).catch((e) => ({ ok: false, error: String(e?.message || e) }));
  if (!r?.ok) {
    $('msg').textContent = r?.error === 'missing' || r?.error === 'notready'
      ? 'The Haul helper isn\'t set up on this PC yet. Set it up from the Haul popup, then try again.'
      : (r?.error || 'Couldn\'t start the downloads.');
    $('go').disabled = false;
    return;
  }
  $('msg').textContent = `Started ${r.started} of ${chosen.length}.` + (r.failed ? ` ${r.failed} couldn't start.` : '') + ' ';
  const open = document.createElement('a');
  open.href = 'downloads.html';
  open.textContent = 'See downloads';
  $('msg').append(open);
  picked.clear();
  render();
}
