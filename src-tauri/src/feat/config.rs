use crate::config::{Config, IVerge};
use crate::enhance::adaptive::{KEY, PROFILES_KEY, Selection};
use anyhow::{Context as _, Result, ensure};
use clash_verge_draft::SharedDraft;
use serde_yaml_ng::Mapping;
use tokio::sync::MutexGuard;

#[cfg(test)]
mod adaptive_update_tests {
    use super::{adaptive_retest_only, close_adaptive_connections};
    use crate::enhance::adaptive::Selection;
    use crate::feat::effects::{Effect, adaptive_effects};
    use anyhow::Result;
    use std::time::Duration;
    use tauri_plugin_mihomo::{Mihomo, MihomoContext, models::Protocol};
    use tokio::{
        io::{AsyncReadExt as _, AsyncWriteExt as _},
        net::{TcpListener, TcpStream},
    };

    fn choice() -> Selection {
        Selection {
            node: "fixture".into(),
            profile: "a".into(),
            ..Selection::default()
        }
    }

    #[test]
    fn adaptive_period_changes_never_schedule_reload_or_close() -> Result<()> {
        let previous = choice();
        let saved = previous.patch()?;
        let mut next = previous.clone();
        for minutes in [0, 1, 1440] {
            next.retest_minutes = minutes;
            let patch = next.patch()?;
            let retest_only = adaptive_retest_only(&saved, &next);
            assert!(retest_only);
            let effects = adaptive_effects(&patch, retest_only);
            assert_eq!(effects.before_commit, [Effect::AdaptiveRetest].into());
            assert!(!close_adaptive_connections(&patch, retest_only, true));
        }
        next.persist = false;
        assert!(!adaptive_retest_only(&saved, &next));
        assert!(close_adaptive_connections(&next.patch()?, false, true));
        next = previous;
        next.profile = "b".into();
        assert!(!adaptive_retest_only(&saved, &next));
        let mut inactive = saved;
        inactive.insert("mode".into(), "rule".into());
        assert!(!adaptive_retest_only(&inactive, &choice()));
        let mut spaced = choice();
        spaced.network = " home ".into();
        let saved = spaced.patch()?;
        spaced.network = "home".into();
        spaced.retest_minutes = 60;
        assert!(adaptive_retest_only(&saved, &spaced));
        Ok(())
    }

    #[tokio::test]
    async fn adaptive_period_save_uses_live_patch_while_tcp_stream_stays_open() -> Result<()> {
        tokio::time::timeout(Duration::from_secs(10), async {
            let controller = TcpListener::bind("127.0.0.1:0").await?;
            let port = controller.local_addr()?.port();
            let application = TcpListener::bind("127.0.0.1:0").await?;
            let echo_address = application.local_addr()?;
            let echo = tokio::spawn(async move {
                let (mut stream, _) = application.accept().await?;
                let (mut input, mut output) = stream.split();
                tokio::io::copy(&mut input, &mut output).await?;
                Ok::<_, anyhow::Error>(())
            });
            let requests = tokio::spawn(async move {
                for minutes in [1, 0] {
                    let (mut stream, _) = controller.accept().await?;
                    let mut headers = Vec::new();
                    while !headers.ends_with(b"\r\n\r\n") {
                        headers.push(stream.read_u8().await?);
                        anyhow::ensure!(headers.len() < 8192, "oversized fixture headers");
                    }
                    let headers = String::from_utf8(headers)?;
                    anyhow::ensure!(
                        headers.starts_with("PATCH /configs HTTP/1.1\r\n"),
                        "unexpected reload or close request: {headers}"
                    );
                    let length = headers
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(str::trim)
                                .map(str::to_owned)
                        })
                        .ok_or_else(|| anyhow::anyhow!("missing request body length"))?
                        .parse::<usize>()?;
                    let mut body = vec![0; length];
                    stream.read_exact(&mut body).await?;
                    assert_eq!(
                        serde_json::from_slice::<serde_json::Value>(&body)?,
                        serde_json::json!({"destination-retest-minutes": minutes}),
                    );
                    stream
                        .write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await?;
                }
                Ok::<_, anyhow::Error>(())
            });
            let core = Mihomo::new(MihomoContext::new(
                Protocol::Http,
                Some("127.0.0.1".into()),
                Some(port),
                None,
                None,
                Duration::from_secs(2),
                reqwest::Client::builder().no_proxy().build()?,
            ));
            let mut stream = TcpStream::connect(echo_address).await?;
            let mut previous = choice();
            for (minutes, payload) in [(1, b"first"), (0, b"again")] {
                stream.write_all(payload).await?;
                let mut echoed = [0; 5];
                stream.read_exact(&mut echoed).await?;
                assert_eq!(&echoed, payload);
                let saved = previous.patch()?;
                let mut next = previous.clone();
                next.retest_minutes = minutes;
                let retest_only = adaptive_retest_only(&saved, &next);
                assert_eq!(
                    adaptive_effects(&next.patch()?, retest_only).before_commit,
                    [Effect::AdaptiveRetest].into()
                );
                assert!(!close_adaptive_connections(&next.patch()?, retest_only, true));
                crate::feat::executor::update_retest_interval(&core, minutes).await?;
                stream.write_all(payload).await?;
                stream.read_exact(&mut echoed).await?;
                assert_eq!(&echoed, payload);
                previous = next;
            }
            drop(stream);
            echo.await??;
            requests.await??;
            Ok::<_, anyhow::Error>(())
        })
        .await?
    }
}

pub async fn patch_clash(patch: &Mapping) -> Result<()> {
    let config_write = Config::try_lock_config_write()?;
    ensure!(
        !patch.contains_key(PROFILES_KEY),
        "Profile learning settings are managed internally"
    );
    let mut retest_only = false;
    let verified;
    let patch = if patch.get("mode").and_then(serde_yaml_ng::Value::as_str) == Some("adaptive") {
        let choice = Selection::read(patch)?;
        let profile = Config::profiles()
            .await
            .data_arc()
            .current
            .clone()
            .context("Select a profile first")?;
        let runtime = Config::runtime().await.data_arc();
        let config = runtime.config.as_ref().context("Runtime config unavailable")?;
        let (protocol, required_probe) = choice.validate(config, profile.as_str())?;
        let core = crate::core::handle::Handle::mihomo();
        let leaf = super::adaptive_preflight::read(|| core.get_proxy_by_name(&choice.node)).await?;
        ensure!(
            leaf.name == choice.node && leaf.proxy_type.as_str().eq_ignore_ascii_case(protocol),
            "Node changed, please select the node again"
        );
        let version = super::adaptive_preflight::read(|| core.get_version()).await?;
        let caps = version
            .extra
            .get("capabilities")
            .and_then(serde_json::Value::as_array)
            .context("This core does not support adaptive routing")?;
        ensure!(
            caps.iter().any(|v| v == "destination-aware")
                && required_probe.is_none_or(|required| caps.iter().any(|v| v == required)),
            "Unsupported adaptive core"
        );
        ensure!(
            caps.iter().any(|v| v == "destination-persistence-v4"),
            "This core does not support configurable adaptive learning"
        );
        retest_only = adaptive_retest_only(&Config::clash().await.data_arc().0, &choice);
        verified = choice.patch()?;
        &verified
    } else {
        ensure!(!patch.contains_key(KEY), "Adaptive settings require adaptive mode");
        patch
    };
    super::executor::apply(
        &config_write,
        super::executor::Patch::Clash(patch),
        super::effects::adaptive_effects(patch, retest_only),
    )
    .await?;
    if close_adaptive_connections(
        patch,
        retest_only,
        Config::verge().await.data_arc().auto_close_connection.unwrap_or(false),
    ) {
        super::clash::after_change_clash_mode();
    }
    Ok(())
}

pub(super) fn adaptive_retest_only(saved: &Mapping, choice: &Selection) -> bool {
    saved.get("mode").and_then(serde_yaml_ng::Value::as_str) == Some("adaptive")
        && Selection::for_profile(saved, &choice.profile).is_ok_and(|previous| choice.same_routing_policy(&previous))
}

fn close_adaptive_connections(patch: &Mapping, retest_only: bool, auto_close: bool) -> bool {
    patch.contains_key(KEY) && !retest_only && auto_close
}

/// Apply a patch, then reconcile TUN when its setting changes.
///
/// TUN patches do not always produce a Run State transition, so reconciliation is explicit.
pub async fn patch_verge(patch: &IVerge, not_save_file: bool) -> Result<()> {
    apply_verge_patch(patch, not_save_file).await?;
    if patch.enable_tun_mode.is_some() {
        super::reconcile_tun_availability().await;
    }
    Ok(())
}

/// Apply a patch without post-update reconciliation.
pub(super) async fn apply_verge_patch(patch: &IVerge, not_save_file: bool) -> Result<()> {
    let config_write = Config::lock_config_write().await;
    apply_verge_patch_locked(&config_write, patch, not_save_file).await
}

/// Apply a patch with the shared configuration write lock already held.
/// Callers must pass the guard returned by [`Config::lock_config_write`].
pub(super) async fn apply_verge_patch_locked(
    _config_write: &MutexGuard<'_, ()>,
    patch: &IVerge,
    not_save_file: bool,
) -> Result<()> {
    super::executor::apply(
        _config_write,
        super::executor::Patch::Verge {
            patch,
            persist: !not_save_file,
        },
        super::effects::verge_effects(patch),
    )
    .await
}

pub async fn fetch_verge_config() -> Result<SharedDraft<IVerge>> {
    let draft = Config::verge().await;
    let data = draft.data_arc();
    Ok(data)
}
