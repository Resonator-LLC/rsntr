fn main() {
    // The app's commands get permissions (`allow-<command>`), which the
    // capabilities in `capabilities/` (and `open_server`, for a server)
    // grant to the pages that may call them.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "opened",
            "choose",
            "use_device",
            "use_server",
            "notify",
        ]),
    ))
    .expect("the app could not be built");
}
