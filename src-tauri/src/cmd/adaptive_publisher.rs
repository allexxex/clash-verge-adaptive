use super::{CmdResult, CommandFailure};

#[tauri::command]
#[specta::specta]
pub async fn adaptive_publisher(action: std::string::String) -> CmdResult<std::string::String> {
    crate::core::adaptive_publisher::run(&action)
        .await
        .map_err(|()| CommandFailure::plain("failed"))
}
