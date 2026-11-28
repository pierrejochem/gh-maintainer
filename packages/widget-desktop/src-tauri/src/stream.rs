//! Background task: GET /state, then stream /stream?lastEventId=<n> through
//! `SseParser`, updating the tray and firing notifications. On any error it
//! waits 2s and redoes the whole cycle (fresh /state, then resume the stream).
//! Credentials are sent as a Basic auth header; logged URLs are redacted.

use std::time::Duration;

use futures_util::StreamExt;
use reqwest::{header::ACCEPT, Client, RequestBuilder};
use tauri::{AppHandle, Runtime};
use tokio::sync::watch;
use tray_core::{notification_for, ServerUrl, SseParser, StoredEvent, TrayState};

use crate::tray;

const RETRY: Duration = Duration::from_secs(2);
/// The server pings every 15s; three missed pings means the stream is dead.
const READ_TIMEOUT: Duration = Duration::from_secs(45);

pub async fn run<R: Runtime>(app: AppHandle<R>, mut url_rx: watch::Receiver<Option<ServerUrl>>) {
    let client = match Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            eprintln!("gh-maintainer: cannot build HTTP client: {e}");
            return;
        }
    };
    loop {
        let current = url_rx.borrow_and_update().clone();
        let Some(server) = current else {
            // No URL configured yet: wait for the settings page to store one.
            if url_rx.changed().await.is_err() {
                return;
            }
            continue;
        };
        tokio::select! {
            res = cycle(&app, &client, &server) => {
                if let Err(e) = res {
                    eprintln!("gh-maintainer: connection to {} lost: {e}; retrying in 2s", server.redacted());
                }
                tray::set_disconnected(&app);
                tokio::select! {
                    _ = tokio::time::sleep(RETRY) => {}
                    changed = url_rx.changed() => if changed.is_err() { return; },
                }
            }
            // URL changed in settings: drop this connection and start over.
            changed = url_rx.changed() => if changed.is_err() { return; },
        }
    }
}

fn authed(req: RequestBuilder, server: &ServerUrl) -> RequestBuilder {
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
    tray::update(app, &state);

    let resp = authed(client.get(server.stream_url(state.last_event_id)), server)
        .header(ACCEPT, "text/event-stream")
        .send()
        .await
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
        let mut changed = false;
        for (_id, data) in parser.feed_bytes(&chunk) {
            let Ok(event) = serde_json::from_str::<StoredEvent>(&data) else {
                continue;
            };
            if !state.apply(&event) {
                continue; // duplicate
            }
            changed = true;
            if let Some((title, body)) = notification_for(&event) {
                tray::notify(app, &title, &body);
            }
        }
        if changed {
            tray::update(app, &state);
        }
    }
}
