//! Tray icon, tray menu and native notifications. All decisions (colour,
//! tooltip, which events notify) live in `tray-core`; this module only talks
//! to Tauri.

use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Runtime,
};
use tauri_plugin_notification::NotificationExt;
use tray_core::{tray_display, tray_tooltip, TrayColor, TrayDisplay, TrayState};

pub const TRAY_ID: &str = "main";
pub const MAIN_WINDOW: &str = "main";

const GREY: &[u8] = include_bytes!("../icons/tray-grey.png");
const GREEN: &[u8] = include_bytes!("../icons/tray-green.png");
const BLUE: &[u8] = include_bytes!("../icons/tray-blue.png");
const AMBER: &[u8] = include_bytes!("../icons/tray-amber.png");
const RED: &[u8] = include_bytes!("../icons/tray-red.png");

fn icon(display: TrayDisplay) -> Image<'static> {
    let bytes = match display {
        TrayDisplay::Disconnected => GREY,
        TrayDisplay::Color(TrayColor::Green) => GREEN,
        TrayDisplay::Color(TrayColor::Blue) => BLUE,
        TrayDisplay::Color(TrayColor::Amber) => AMBER,
        TrayDisplay::Color(TrayColor::Red) => RED,
    };
    Image::from_bytes(bytes).expect("embedded tray PNG is valid")
}

/// Keeps the "Always on top" check item so Settings can update it.
struct TrayItems<R: Runtime> {
    on_top: CheckMenuItem<R>,
}

/// Builds the tray icon (grey until the first successful `/state`) with its
/// menu: Show, Always on top (checkable), Settings…, About gh-maintainer, Quit.
pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show", true, None::<&str>)?;
    let on_top = CheckMenuItem::with_id(app, "on_top", "Always on top", true, false, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
    let about = MenuItem::with_id(app, "about", "About gh-maintainer", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&show, &on_top, &settings, &about, &separator, &quit])?;
    app.manage(TrayItems {
        on_top: on_top.clone(),
    });

    let on_top_item = on_top.clone();
    let initial = TrayState::default();
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon(tray_display(false, &initial)))
        .tooltip(tray_tooltip(false, &initial))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "show" => show_main(app),
            "on_top" => {
                // The check item toggles itself before this handler runs.
                let checked = on_top_item.is_checked().unwrap_or(false);
                set_always_on_top(app, checked);
                crate::settings::remember_always_on_top(app, checked);
            }
            "settings" => crate::open_settings(app),
            "about" => crate::about::open(app),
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

/// Applies "Always on top" to the main window and the tray check item.
pub fn set_always_on_top<R: Runtime>(app: &AppHandle<R>, on: bool) {
    if let Some(w) = app.get_webview_window(MAIN_WINDOW) {
        let _ = w.set_always_on_top(on);
    }
    if let Some(items) = app.try_state::<TrayItems<R>>() {
        let _ = items.on_top.set_checked(on);
    }
}

pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window(MAIN_WINDOW) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Sets the tray icon and tooltip. `connected` is false before the first
/// successful `/state` and after a failed cycle (grey icon).
pub fn update<R: Runtime>(app: &AppHandle<R>, connected: bool, state: &TrayState) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    let _ = tray.set_icon(Some(icon(tray_display(connected, state))));
    let _ = tray.set_tooltip(Some(tray_tooltip(connected, state)));
}

pub fn notify<R: Runtime>(app: &AppHandle<R>, title: &str, body: &str) {
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        eprintln!("gh-maintainer: notification failed: {e}");
    }
}
