#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#![deny(clippy::expect_used, clippy::unwrap_used)]
#![recursion_limit = "512"]

#[cfg(feature = "split-desktop")]
include!("ipc_commands.rs");

// Keep the IPC types in the normal contract exporter. This smaller release
// build only needs Tauri's runtime handlers, which infer their runtime type.
#[cfg(feature = "split-desktop")]
macro_rules! invoke_desktop {
    ($($base:ident $(:: $($part:ident)? $(<$($generic:path),*>)? )* ),* $(,)?) => {
        tauri::generate_handler![$($base $($(::$part)? )* ),*]
    };
}

#[cfg(all(feature = "split-desktop", not(feature = "clippy")))]
mod desktop_context {
    pub(crate) use tauri::*;

    // Embed the same build-time JSON that tauri-codegen reads. With dynamic
    // ACLs enabled, inlining every raw manifest entry in one function makes
    // rustc's borrow checker very memory hungry on small Windows machines.
    // Use Tauri's original, compile-time resolved permissions unchanged.
    macro_rules! embedded_authority {
        ($_manifests:expr, $resolved:expr) => {
            tauri::runtime_authority!(
                serde_json::from_slice(include_bytes!(concat!(env!("OUT_DIR"), "/acl-manifests.json")))
                    .unwrap_or_else(|e| panic!("Invalid embedded Tauri manifest: {e}")),
                $resolved
            )
        };
    }
    pub(crate) use embedded_authority as runtime_authority;
}

use std::process::ExitCode;
#[cfg(not(any(feature = "adaptive-lab", all(feature = "perf-harness", target_os = "macos"))))]
use std::sync::atomic::{AtomicUsize, Ordering};

#[cfg(all(not(feature = "adaptive-lab"), feature = "perf-harness", target_os = "macos"))]
#[path = "../../scripts/perf/app.rs"]
mod perf;

#[cfg(feature = "adaptive-lab")]
#[path = "../../scripts/adaptive-preview/app.rs"]
mod adaptive_lab;

#[cfg(feature = "adaptive-lab")]
fn main() -> ExitCode {
    adaptive_lab::run()
}

#[cfg(all(not(feature = "adaptive-lab"), feature = "perf-harness", target_os = "macos"))]
fn main() -> ExitCode {
    perf::run()
}

#[cfg(not(any(feature = "adaptive-lab", all(feature = "perf-harness", target_os = "macos"))))]
fn main() -> ExitCode {
    let default_parallelism = std::thread::available_parallelism().map_or(1, |n| n.get());
    let worker_limit = std::cmp::min(default_parallelism, 4);
    let blocking_limit = 2 * worker_limit;

    #[allow(clippy::unwrap_used)]
    let tokio_runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(worker_limit)
        .max_blocking_threads(blocking_limit)
        .enable_all()
        .thread_name_fn(|| {
            static ATOMIC_ID: AtomicUsize = AtomicUsize::new(0);
            let id = ATOMIC_ID.fetch_add(1, Ordering::SeqCst);
            format!("clash-verge-runtime-{id}")
        })
        .build()
        .unwrap();
    let tokio_handle = tokio_runtime.handle();
    tauri::async_runtime::set(tokio_handle.clone());

    #[cfg(not(feature = "split-desktop"))]
    {
        app_lib::run()
    }
    #[cfg(feature = "split-desktop")]
    {
        // The same Tauri commands and assets are compiled in the binary so
        // rustc can release the library's compiler state before processing them.
        use app_lib::cmd;
        app_lib::run(
            Box::new(desktop_commands!(invoke_desktop)),
            #[cfg(not(feature = "clippy"))]
            || tauri::generate_context!(crate::desktop_context),
        )
    }
}
