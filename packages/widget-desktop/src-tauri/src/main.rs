// No console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod stream;
mod tray;

use std::sync::Mutex;

use tauri::{
    webview::PageLoadEvent, AppHandle, Manager, Runtime, State, Url, WebviewUrl,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_store::StoreExt;
use tokio::sync::watch;
use tray_core::ServerUrl;

const STORE_FILE: &str = "settings.json";
const STORE_KEY: &str = "serverUrl";

struct AppState {
    /// Feeds the background stream task; `None` until a URL is configured.
    url_tx: watch::Sender<Option<ServerUrl>>,
    /// Clean widget URL to open once the credentialed auth-prime page has loaded.
    pending_clean: Mutex<Option<Url>>,
}

/// Opens the widget in the main window. With credentials, the webview first loads
/// `/state` with `user:pass@` in the URL (which caches the basic-auth credentials
/// for the origin), then the page-load hook navigates to the clean base URL.
fn open_server<R: Runtime>(app: &AppHandle<R>, server: &ServerUrl) -> Result<(), String> {
    let window = app
        .get_webview_window(tray::MAIN_WINDOW)
        .ok_or("main window missing")?;
    let state = app.state::<AppState>();
    let target = match server.auth_prime_url() {
        Some(prime) => {
            *state.pending_clean.lock().unwrap() = Some(server.base().clone());
            prime
        }
        None => {
            *state.pending_clean.lock().unwrap() = None;
            server.base().clone()
        }
    };
    window.navigate(target).map_err(|e| e.to_string())
}

/// Called by the bundled settings page (ui/index.html).
#[tauri::command]
fn save_server_url(app: AppHandle, state: State<'_, AppState>, url: String) -> Result<(), String> {
    let server = ServerUrl::parse(&url)?;
    let store = app.store(STORE_FILE).map_err(|e| e.to_string())?;
    store.set(
        STORE_KEY,
        serde_json::Value::String(server.to_stored_string()),
    );
    store.save().map_err(|e| e.to_string())?;
    open_server(&app, &server)?;
    state.url_tx.send_replace(Some(server));
    Ok(())
}

fn stored_server_url<R: Runtime>(app: &AppHandle<R>) -> Option<ServerUrl> {
    let store = app.store(STORE_FILE).ok()?;
    let raw = store.get(STORE_KEY)?;
    match ServerUrl::parse(raw.as_str()?) {
        Ok(s) => Some(s),
        Err(e) => {
            eprintln!("gh-maintainer: stored serverUrl is invalid ({e}); showing settings");
            None
        }
    }
}

fn main() {
    let (url_tx, url_rx) = watch::channel(None);
    tauri::Builder::default()
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_notification::init())
        .manage(AppState {
            url_tx,
            pending_clean: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![save_server_url])
        .on_window_event(|window, event| {
            // Close to tray: hide instead of quitting. Quit lives in the tray menu.
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == tray::MAIN_WINDOW {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(move |app| {
            // Starts on the local settings page; replaced by the widget if a URL is stored.
            WebviewWindowBuilder::new(app, tray::MAIN_WINDOW, WebviewUrl::App("index.html".into()))
                .title("gh-maintainer")
                .inner_size(420.0, 640.0)
                .on_page_load(|window, payload| {
                    if payload.event() != PageLoadEvent::Finished {
                        return;
                    }
                    // Only after the auth-prime page itself (same host, `/state`) finished,
                    // not after a late load event of the settings page.
                    let url = payload.url();
                    let clean = {
                        let state = window.state::<AppState>();
                        let mut pending = state.pending_clean.lock().unwrap();
                        match pending.as_ref() {
                            Some(c)
                                if c.host_str() == url.host_str()
                                    && url.path().ends_with("/state") =>
                            {
                                pending.take()
                            }
                            _ => None,
                        }
                    };
                    if let Some(clean) = clean {
                        let _ = window.navigate(clean);
                    }
                })
                .build()?;
            tray::build(app.handle())?;

            if let Some(server) = stored_server_url(app.handle()) {
                if let Err(e) = open_server(app.handle(), &server) {
                    eprintln!("gh-maintainer: cannot open {}: {e}", server.redacted());
                }
                app.state::<AppState>().url_tx.send_replace(Some(server));
            }
            tauri::async_runtime::spawn(stream::run(app.handle().clone(), url_rx));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running gh-maintainer desktop widget");
}
