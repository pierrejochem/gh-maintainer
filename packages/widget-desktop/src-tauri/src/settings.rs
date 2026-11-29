//! Settings store and the commands of the bundled settings page
//! (`ui/index.html`, main window only; see `capabilities/default.json`).
//!
//! The page never receives the stored password: `get_settings` only says
//! whether one exists, and an empty password field means "keep it".

use std::sync::atomic::Ordering;
use std::time::Duration;

use serde::Deserialize;
use tauri::{AppHandle, Runtime, State};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_store::StoreExt;
use tray_core::{
    classify_transport, connection_check, ConnectionCheck, Probe, ServerUrl, SettingsView,
    TransportFailure, TrayState,
};

use crate::{stream, tray, AppState};

pub const STORE_FILE: &str = "settings.json";
/// Server URL with embedded basic-auth credentials (format unchanged since 0.1).
pub const KEY_SERVER_URL: &str = "serverUrl";
pub const KEY_NOTIFICATIONS: &str = "notifications";
pub const KEY_AUTOSTART: &str = "autostart";
pub const KEY_ALWAYS_ON_TOP: &str = "alwaysOnTop";

const PROBE_TIMEOUT: Duration = Duration::from_secs(10);

pub fn stored_server_url<R: Runtime>(app: &AppHandle<R>) -> Option<ServerUrl> {
    let store = app.store(STORE_FILE).ok()?;
    let raw = store.get(KEY_SERVER_URL)?;
    match ServerUrl::parse(raw.as_str()?) {
        Ok(s) => Some(s),
        Err(e) => {
            eprintln!("gh-maintainer: stored serverUrl is invalid ({e}); showing settings");
            None
        }
    }
}

pub fn stored_bool<R: Runtime>(app: &AppHandle<R>, key: &str, default: bool) -> bool {
    app.store(STORE_FILE)
        .ok()
        .and_then(|s| s.get(key))
        .and_then(|v| v.as_bool())
        .unwrap_or(default)
}

/// Tray "Always on top" toggle: remember it as the startup default.
pub fn remember_always_on_top<R: Runtime>(app: &AppHandle<R>, on: bool) {
    match app.store(STORE_FILE) {
        Ok(store) => {
            store.set(KEY_ALWAYS_ON_TOP, on);
            if let Err(e) = store.save() {
                eprintln!("gh-maintainer: cannot save settings: {e}");
            }
        }
        Err(e) => eprintln!("gh-maintainer: cannot open settings: {e}"),
    }
}

/// Server fields of the settings form. `password: None` (or "") = unchanged.
#[derive(Deserialize)]
pub struct ServerForm {
    server: String,
    username: String,
    password: Option<String>,
}

impl ServerForm {
    fn to_server_url<R: Runtime>(&self, app: &AppHandle<R>) -> Result<ServerUrl, String> {
        let stored = stored_server_url(app);
        ServerUrl::from_form(
            &self.server,
            &self.username,
            self.password.as_deref(),
            stored.as_ref(),
        )
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsForm {
    #[serde(flatten)]
    server: ServerForm,
    notifications: bool,
    autostart: bool,
    always_on_top: bool,
}

#[tauri::command]
pub fn get_settings(app: AppHandle) -> SettingsView {
    let stored = stored_server_url(&app);
    // The OS entry is the truth for autostart; the store is the fallback.
    let autostart = app
        .autolaunch()
        .is_enabled()
        .unwrap_or_else(|_| stored_bool(&app, KEY_AUTOSTART, false));
    SettingsView::new(
        stored.as_ref(),
        stored_bool(&app, KEY_NOTIFICATIONS, true),
        autostart,
        stored_bool(&app, KEY_ALWAYS_ON_TOP, false),
    )
}

/// `GET <base>/state` with the form's credentials; never stores anything.
#[tauri::command]
pub async fn test_connection(
    app: AppHandle,
    state: State<'_, AppState>,
    form: ServerForm,
) -> Result<ConnectionCheck, String> {
    let server = form.to_server_url(&app)?;
    let req = stream::authed(state.client.get(server.state_url()), &server).timeout(PROBE_TIMEOUT);
    let probe = match req.send().await {
        Ok(resp) => {
            let code = resp.status().as_u16();
            let state_ok = resp.status().is_success()
                && resp
                    .text()
                    .await
                    .is_ok_and(|body| TrayState::from_snapshot_json(&body).is_ok());
            Probe::Status { code, state_ok }
        }
        Err(e) => Probe::Failed(transport_failure(&e)),
    };
    Ok(connection_check(
        &server.display_base(),
        server.credentials().is_some(),
        probe,
    ))
}

/// Classifies a reqwest error. Only used to pick a fixed message; the error
/// text itself (no credentials in our URLs anyway) never reaches the page.
pub fn transport_failure(e: &reqwest::Error) -> TransportFailure {
    let mut chain = vec![e.to_string()];
    let mut source = std::error::Error::source(e);
    while let Some(s) = source {
        chain.push(s.to_string());
        source = s.source();
    }
    classify_transport(e.is_timeout(), &chain)
}

#[tauri::command]
pub fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    form: SettingsForm,
) -> Result<(), String> {
    let server = form.server.to_server_url(&app)?;
    // Autostart first: if the OS refuses, nothing is saved.
    let autolaunch = app.autolaunch();
    if autolaunch.is_enabled().ok() != Some(form.autostart) {
        let res = if form.autostart {
            autolaunch.enable()
        } else {
            autolaunch.disable()
        };
        res.map_err(|e| format!("cannot change start at login: {e}"))?;
    }
    let store = app.store(STORE_FILE).map_err(|e| e.to_string())?;
    store.set(KEY_SERVER_URL, server.to_stored_string());
    store.set(KEY_NOTIFICATIONS, form.notifications);
    store.set(KEY_AUTOSTART, form.autostart);
    store.set(KEY_ALWAYS_ON_TOP, form.always_on_top);
    store.save().map_err(|e| e.to_string())?;

    state
        .notifications
        .store(form.notifications, Ordering::Relaxed);
    tray::set_always_on_top(&app, form.always_on_top);
    crate::open_server(&app, &server)?;
    // Reconnect the background stream only if the server or credentials changed.
    state.url_tx.send_if_modified(|current| {
        if current.as_ref() == Some(&server) {
            false
        } else {
            *current = Some(server);
            true
        }
    });
    Ok(())
}

/// "Cancel": back to the widget of the stored server.
#[tauri::command]
pub fn cancel_settings(app: AppHandle) -> Result<(), String> {
    let server = stored_server_url(&app).ok_or("no server configured")?;
    crate::open_server(&app, &server)
}

/// "Forget server": remove the stored URL (and credentials) and stop the
/// stream. The page stays on the settings screen.
#[tauri::command]
pub fn forget_server(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let store = app.store(STORE_FILE).map_err(|e| e.to_string())?;
    store.delete(KEY_SERVER_URL);
    store.save().map_err(|e| e.to_string())?;
    state.url_tx.send_replace(None);
    *state.pending_clean.lock().unwrap() = None;
    state.nav.lock().unwrap().server = None;
    Ok(())
}
