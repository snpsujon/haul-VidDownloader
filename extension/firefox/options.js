const $ = (id) => document.getElementById(id);

(async () => {
  const settings = await getSettings();
  $('helperLink').href = HELPER_DOWNLOAD_URL;
  $('stepsWin').hidden = !IS_WINDOWS;
  $('stepsUnix').hidden = IS_WINDOWS;
  $('installCmd').textContent = INSTALL_CMD;
  $('copyCmd').onclick = async () => {
    await navigator.clipboard.writeText(INSTALL_CMD);
    $('copyCmd').textContent = 'Copied';
    setTimeout(() => ($('copyCmd').textContent = 'Copy'), 1200);
  };

  for (const r of document.querySelectorAll('input[name="qrMode"]')) {
    r.checked = r.value === settings.qrMode;
    r.onchange = () => saveSettings({ qrMode: r.value });
  }

  $('folder').value = settings.folder;
  $('saveFolder').onclick = async () => {
    await saveSettings({ folder: $('folder').value.trim() });
    $('folderSaved').hidden = false;
    setTimeout(() => ($('folderSaved').hidden = true), 1500);
  };
  $('openFolder').onclick = () => browser.runtime.sendMessage({ cmd: 'openFolder', folder: $('folder').value.trim() });
  $('recheck').onclick = () => check(true);
  $('update').onclick = async () => {
    $('update').disabled = true;
    $('update').textContent = 'Updating…';
    const r = await browser.runtime.sendMessage({ cmd: 'updateTools' });
    $('update').disabled = false;
    $('update').textContent = 'Update yt-dlp';
    $('details').textContent = r.ok ? r.message : r.error;
  };

  // Welcome: the button on videos is on by default, but needs the site permission once.
  const allowedNow = await browser.permissions.contains(ALL_SITES);
  if (settings.inpageButton && !allowedNow) {
    $('welcome').hidden = false;
    if (location.hash === '#welcome') $('welcome').scrollIntoView();
    $('welcomeAllow').onclick = async () => {
      if (await browser.permissions.request(ALL_SITES)) {
        await saveSettings({ inpageButton: true });
        $('welcome').innerHTML = '<h2>All set</h2><p>Point at a video on any site and the Haul button appears in its corner.</p>';
        $('inpageToggle').checked = true;
        syncYt();
      }
    };
  }

  // Download button on videos
  const toggle = $('inpageToggle');
  toggle.checked = settings.inpageButton && (await browser.permissions.contains(ALL_SITES));
  toggle.onchange = async () => {
    if (toggle.checked) {
      const granted = await browser.permissions.request(ALL_SITES);
      toggle.checked = granted;
      if (granted) await saveSettings({ inpageButton: true });
    } else {
      await saveSettings({ inpageButton: false });
      // "Catch all downloads" still uses the site permission to send cookies.
      if (!(await getSettings()).catchDownloads) await browser.permissions.remove(ALL_SITES);
    }
    syncYt();
  };
  const yt = $('youtubeToggle');
  yt.checked = settings.youtubeButton;
  yt.onchange = () => saveSettings({ youtubeButton: yt.checked });
  const syncYt = () => { yt.disabled = !toggle.checked; $('youtubeRow').style.opacity = toggle.checked ? 1 : 0.5; };
  syncYt();
  renderHidden(settings.hiddenSites);
  browser.storage.onChanged.addListener((c, area) => {
    if (area === 'sync' && c.hiddenSites) renderHidden(c.hiddenSites.newValue || []);
  });

  // Shortcuts
  for (const c of await browser.commands.getAll()) {
    if (c.name === '_execute_action') continue;
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = c.description;
    const key = document.createElement('kbd');
    key.textContent = c.shortcut || 'Not set';
    li.append(name, key);
    $('shortcuts').append(li);
  }
  // Firefox 137 and later can open the shortcut settings directly. Older versions get directions.
  if (browser.commands.openShortcutSettings) $('editShortcuts').onclick = () => browser.commands.openShortcutSettings();
  else {
    $('editShortcuts').hidden = true;
    $('shortcutsHow').hidden = false;
  }

  // Subtitles and cover art
  $('subs').value = settings.subs;
  $('thumb').value = settings.thumb;
  $('subLangs').value = settings.subLangs;
  $('subs').onchange = () => saveSettings({ subs: $('subs').value });
  $('thumb').onchange = () => saveSettings({ thumb: $('thumb').value });
  $('subLangs').onchange = () => {
    const v = $('subLangs').value.replace(/\s+/g, '');
    const ok = /^[A-Za-z0-9,.*_-]{1,60}$/.test(v);
    $('subLangs').value = ok ? v : 'en';
    saveSettings({ subLangs: ok ? v : 'en' });
  };

  // Haul for Android
  $('androidLink').href = SITE_URL + '/#gethaul';
  drawQr($('androidQr'), ANDROID_URL, 160);

  // Video file, sponsors, chapters and reports
  $('container').value = settings.container;
  $('sponsorBlock').value = settings.sponsorBlock;
  $('chapters').checked = !!settings.chapters;
  $('reports').checked = !!settings.reports;
  $('container').onchange = () => saveSettings({ container: $('container').value });
  $('sponsorBlock').onchange = () => saveSettings({ sponsorBlock: $('sponsorBlock').value });
  $('chapters').onchange = () => saveSettings({ chapters: $('chapters').checked });
  $('reports').onchange = () => saveSettings({ reports: $('reports').checked });
  $('usageStats').checked = settings.usageStats !== false;
  $('usageStats').onchange = () => saveSettings({ usageStats: $('usageStats').checked });
  browser.storage.local.get('usageId').then(({ usageId }) => {
    if (usageId) $('usageIdLine').textContent = `Install ID: ${usageId} (send it to us from the support page to have its stats deleted). `;
    const a = document.createElement('a');
    a.href = SITE_URL + '/support?source=extension&category=extension';
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = 'Help and support';
    $('usageIdLine').append(a);
  });

  // Catch all downloads: needs the downloads and cookies permissions, asked for only when switched on.
  const CATCH_PERMS = { permissions: ['downloads', 'cookies'] };
  const catchToggle = $('catchToggle');
  catchToggle.checked = !!settings.catchDownloads && (await browser.permissions.contains(CATCH_PERMS));
  catchToggle.onchange = async () => {
    if (catchToggle.checked) {
      let granted = false;
      try { granted = await browser.permissions.request({ ...CATCH_PERMS, origins: ['<all_urls>'] }); } catch {}
      catchToggle.checked = granted;
      await saveSettings({ catchDownloads: granted });
    } else {
      await saveSettings({ catchDownloads: false });
    }
  };

  // Speed limit and schedule
  const PRESETS = ['0', '512', '1024', '2048', '5120', '10240'];
  const speedSel = $('speedLimit');
  const speedCustom = $('speedCustom');
  const limit = String(settings.speedLimitKBps || 0);
  speedSel.value = PRESETS.includes(limit) ? limit : 'custom';
  speedCustom.value = settings.speedLimitKBps || 1024;
  $('speedCustomField').hidden = speedSel.value !== 'custom';
  const saveCustom = () => {
    const v = Math.round(Number(speedCustom.value));
    saveSettings({ speedLimitKBps: v >= 16 ? Math.min(v, 1000000) : 0 });
  };
  speedSel.onchange = () => {
    $('speedCustomField').hidden = speedSel.value !== 'custom';
    if (speedSel.value === 'custom') saveCustom();
    else saveSettings({ speedLimitKBps: Number(speedSel.value) });
  };
  speedCustom.onchange = saveCustom;

  const sched = { ...DEFAULTS.schedule, ...(settings.schedule || {}) };
  const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
  $('scheduleOn').checked = !!sched.on;
  $('scheduleStart').value = sched.start;
  $('scheduleEnd').value = sched.end;
  const showTimes = () => { $('scheduleTimes').style.opacity = $('scheduleOn').checked ? '1' : '.5'; };
  showTimes();
  const saveSchedule = () => {
    const start = TIME.test($('scheduleStart').value) ? $('scheduleStart').value : sched.start;
    const end = TIME.test($('scheduleEnd').value) ? $('scheduleEnd').value : sched.end;
    showTimes();
    saveSettings({ schedule: { on: $('scheduleOn').checked && start !== end, start, end } });
  };
  $('scheduleOn').onchange = saveSchedule;
  $('scheduleStart').onchange = saveSchedule;
  $('scheduleEnd').onchange = saveSchedule;

  // Pairing
  $('pairStart').onclick = startPairing;
  $('pairCancel').onclick = stopPairing;
  $('unpair').onclick = async () => {
    await browser.runtime.sendMessage({ cmd: 'unpair' });
    renderPairState();
  };
  renderPairState();

  check();
})();

let pairTimer = 0;

async function renderPairState() {
  const { pair } = await browser.storage.local.get('pair');
  $('pairOff').hidden = !!pair;
  $('pairOn').hidden = !pair;
  $('pairing').hidden = true;
  if (pair) $('pairDevice').textContent = pair.device;
}

async function startPairing() {
  $('pairError').hidden = true;
  $('pairStart').disabled = true;
  const r = await browser.runtime.sendMessage({ cmd: 'pairStart' });
  $('pairStart').disabled = false;
  if (!r.ok) {
    $('pairError').textContent = r.error;
    $('pairError').hidden = false;
    return;
  }
  drawQr($('pairQr'), r.qr, 220);
  $('pairOff').hidden = true;
  $('pairing').hidden = false;
  clearInterval(pairTimer);
  pairTimer = setInterval(async () => {
    const c = await browser.runtime.sendMessage({ cmd: 'pairCheck' });
    if (c.claimed) {
      clearInterval(pairTimer);
      renderPairState();
    } else if (!c.ok) {
      clearInterval(pairTimer);
      renderPairState();
      $('pairError').textContent = 'The pairing code ran out. Try again.';
      $('pairError').hidden = false;
    }
  }, 2000);
}

function stopPairing() {
  clearInterval(pairTimer);
  browser.storage.local.remove('pairPending');
  renderPairState();
}

// Shows "Update helper to X" when the website has a newer helper than the installed one.
// Helpers from 0.8.0 on update themselves; older ones get the download link.
async function offerNewHelper() {
  const u = await browser.runtime.sendMessage({ cmd: 'helperUpdateCheck', force: true });
  const b = $('newHelper');
  if (!u?.ok || !u.available) return;
  b.hidden = false;
  if (!u.canSelfUpdate) {
    b.href = u.downloadUrl;
    b.textContent = `Get helper ${u.latest}`;
    return;
  }
  b.href = '#';
  b.removeAttribute('target');
  b.textContent = `Update helper to ${u.latest}`;
  b.onclick = async (e) => {
    e.preventDefault();
    if (b.dataset.busy) return;
    b.dataset.busy = '1';
    b.textContent = 'Updating…';
    const r = await browser.runtime.sendMessage({ cmd: 'helperUpdate' });
    delete b.dataset.busy;
    if (r?.ok) {
      b.hidden = true;
      check();
    } else {
      b.textContent = `Update helper to ${u.latest}`;
      $('details').textContent = r?.error || 'The update failed. Try again later.';
    }
  };
}

function renderHidden(sites) {
  $('hiddenBox').hidden = !sites.length;
  $('hiddenList').replaceChildren(...sites.map((site) => {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = site;
    const b = document.createElement('button');
    b.className = 'btn small';
    b.textContent = 'Show again';
    b.onclick = async () => {
      const { hiddenSites } = await getSettings();
      await saveSettings({ hiddenSites: hiddenSites.filter((s) => s !== site) });
    };
    li.append(name, b);
    return li;
  }));
}

async function check(fresh) {
  $('statusText').textContent = 'Checking…';
  $('dot').className = 'dot';
  const s = await browser.runtime.sendMessage({ cmd: 'status', fresh: !!fresh });
  const ready = s.ok && s.ready;
  $('dot').className = 'dot ' + (ready ? 'ok' : 'bad');
  $('setupSteps').hidden = ready;
  $('update').hidden = !s.ok;
  $('folderBox').hidden = !s.ok;

  if (ready) {
    $('statusText').textContent = 'Ready';
    $('details').textContent = `Helper ${s.version} · yt-dlp ${s.ytdlp} · FFmpeg ${s.ffmpeg ? 'found' : 'missing'}`;
    offerNewHelper();
  } else if (s.ok) {
    $('statusText').textContent = 'Helper found, but its tools are missing';
    $('details').textContent = IS_WINDOWS
      ? 'Run haul-helper.exe again to finish downloading yt-dlp and FFmpeg.'
      : 'Run the install line in Terminal again to finish downloading yt-dlp and FFmpeg.';
  } else if (s.error === 'missing') {
    $('statusText').textContent = 'Not set up yet';
    $('details').textContent = '';
  } else {
    $('statusText').textContent = 'The helper is installed but not answering';
    $('details').textContent = s.error;
  }
  if (s.folder) $('defaultFolder').textContent = s.folder;
}
