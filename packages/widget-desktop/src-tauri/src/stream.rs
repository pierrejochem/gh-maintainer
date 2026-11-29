//! Background task: GET /state, then stream /stream?lastEventId=<n> through
//! `SseParser`, updating the tray and firing notifications. On any error
//! (including timeouts) it shows the grey "disconnected" icon, waits 2s and
//! redoes the whole cycle (fresh /state, then resume the stream).
//! Credentials are sent as a Basic auth header; logged URLs are redacted.
//! Notifications are skipped while the settings toggle is off.

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::{header::ACCEPT, Client, RequestBuilder};
use tauri::{AppHandle, Runtime};
use tokio::sync::watch;
use tray_core::{ServerUrl, SseParser, StoredEvent, TrayState};

use crate::tray;

const RETRY: Duration = Duration::from_secs(2);
/// The server pings every 15s; three missed pings means the stream is dead.
/// Also bounds opening the stream.
const READ_TIMEOUT: Duration = Duration::from_secs(45);

/// The one HTTP client setup (rustls + system roots), shared by the stream
/// task and the settings / about commands.
pub fn http_client() -> reqwest::Result<Client> {
    Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .build()
}

pub async fn run<R: Runtime>(
    app: AppHandle<R>,
    client: Client,
    mut url_rx: watch::Receiver<Option<ServerUrl>>,
    notifications: Arc<AtomicBool>,
) {
    let disconnected = || tray::update(&app, false, &TrayState::default());
    loop {
        let current = url_rx.borrow_and_update().clone();
        let Some(server) = current else {
            // No URL configured (first launch or "Forget server"): wait for one.
            disconnected();
            if url_rx.changed().await.is_err() {
                return;
            }
            continue;
        };
        tokio::select! {
            res = cycle(&app, &client, &server, &notifications) => {
                if let Err(e) = res {
                    eprintln!("gh-maintainer: connection to {} lost: {e}; retrying in 2s", server.redacted());
                }
                disconnected();
                tokio::select! {
                    _ = tokio::time::sleep(RETRY) => {}
                    changed = url_rx.changed() => if changed.is_err() { return; },
                }
            }
            // URL changed or removed: drop this connection and start over.
            changed = url_rx.changed() => {
                disconnected();
                if changed.is_err() { return; }
            }
        }
    }
}

pub fn authed(req: RequestBuilder, server: &ServerUrl) -> RequestBuilder {
    match server.credentials() {
        Some((user, pass)) => req.basic_auth(user, Some(pass)),
        None => req,
    }
}

/// reqwest errors embed the request URL; ours carry no credentials, but strip it anyway.
fn err(e: reqwest::Error) -> String {
    e.without_url().to_string()
}

async fn cycle<R: Runtime>(
    app: &AppHandle<R>,
    client: &Client,
    server: &ServerUrl,
    notifications: &AtomicBool,
) -> Result<(), String> {
    let body = authed(client.get(server.state_url()), server)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(err)?
        .text()
        .await
        .map_err(err)?;
    let mut state =
        TrayState::from_snapshot_json(&body).map_err(|e| format!("invalid /state JSON: {e}"))?;
    tray::update(app, true, &state);

    let open = authed(client.get(server.stream_url(state.last_event_id)), server)
        .header(ACCEPT, "text/event-stream")
        .send();
    let resp = tokio::time::timeout(READ_TIMEOUT, open)
        .await
        .map_err(|_| "timed out opening /stream".to_string())?
        .and_then(|r| r.error_for_status())
        .map_err(err)?;
    let mut bytes = resp.bytes_stream();
    let mut parser = SseParser::new();
    loop {
        let chunk = match tokio::time::timeout(READ_TIMEOUT, bytes.next()).await {
            Err(_) => return Err("no data or ping for 45s".into()),
            Ok(None) => return Err("stream closed by server".into()),
            Ok(Some(chunk)) => chunk.map_err(err)?,
        };
        let before = state.last_event_id;
        for (_id, data) in parser.feed_bytes(&chunk) {
            let Ok(event) = serde_json::from_str::<StoredEvent>(&data) else {
                continue;
            };
            // Applies the event; notifies only for newly opened approvals and
            // critical/high findings (never for duplicates or re-requests).
            // The event is applied either way; only the popup is optional.
            if let Some((title, body)) = state.process(&event) {
                if notifications.load(Ordering::Relaxed) {
                    tray::notify(app, &title, &body);
                }
            }
        }
        if state.last_event_id != before {
            tray::update(app, true, &state);
        }
    }
}
