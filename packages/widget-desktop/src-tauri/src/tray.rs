//! Tray icon, tray menu and native notifications. All decisions (colour,
//! which events notify) live in `tray-core`; this module only talks to Tauri.

use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Runtime,
};
use tauri_plugin_notification::NotificationExt;
use tray_core::{TrayColor, TrayState};

pub const TRAY_ID: &str = "main";
pub const MAIN_WINDOW: &str = "main";

const GREEN: &[u8] = include_bytes!("../icons/tray-green.png");
const BLUE: &[u8] = include_bytes!("../icons/tray-blue.png");
const AMBER: &[u8] = include_bytes!("../icons/tray-amber.png");
const RED: &[u8] = include_bytes!("../icons/tray-red.png");

fn icon(color: TrayColor) -> Image<'static> {
    let bytes = match color {
        TrayColor::Green => GREEN,
        TrayColor::Blue => BLUE,
        TrayColor::Amber => AMBER,
        TrayColor::Red => RED,
    };
    Image::from_bytes(bytes).expect("embedded tray PNG is valid")
}

/// Builds the tray icon with its menu: Show, Always on top (checkable), Quit.
pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show", true, None::<&str>)?;
    let on_top = CheckMenuItem::with_id(app, "on_top", "Always on top", true, false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&show, &on_top, &separator, &quit])?;

    let on_top_item = on_top.clone();
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon(TrayColor::Green))
        .tooltip("gh-maintainer: connecting…")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "show" => show_main(app),
            "on_top" => {
                // The check item toggles itself before this handler runs.
                let checked = on_top_item.is_checked().unwrap_or(false);
                if let Some(w) = app.get_webview_window(MAIN_WINDOW) {
                    let _ = w.set_always_on_top(checked);
                }
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            // Not emitted on Linux (AppIndicator); there the menu's Show is used.
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window(MAIN_WINDOW) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Sets the tray colour and tooltip from the current state.
pub fn update<R: Runtime>(app: &AppHandle<R>, state: &TrayState) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    let _ = tray.set_icon(Some(icon(state.color())));
    let critical = state
        .findings
        .values()
        .filter(|s| *s == "critical" || *s == "high")
        .count();
    let run = if state.run_status.is_empty() {
        "none"
    } else {
        state.run_status.as_str()
    };
    let tooltip = format!(
        "gh-maintainer: {} approval(s), {} critical/high finding(s), run {}",
        state.open_approvals(),
        critical,
        run
    );
    let _ = tray.set_tooltip(Some(tooltip));
}

/// Keeps the last colour but says that the connection is down.
pub fn set_disconnected<R: Runtime>(app: &AppHandle<R>) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some("gh-maintainer: disconnected, retrying…"));
    }
}

pub fn notify<R: Runtime>(app: &AppHandle<R>, title: &str, body: &str) {
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        eprintln!("gh-maintainer: notification failed: {e}");
    }
}
