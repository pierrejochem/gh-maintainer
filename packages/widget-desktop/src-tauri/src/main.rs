// No console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod stream;
mod tray;

use std::sync::{Arc, Mutex};

use tauri::{
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, Manager, Runtime, State, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_store::StoreExt;
use tokio::sync::watch;
use tray_core::{external_link_action, same_origin, LinkAction, ServerUrl};

const STORE_FILE: &str = "settings.json";
const STORE_KEY: &str = "serverUrl";

/// Origin of the bundled settings page (tauri's custom protocol).
#[cfg(windows)]
const LOCAL_ORIGIN: &str = "http://tauri.localhost/";
#[cfg(not(windows))]
const LOCAL_ORIGIN: &str = "tauri://localhost/";

/// What the main webview may navigate to: the bundled settings page and the
/// configured server origin. Everything else goes through `external_link_action`.
#[derive(Default)]
struct Nav {
    /// Clean base URL of the configured server, if any.
    server: Option<Url>,
    /// The settings page URL as loaded by the window (index.html).
    settings_page: Option<Url>,
}

struct AppState {
    /// Feeds the background stream task; `None` until a URL is configured.
    url_tx: watch::Sender<Option<ServerUrl>>,
    /// Clean widget URL to open once the credentialed auth-prime page has loaded.
    pending_clean: Mutex<Option<Url>>,
    /// Shared with the webview's navigation handler.
    nav: Arc<Mutex<Nav>>,
}

fn local_origin() -> Url {
    Url::parse(LOCAL_ORIGIN).expect("valid constant URL")
}

/// Navigation / new-window policy for the main webview. Returns true when the
/// webview itself may load `url`; http(s) links elsewhere open in the browser.
fn allow_navigation<R: Runtime>(app: &AppHandle<R>, nav: &Mutex<Nav>, url: &Url) -> bool {
    let nav = nav.lock().unwrap();
    let local = nav.settings_page.clone().unwrap_or_else(local_origin);
    if same_origin(&local, url) || same_origin(&local_origin(), url) {
        return true;
    }
    match external_link_action(nav.server.as_ref(), url) {
        LinkAction::AllowInWebview => true,
        LinkAction::OpenExternal => {
            open_external(app, url);
            false
        }
        LinkAction::Deny => false,
    }
}

fn open_external<R: Runtime>(app: &AppHandle<R>, url: &Url) {
    if let Err(e) = app.opener().open_url(url.as_str(), None::<&str>) {
        eprintln!("gh-maintainer: cannot open link in browser: {e}");
    }
}

/// Tray "Change server…": forget the stored URL, stop the stream and show the
/// settings page again.
pub fn change_server<R: Runtime>(app: &AppHandle<R>) {
    match app.store(STORE_FILE) {
        Ok(store) => {
            store.delete(STORE_KEY);
            if let Err(e) = store.save() {
                eprintln!("gh-maintainer: cannot save settings: {e}");
            }
        }
        Err(e) => eprintln!("gh-maintainer: cannot open settings: {e}"),
    }
    let state = app.state::<AppState>();
    state.url_tx.send_replace(None);
    *state.pending_clean.lock().unwrap() = None;
    let settings_page = {
        let mut nav = state.nav.lock().unwrap();
        nav.server = None;
        nav.settings_page.clone()
    };
    let settings_page =
        settings_page.unwrap_or_else(|| local_origin().join("index.html").expect("valid path"));
    if let Some(w) = app.get_webview_window(tray::MAIN_WINDOW) {
        let _ = w.navigate(settings_page);
    }
    tray::show_main(app);
}

/// Opens the widget in the main window. With credentials, the webview first loads
/// `/state` with `user:pass@` in the URL (which caches the basic-auth credentials
/// for the origin), then the page-load hook navigates to the clean base URL.
fn open_server<R: Runtime>(app: &AppHandle<R>, server: &ServerUrl) -> Result<(), String> {
    let window = app
        .get_webview_window(tray::MAIN_WINDOW)
        .ok_or("main window missing")?;
    let state = app.state::<AppState>();
    state.nav.lock().unwrap().server = Some(server.base().clone());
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
    let nav = Arc::new(Mutex::new(Nav::default()));
    tauri::Builder::default()
        // Must be registered first: a second launch exits at once and the
        // running instance brings its window back instead.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            tray::show_main(app);
        }))
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_notification::init())
        // Used from Rust only (no JS permission granted): opens external links.
        .plugin(tauri_plugin_opener::init())
        .manage(AppState {
            url_tx,
            pending_clean: Mutex::new(None),
            nav: nav.clone(),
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
            let (nav_handle, nav_for_nav) = (app.handle().clone(), nav.clone());
            let (win_handle, nav_for_win) = (app.handle().clone(), nav.clone());
            // Starts on the local settings page; replaced by the widget if a URL is stored.
            let window = WebviewWindowBuilder::new(
                app,
                tray::MAIN_WINDOW,
                WebviewUrl::App("index.html".into()),
            )
            .title("gh-maintainer")
            .inner_size(420.0, 640.0)
            // The main window never leaves the server origin (or the settings page).
            .on_navigation(move |url| allow_navigation(&nav_handle, &nav_for_nav, url))
            // target=_blank / window.open: never a new webview; http(s) goes to the browser.
            .on_new_window(move |url, _features| {
                let server = nav_for_win.lock().unwrap().server.clone();
                if external_link_action(server.as_ref(), &url) != LinkAction::Deny {
                    open_external(&win_handle, &url);
                }
                NewWindowResponse::Deny
            })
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
                        Some(c) if same_origin(c, url) && url.path().ends_with("/state") => {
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
            // Remember the real settings-page URL (custom protocol differs per platform).
            if let Ok(url) = window.url() {
                if url.host_str().is_some() {
                    nav.lock().unwrap().settings_page = Some(url);
                }
            }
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
