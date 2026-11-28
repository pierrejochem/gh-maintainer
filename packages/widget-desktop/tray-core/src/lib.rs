//! Tauri-free logic for the gh-maintainer desktop widget: tray colour,
//! state tracking from `/state` + `/stream`, notifications and SSE parsing.

mod color;
mod display;
mod links;
mod notify;
mod server_url;
mod sse;
mod state;

pub use color::{tray_color, TrayColor};
pub use display::{tray_display, tray_tooltip, TrayDisplay};
pub use links::{external_link_action, same_origin, LinkAction};
pub use notify::notification_for;
pub use server_url::ServerUrl;
pub use sse::SseParser;
pub use state::{ApplyOutcome, StoredEvent, TrayState};
