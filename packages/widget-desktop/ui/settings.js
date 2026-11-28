// Settings page for the desktop widget: stores the server URL via the
// `save_server_url` Tauri command, which then opens the widget.
const form = document.getElementById('form');
const input = document.getElementById('url');
const error = document.getElementById('error');

form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  error.textContent = '';
  try {
    await window.__TAURI__.core.invoke('save_server_url', { url: input.value });
  } catch (e) {
    error.textContent = String(e);
  }
});
