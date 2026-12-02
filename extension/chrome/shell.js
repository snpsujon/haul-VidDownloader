// The side menu on the full-tab pages (Downloads, History, Settings): marks the current page,
// fills in the website links and the version, and shows how many downloads are running.
(() => {
  const ns = globalThis.browser || chrome;
  const page = location.pathname.split('/').pop().replace('.html', '') || 'downloads';
  document.querySelectorAll('.side nav a[data-page]').forEach((a) => {
    if (a.dataset.page === page) a.setAttribute('aria-current', 'page');
  });
  const help = document.getElementById('sideHelp');
  if (help) help.href = SITE_URL + '/support?source=extension&category=extension&version=' + encodeURIComponent(ns.runtime.getManifest().version);
  const privacy = document.getElementById('sidePrivacy');
  if (privacy) privacy.href = SITE_URL + '/privacy';
  const ver = document.getElementById('sideVersion');
  if (ver) ver.textContent = 'Haul ' + ns.runtime.getManifest().version;

  const count = document.getElementById('sideActive');
  async function showCount(list) {
    if (!count) return;
    const jobs = list || (await ns.storage.session.get('jobs').catch(() => ({}))).jobs || [];
    const n = jobs.filter((j) => ['queued', 'running', 'processing'].includes(j.state)).length;
    count.textContent = n;
    count.hidden = !n;
  }
  showCount();
  ns.storage.onChanged.addListener((c, area) => { if (area === 'session' && c.jobs) showCount(c.jobs.newValue || []); });

  // Settings: highlight the section in view in the sub-menu.
  const links = [...document.querySelectorAll('.side .subnav a')];
  if (links.length && 'IntersectionObserver' in window) {
    const seen = new Map();
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) seen.set(e.target.id, e.isIntersecting);
      const first = links.find((a) => seen.get(a.hash.slice(1)));
      links.forEach((a) => a.classList.toggle('on', a === first));
    }, { rootMargin: '0px 0px -60% 0px' });
    links.forEach((a) => { const t = document.getElementById(a.hash.slice(1)); if (t) io.observe(t); });
  }
})();
