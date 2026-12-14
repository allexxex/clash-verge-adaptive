//! Wry host for Clash Verge. The application supplies its own controller path,
//! event handler. The host owns the concrete Tauri plugins.
use tauri::{App, AppHandle, Builder, Context, RunEvent, Wry};

pub fn plugins(builder: Builder<Wry>, controller_socket: String) -> Builder<Wry> {
    builder
        .plugin(tauri_plugin_clash_verge_sysinfo::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_mihomo::Builder::new()
                .protocol(tauri_plugin_mihomo::models::Protocol::LocalSocket)
                .socket_path(controller_socket)
                .build(),
        )
}

pub fn build(builder: Builder<Wry>, context: Context<Wry>) -> tauri::Result<App<Wry>> {
    builder.build(context)
}

pub fn run(app: App<Wry>, event: fn(&AppHandle<Wry>, RunEvent)) {
    app.run(event);
}
