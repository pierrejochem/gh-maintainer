//! Tauri-free logic for the gh-maintainer desktop widget: tray colour,
//! state tracking from `/state` + `/stream`, notifications, SSE parsing and settings-page logic.

mod color;
mod display;
mod links;
mod notify;
mod server_url;
mod settings;
mod sse;
mod state;

pub use color::{tray_color, TrayColor};
pub use display::{tray_display, tray_tooltip, TrayDisplay};
pub use links::{external_link_action, same_origin, LinkAction};
pub use notify::notification_for;
pub use server_url::ServerUrl;
pub use settings::{
    classify_transport, connection_check, describe_info, ConnectionCheck, InfoLine, Probe,
    ServerInfo, SettingsView, TransportFailure,
};
pub use sse::SseParser;
pub use state::{ApplyOutcome, StoredEvent, TrayState};
