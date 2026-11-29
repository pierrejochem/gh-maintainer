//! "About gh-maintainer" window: bundled `ui/about.html`, one instance,
//! never navigates away. Its only IPC is `about_info` and `open_link`
//! (`capabilities/about.json`).

use std::time::Duration;

use serde::Serialize;
use tauri::{
    webview::NewWindowResponse, AppHandle, Manager, Runtime, State, WebviewUrl,
    WebviewWindowBuilder,
};
use tauri_plugin_opener::OpenerExt;
use tray_core::{describe_info, InfoLine};

use crate::{settings, stream, AppState};

pub const ABOUT_WINDOW: &str = "about";
const INFO_TIMEOUT: Duration = Duration::from_secs(5);

/// The links the page may open, by key. The page never passes a URL.
fn link_url(target: &str) -> Option<&'static str> {
    match target {
        "docs" => Some("https://pierrejochem.github.io/gh-maintainer/"),
        "github" => Some("https://github.com/pierrejochem/gh-maintainer"),
        "guide" => Some("https://pierrejochem.github.io/gh-maintainer/guides/desktop-app/"),
        _ => None,
    }
}

/// Opens the About window, or focuses it when already open.
pub fn open<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window(ABOUT_WINDOW) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let nav = app.state::<AppState>().nav.clone();
    let built = WebviewWindowBuilder::new(app, ABOUT_WINDOW, WebviewUrl::App("about.html".into()))
        .title("About gh-maintainer")
        .inner_size(360.0, 420.0)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .center()
        // Only the bundled page; links go through `open_link`.
        .on_navigation(move |url| crate::is_local_page(&nav.lock().unwrap(), url))
        .on_new_window(|_url, _features| NewWindowResponse::Deny)
        .build();
    if let Err(e) = built {
        eprintln!("gh-maintainer: cannot open the About window: {e}");
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AboutInfo {
    app_version: String,
    tauri_version: &'static str,
    /// Redacted server address; `None` when not configured.
    server: Option<String>,
    #[serde(flatten)]
    info: InfoLine,
}

#[tauri::command]
pub async fn about_info(app: AppHandle, state: State<'_, AppState>) -> Result<AboutInfo, String> {
    let server = settings::stored_server_url(&app);
    let info = match &server {
        None => InfoLine::default(),
        Some(server) => {
            let req =
                stream::authed(state.client.get(server.info_url()), server).timeout(INFO_TIMEOUT);
            let result = match req.send().await {
                Ok(resp) => {
                    let code = resp.status().as_u16();
                    Ok((code, resp.text().await.unwrap_or_default()))
                }
                Err(e) => Err(settings::transport_failure(&e)),
            };
            describe_info(
                &server.display_base(),
                server.credentials().is_some(),
                result,
            )
        }
    };
    Ok(AboutInfo {
        app_version: app.package_info().version.to_string(),
        tauri_version: tauri::VERSION,
        server: server.as_ref().map(|s| s.display_base()),
        info,
    })
}

/// Opens one of the fixed project links in the system browser.
#[tauri::command]
pub fn open_link(app: AppHandle, target: String) -> Result<(), String> {
    let url = link_url(&target).ok_or("unknown link")?;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}
