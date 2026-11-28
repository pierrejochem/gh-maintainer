//! Tauri-free logic for the gh-maintainer desktop widget: tray colour,
//! state tracking from `/state` + `/stream`, notifications and SSE parsing.

mod color;
mod notify;
mod server_url;
mod sse;
mod state;

pub use color::{tray_color, TrayColor};
pub use notify::notification_for;
pub use server_url::ServerUrl;
pub use sse::SseParser;
pub use state::{StoredEvent, TrayState};
