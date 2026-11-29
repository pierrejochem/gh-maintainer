// About window (bundled). Version and server info come from the
// `about_info` command; links open in the system browser through
// `open_link`, which only accepts the fixed keys below (never a URL).
'use strict';

const invoke = window.__TAURI__.core.invoke;
const $ = (id) => document.getElementById(id);

for (const a of document.querySelectorAll('a[data-link]')) {
  a.addEventListener('click', (ev) => {
    ev.preventDefault();
    invoke('open_link', { target: a.dataset.link }).catch(() => {});
  });
}

function setState(text, tone) {
  const el = $('server-state');
  el.hidden = false;
  el.textContent = text;
  el.className = tone ? `count count-${tone}` : 'count';
}

async function load() {
  let info;
  try {
    info = await invoke('about_info');
  } catch (e) {
    $('server').textContent = 'unavailable';
    $('server-detail').textContent = String(e);
    return;
  }
  $('version').textContent = `Version ${info.appVersion} · Tauri ${info.tauriVersion}`;
  if (!info.server) {
    $('server').textContent = 'Not configured';
    $('server-detail').textContent = 'Open Settings… from the tray menu.';
    return;
  }
  $('server').textContent = info.server;
  setState(info.reachable ? 'online' : 'offline', info.reachable ? 'ok' : 'bad');
  if (info.version) {
    const commit = info.commit ? ` (${info.commit})` : '';
    $('server-detail').textContent = `Server version ${info.version}${commit}`;
  } else {
    $('server-detail').textContent = info.note || '';
  }
}

load();
