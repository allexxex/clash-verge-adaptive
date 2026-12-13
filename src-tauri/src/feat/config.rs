use crate::config::{Config, IVerge};
use crate::enhance::adaptive::{KEY, Selection};
use anyhow::{Context as _, Result, ensure};
use clash_verge_draft::SharedDraft;
use serde_yaml_ng::Mapping;
use tokio::sync::MutexGuard;

pub async fn patch_clash(patch: &Mapping) -> Result<()> {
    let config_write = Config::try_lock_config_write()?;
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
            !choice.persist || caps.iter().any(|v| v == "destination-persistence-v2"),
            "This core does not support network-isolated persistent learning"
        );
        verified = choice.patch()?;
        &verified
    } else {
        ensure!(!patch.contains_key(KEY), "Adaptive settings require adaptive mode");
        patch
    };
    super::executor::apply(
        &config_write,
        super::executor::Patch::Clash(patch),
        super::effects::clash_effects(patch),
    )
    .await?;
    if patch.contains_key(KEY) && Config::verge().await.data_arc().auto_close_connection.unwrap_or(false) {
        super::clash::after_change_clash_mode();
    }
    Ok(())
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
