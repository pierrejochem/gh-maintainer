fn main() {
    // Declaring the app commands generates `allow-<command>` permissions and
    // makes every command deny-by-default: a window can only invoke what its
    // capability file grants (capabilities/default.json, capabilities/about.json).
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "get_settings",
            "test_connection",
            "save_settings",
            "cancel_settings",
            "forget_server",
            "about_info",
            "open_link",
        ]),
    ))
    .expect("failed to run tauri-build");
}
