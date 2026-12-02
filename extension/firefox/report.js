// The "Send report" page for a failed download (opened from the popup or the Downloads page).
const $ = (id) => document.getElementById(id);
const api = typeof browser !== 'undefined' ? browser : chrome;
const id = new URLSearchParams(location.search).get('id');

(async () => {
  $('privacy').href = SITE_URL + '/privacy';
  $('support').href = SITE_URL + '/support?source=extension&category=extension&version=' + encodeURIComponent(api.runtime.getManifest().version);
  const { jobs = [] } = await api.storage.session.get('jobs').catch(() => ({}));
  const { history = [], reported = [] } = await api.storage.local.get(['history', 'reported']);
  const j = jobs.find((x) => x.id === id) || history.find((x) => x.id === id);
  const box = $('job');
  if (!j) {
    box.textContent = "This download isn't in the list any more, so there's nothing to report. Use the support page instead.";
    $('form').hidden = true;
    return;
  }
  const title = document.createElement('b');
  title.textContent = j.title || j.url;
  const link = document.createElement('div');
  link.className = 'muted';
  link.textContent = j.url;
  const err = document.createElement('div');
  err.className = 'err';
  err.textContent = j.error || 'No error message';
  box.append(title, link, err);
  if (reported.includes(id)) $('status').textContent = 'You already sent a report for this one. Sending again is fine.';
})();

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('email').value.trim();
  if (email && !/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(email)) { $('status').textContent = "That email address doesn't look right."; return; }
  $('send').disabled = true;
  $('status').textContent = 'Sending…';
  const r = await api.runtime.sendMessage({ cmd: 'sendReport', id, note: $('note').value, email }).catch((err) => ({ ok: false, error: String(err?.message || err) }));
  if (r?.ok) {
    $('status').textContent = email ? `Sent. Thanks! We'll reply to ${email}.` : 'Sent. Thanks, it helps us fix this site.';
    $('form').querySelectorAll('textarea, input').forEach((x) => (x.disabled = true));
  } else {
    $('send').disabled = false;
    $('status').textContent = r?.error || "Couldn't send. Try again.";
  }
});
