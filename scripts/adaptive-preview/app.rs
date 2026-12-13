pub(crate) fn run() -> std::process::ExitCode {
    let context = tauri::generate_context!();
    if context.config().identifier != "io.github.clash-verge-rev.adaptive-lab" {
        eprintln!("Build the preview with --config src-tauri/tauri.adaptive-lab.conf.json.");
        return std::process::ExitCode::FAILURE;
    }
    match tauri::Builder::default().run(context) {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Adaptive preview failed to start: {error}");
            std::process::ExitCode::FAILURE
        }
    }
}
