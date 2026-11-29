// Settings page of the desktop widget (main window, bundled).
// All validation, URL building and storage happen in Rust; this page never
// receives the stored password (only `hasPassword`). An empty password field
// is sent as null, which means "keep the stored password".
'use strict';

const invoke = window.__TAURI__.core.invoke;
const $ = (id) => document.getElementById(id);

const form = $('form');
const server = $('server');
const username = $('username');
const password = $('password');
const togglePassword = $('toggle-password');
const testBtn = $('test');
const testResult = $('test-result');
const notifications = $('notifications');
const autostart = $('autostart');
const onTop = $('on-top');
const error = $('error');
const forget = $('forget');
const cancel = $('cancel');
const save = $('save');

let forgetTimer = null;

function fill(view) {
  server.value = view.server;
  username.value = view.username;
  password.value = '';
  password.placeholder = view.hasPassword ? 'unchanged' : '';
  notifications.checked = view.notifications;
  autostart.checked = view.autostart;
  onTop.checked = view.alwaysOnTop;
  cancel.hidden = !view.configured;
  forget.hidden = !view.configured;
  resetForget();
  setResult(null);
  if (!view.server) server.focus();
}

async function load() {
  try {
    fill(await invoke('get_settings'));
  } catch (e) {
    error.textContent = String(e);
  }
}

function serverForm() {
  return {
    server: server.value,
    username: username.value,
    password: password.value === '' ? null : password.value,
  };
}

function setResult(result) {
  testResult.className = 'status';
  testResult.textContent = '';
  if (!result) return;
  testResult.classList.add(result.ok ? 'status-ok' : 'status-bad');
  testResult.textContent = result.message;
}

function busy(on) {
  for (const el of [testBtn, save, cancel]) el.disabled = on;
}

togglePassword.addEventListener('click', () => {
  const show = password.type === 'password';
  password.type = show ? 'text' : 'password';
  togglePassword.textContent = show ? 'Hide' : 'Show';
  togglePassword.setAttribute('aria-pressed', String(show));
  password.focus();
});

for (const el of [server, username, password]) {
  el.addEventListener('input', () => setResult(null));
}

testBtn.addEventListener('click', async () => {
  error.textContent = '';
  busy(true);
  testResult.className = 'status';
  testResult.textContent = 'Testing…';
  try {
    setResult(await invoke('test_connection', { form: serverForm() }));
  } catch (e) {
    setResult({ ok: false, message: String(e) });
  } finally {
    busy(false);
  }
});

form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  error.textContent = '';
  busy(true);
  try {
    // On success Rust navigates this window to the widget.
    await invoke('save_settings', {
      form: {
        ...serverForm(),
        notifications: notifications.checked,
        autostart: autostart.checked,
        alwaysOnTop: onTop.checked,
      },
    });
  } catch (e) {
    error.textContent = String(e);
    busy(false);
  }
});

cancel.addEventListener('click', async () => {
  error.textContent = '';
  try {
    await invoke('cancel_settings');
  } catch (e) {
    error.textContent = String(e);
  }
});

function resetForget() {
  clearTimeout(forgetTimer);
  forget.classList.remove('confirm');
  forget.textContent = 'Forget server';
}

// Two clicks: the first arms, the second (within 4 s) forgets.
forget.addEventListener('click', async () => {
  if (!forget.classList.contains('confirm')) {
    forget.classList.add('confirm');
    forget.textContent = 'Click again to forget';
    forgetTimer = setTimeout(resetForget, 4000);
    return;
  }
  resetForget();
  error.textContent = '';
  try {
    await invoke('forget_server');
    await load();
  } catch (e) {
    error.textContent = String(e);
  }
});

load();
