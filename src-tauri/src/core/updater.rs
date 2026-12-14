#[cfg(target_os = "windows")]
use crate::config::Config;
use crate::{config::MixedPort, singleton, utils::dirs};
use anyhow::{Context as _, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use parking_lot::Mutex;
use serde::Serialize;
use std::time::Duration;
use tauri::{
    AppHandle, Url,
    utils::{config::BundleType, platform::bundle_type},
};
use tauri_plugin_updater::{RemoteRelease, RemoteReleaseInner, Update, UpdaterExt as _};
use tokio_util::sync::CancellationToken;

const RELEASES: &str = "https://github.com/allexxex/clash-verge-adaptive/releases";
const MANIFEST_LIMIT: usize = 256 * 1024;
const PACKAGE_LIMIT: usize = 512 * 1024 * 1024;

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    version: String,
    current_version: String,
    body: String,
    manual_url: Option<String>,
}

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum DownloadUpdateOutcome {
    Downloaded,
    Cancelled,
    UpdateChanged,
}

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum InstallUpdateOutcome {
    Installed,
    Cancelled,
    UpdateChanged,
}

#[derive(Clone, Serialize, specta::Type)]
#[serde(tag = "event", content = "data")]
pub enum DownloadEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        content_length: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Progress {
        chunk_length: usize,
    },
    Finished,
    Installing,
}

struct VerifiedPackage {
    version: String,
    signature: String,
    bytes: Vec<u8>,
}

// Only a download explicitly requested in this process can be installed.
#[derive(Default)]
struct Session {
    cancel: Option<CancellationToken>,
    pending: Option<VerifiedPackage>,
}

#[derive(Default)]
pub struct AppUpdater {
    operation: tokio::sync::Mutex<()>,
    session: Mutex<Session>,
}

singleton!(AppUpdater, APP_UPDATER, AppUpdater::default());

#[cfg(target_os = "windows")]
fn nsis_language_id(app_language: &str) -> &'static str {
    match app_language {
        "zh" | "zhtw" => "2052",
        "ru" => "1049",
        _ => "1033",
    }
}

fn package(bundle: BundleType, arch: &str, fixed: bool, version: &str) -> Option<(String, String)> {
    let base = format!("Clash.Verge.Adaptive_{version}_");
    let (target, windows, mac, deb, rpm) = match arch {
        "x86_64" => ("x86_64", "x64", "x64", "amd64", "x86_64"),
        "aarch64" => ("aarch64", "arm64", "aarch64", "arm64", "aarch64"),
        "arm" if matches!(bundle, BundleType::Deb | BundleType::Rpm) => ("armv7", "", "", "armhf", "armhfp"),
        _ => return None,
    };
    Some(match bundle {
        BundleType::Nsis if fixed => (
            format!("windows-{target}-fixed-nsis"),
            format!("{base}{windows}_fixed_webview2-setup.exe"),
        ),
        BundleType::Nsis => (format!("windows-{target}-nsis"), format!("{base}{windows}-setup.exe")),
        BundleType::App => (format!("darwin-{target}-app"), format!("{base}{mac}.app.tar.gz")),
        BundleType::Deb => (format!("linux-{target}-deb"), format!("{base}{deb}.deb")),
        BundleType::Rpm => (
            format!("linux-{target}-rpm"),
            format!("Clash.Verge.Adaptive-{version}-1.{rpm}.rpm"),
        ),
        _ => return None,
    })
}

fn installed_package(version: &str) -> Option<(String, String)> {
    if dirs::portable_data_dir().is_some() {
        return None;
    }
    let bundle = bundle_type()?;
    #[cfg(target_os = "windows")]
    let fixed = std::env::current_exe().ok()?.parent()?.join("WebView2").is_dir();
    #[cfg(not(target_os = "windows"))]
    let fixed = false;
    package(bundle, std::env::consts::ARCH, fixed, version)
}

fn check_asset(url: &Url, signature: &str, version: &str, name: &str) -> Result<()> {
    ensure!(
        url.as_str() == format!("{RELEASES}/download/v{version}/{name}"),
        "Unexpected GitHub release asset"
    );
    // The plugin authenticates this comment with the package. Bind its filename too:
    // the standard and fixed-runtime installers share a version and signing key.
    let decoded = STANDARD.decode(signature)?;
    let comment = std::str::from_utf8(&decoded)?
        .lines()
        .nth(2)
        .context("Missing update signature comment")?;
    let timestamp = comment
        .strip_prefix("trusted comment: timestamp:")
        .and_then(|value| value.strip_suffix(&format!("\tfile:{name}\tversion:{version}")))
        .context("Update signature does not match the requested package")?;
    ensure!(
        !timestamp.is_empty() && timestamp.bytes().all(|byte| byte.is_ascii_digit()),
        "Invalid update signature timestamp"
    );
    Ok(())
}

fn allow_redirect(url: &Url) -> bool {
    if url.scheme() != "https" || url.port().is_some() || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    match url.host_str() {
        Some("github.com") => url
            .path()
            .starts_with("/allexxex/clash-verge-adaptive/releases/download/"),
        Some("release-assets.githubusercontent.com") => {
            url.path().starts_with("/github-production-release-asset/1494778464/")
        }
        _ => false,
    }
}

async fn request(url: &Url, timeout: Duration, proxy: Option<u16>) -> reqwest::Result<reqwest::Response> {
    let mut client = reqwest::Client::builder()
        .https_only(true)
        .user_agent("Clash-Verge-Adaptive")
        .connect_timeout(Duration::from_secs(7))
        .read_timeout(Duration::from_secs(30))
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() <= 3 && allow_redirect(attempt.url()) {
                attempt.follow()
            } else {
                attempt.error("Unexpected GitHub release redirect")
            }
        }));
    if let Some(port) = proxy {
        client = client.proxy(reqwest::Proxy::https(format!("http://127.0.0.1:{port}"))?);
    }
    client
        .build()?
        .get(url.clone())
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .send()
        .await?
        .error_for_status()
}

async fn fetch(url: &Url, limit: usize, on_event: impl Fn(DownloadEvent)) -> Result<Vec<u8>> {
    let timeout = if limit == MANIFEST_LIMIT {
        Duration::from_secs(14)
    } else {
        Duration::from_secs(15 * 60)
    };
    let response = match request(url, timeout, None).await {
        Err(e) if e.is_connect() || e.is_timeout() => request(url, timeout, Some(MixedPort::effective().await)).await,
        result => result,
    };
    let mut response = response.map_err(reqwest::Error::without_url)?;
    let content_length = response.content_length();
    ensure!(content_length.unwrap_or(0) <= limit as u64, "Update response too large");
    on_event(DownloadEvent::Started { content_length });
    let mut bytes = Vec::with_capacity(content_length.unwrap_or(0) as usize);
    while let Some(chunk) = response.chunk().await.map_err(reqwest::Error::without_url)? {
        ensure!(bytes.len() + chunk.len() <= limit, "Update response too large");
        bytes.extend_from_slice(&chunk);
        on_event(DownloadEvent::Progress {
            chunk_length: chunk.len(),
        });
    }
    Ok(bytes)
}

async fn latest(app: &AppHandle) -> Result<Option<(AppUpdateInfo, Option<Update>)>> {
    let endpoint = Url::parse(&format!("{RELEASES}/latest/download/latest.json"))?;
    let raw: serde_json::Value = serde_json::from_slice(&fetch(&endpoint, MANIFEST_LIMIT, |_| {}).await?)?;
    let release: RemoteRelease = serde_json::from_value(raw.clone())?;
    let current = &app.package_info().version;
    if release.version <= *current {
        return Ok(None);
    }
    let version = release.version.to_string();
    ensure!(
        release.version.pre.is_empty() && release.version.build.is_empty() && raw["version"] == version,
        "Expected a stable release"
    );
    let RemoteReleaseInner::Static { platforms } = release.data else {
        anyhow::bail!("Expected a platform-specific update manifest");
    };

    let mut info = AppUpdateInfo {
        current_version: current.to_string(),
        body: release.notes.unwrap_or_default(),
        manual_url: Some(format!("{RELEASES}/tag/v{version}")),
        version,
    };
    let Some((target, filename)) = installed_package(&info.version) else {
        return Ok(Some((info, None)));
    };
    let Some(asset) = platforms.get(&target) else {
        return Ok(Some((info, None)));
    };
    check_asset(&asset.url, &asset.signature, &info.version, &filename)?;
    let builder = app
        .updater_builder()
        .target(target)
        .pubkey(include_str!("../../../docs/adaptive-release.pub").trim());
    #[cfg(target_os = "windows")]
    let builder = {
        let verge_lang = Config::verge().await.latest_arc().language.clone();
        let lang_id = nsis_language_id(&clash_verge_i18n::current_language(verge_lang.as_deref()));
        builder.installer_arg(format!("/LANG={lang_id}"))
    };
    // restore_update uses the current bundle and requires a cryptographically signed version.
    let update = builder
        .build()?
        .restore_update(raw)?
        .context("The release is no longer an update")?;
    info.manual_url = None;
    Ok(Some((info, Some(update))))
}

async fn requested_update(app: &AppHandle, version: &str) -> Result<Option<Update>> {
    Ok(latest(app)
        .await?
        .and_then(|(_, update)| update)
        .filter(|update| update.version == version))
}

async fn prepare(
    app: &AppHandle,
    version: &str,
    on_event: impl Fn(DownloadEvent) + Sync,
) -> Result<Option<VerifiedPackage>> {
    let Some(update) = requested_update(app, version).await? else {
        return Ok(None);
    };
    let bytes = fetch(&update.download_url, PACKAGE_LIMIT, &on_event).await?;
    tokio::task::spawn_blocking(move || {
        update.verify(&bytes)?;
        Ok(Some(VerifiedPackage {
            version: update.version,
            signature: update.signature,
            bytes,
        }))
    })
    .await?
}

impl AppUpdater {
    pub async fn check(app: &AppHandle) -> Result<Option<AppUpdateInfo>> {
        Ok(latest(app).await?.map(|(info, _)| info))
    }

    pub async fn download_update(
        &self,
        app: &AppHandle,
        version: &str,
        on_event: impl Fn(DownloadEvent) + Sync,
    ) -> Result<DownloadUpdateOutcome> {
        let _operation = self.operation.try_lock().context("An update is already in progress")?;
        let cancel = CancellationToken::new();
        *self.session.lock() = Session {
            cancel: Some(cancel.clone()),
            pending: None,
        };
        let prepared = tokio::select! {
            result = prepare(app, version, &on_event) => result,
            () = cancel.cancelled() => Ok(None),
        };
        {
            let mut session = self.session.lock();
            session.cancel = None;
            if cancel.is_cancelled() {
                return Ok(DownloadUpdateOutcome::Cancelled);
            }
            let Some(package) = prepared? else {
                return Ok(DownloadUpdateOutcome::UpdateChanged);
            };
            session.pending = Some(package);
        }
        on_event(DownloadEvent::Finished);
        Ok(DownloadUpdateOutcome::Downloaded)
    }

    pub fn cancel_download(&self) {
        let mut session = self.session.lock();
        if let Some(cancel) = session.cancel.take() {
            cancel.cancel();
        }
        session.pending = None;
    }

    pub async fn install_update(
        &self,
        app: &AppHandle,
        version: &str,
        on_event: impl Fn(DownloadEvent) + Sync,
    ) -> Result<InstallUpdateOutcome> {
        let _operation = self.operation.try_lock().context("An update is already in progress")?;
        let Some(package) = self.session.lock().pending.take() else {
            return Ok(InstallUpdateOutcome::Cancelled);
        };
        let Some(update) = requested_update(app, version)
            .await?
            .filter(|candidate| candidate.version == package.version && candidate.signature == package.signature)
        else {
            return Ok(InstallUpdateOutcome::UpdateChanged);
        };
        on_event(DownloadEvent::Installing);
        // install verifies the in-memory package again against the freshly fetched signature.
        tokio::task::spawn_blocking(move || update.install(package.bytes)).await??;
        Ok(InstallUpdateOutcome::Installed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_installer_flavors_and_architectures_separate() -> Result<()> {
        let (target, filename) =
            package(BundleType::Nsis, "aarch64", true, "0.1.3").context("expected update package")?;
        assert_eq!(target, "windows-aarch64-fixed-nsis");
        assert_eq!(filename, "Clash.Verge.Adaptive_0.1.3_arm64_fixed_webview2-setup.exe");
        assert_eq!(
            package(BundleType::Nsis, "aarch64", false, "0.1.3")
                .context("expected update package")?
                .0,
            "windows-aarch64-nsis"
        );
        assert_eq!(
            package(BundleType::Rpm, "arm", false, "0.1.3")
                .context("expected update package")?
                .0,
            "linux-armv7-rpm"
        );
        assert!(package(BundleType::AppImage, "x86_64", false, "0.1.3").is_none());
        Ok(())
    }

    #[test]
    fn binds_the_update_to_the_repository_version_and_signed_filename() -> Result<()> {
        let name = "Clash.Verge.Adaptive_0.1.3_x64-setup.exe";
        let asset = format!("{RELEASES}/download/v0.1.3/{name}");
        let signature = STANDARD.encode(format!(
            "comment\nsignature\ntrusted comment: timestamp:1\tfile:{name}\tversion:0.1.3\nglobal\n"
        ));
        let url = Url::parse(&asset)?;
        assert!(check_asset(&url, &signature, "0.1.3", name).is_ok());
        assert!(check_asset(&url, &signature, "0.1.4", name).is_err());
        let swapped = "Clash.Verge.Adaptive_0.1.3_arm64-setup.exe";
        let url = Url::parse(&asset.replace(name, swapped))?;
        assert!(check_asset(&url, &signature, "0.1.3", swapped).is_err());
        for bad in [
            asset.replace("https:", "http:"),
            asset.replace("/allexxex/", "/other/"),
            asset.replace("github.com", "github.com.invalid"),
        ] {
            let url = Url::parse(&bad)?;
            assert!(check_asset(&url, &signature, "0.1.3", name).is_err());
            assert!(!allow_redirect(&url));
        }
        Ok(())
    }
}
