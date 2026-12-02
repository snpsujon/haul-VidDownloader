// The Support page's form. The app and extension can open it with ?category=, ?link=,
// ?source=, ?version= and ?platform= filled in.
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var form = $('supportform'), token = '', params = new URLSearchParams(location.search);
  var source = /^(app|extension)$/.test(params.get('source') || '') ? params.get('source') : 'website';

  function getToken() {
    return fetch('api/support/form').then(function (r) { return r.json(); }).then(function (d) { token = d.token || ''; }).catch(function () { });
  }
  function hint(msg, bad) { $('s-hint').textContent = msg || ''; $('s-hint').className = 'formhint' + (bad ? ' bad' : ''); }
  function linkRow() { $('s-linkrow').classList.toggle('hidden', ['problem', 'app', 'extension', 'copyright'].indexOf(form.category.value) < 0); }

  if (params.get('category') && form.category.querySelector('option[value="' + params.get('category').replace(/[^a-z]/g, '') + '"]')) form.category.value = params.get('category');
  if (/^https?:\/\//.test(params.get('link') || '')) form.link.value = params.get('link').slice(0, 2000);
  form.category.onchange = linkRow;
  linkRow();
  form.message.oninput = function () { $('s-count').textContent = form.message.value.length; };
  getToken();

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var msg = form.message.value.trim();
    if (msg.length < 10) { hint('Please write a little more so we can help.', true); form.message.focus(); return; }
    var email = form.email.value.trim();
    if (email && !/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(email)) { hint("That email address doesn't look right. Leave it empty if you don't want a reply.", true); form.email.focus(); return; }
    $('s-send').disabled = true;
    hint('Sending…');
    var body = {
      category: form.category.value, message: msg, name: form.name.value.trim() || null, email: email || null,
      link: $('s-linkrow').classList.contains('hidden') ? null : (form.link.value.trim() || null),
      source: source, version: (params.get('version') || '').slice(0, 40) || null, platform: (params.get('platform') || '').slice(0, 60) || null,
      token: token, website: form.website.value
    };
    fetch('api/support', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (x) {
        if (!x.ok) {
          var why = typeof x.d.detail === 'string' ? x.d.detail : 'Something went wrong. Please check the form and try again.';
          if (/expired/.test(why)) getToken();
          throw new Error(why);
        }
        form.classList.add('hidden');
        $('s-donetext').textContent = email ? "We'll reply to " + email + '.' : "You didn't leave an email, so we can't reply, but we read every message.";
        $('s-done').classList.remove('hidden');
        $('s-done').focus();
        hint('');
      })
      .catch(function (err) { hint(err.message || "Couldn't send. Check your connection and try again.", true); })
      .finally(function () { $('s-send').disabled = false; });
  });
  $('s-again').onclick = function () {
    form.reset(); $('s-count').textContent = '0'; linkRow(); getToken();
    $('s-done').classList.add('hidden'); form.classList.remove('hidden'); form.message.focus();
  };
})();
