use anyhow::{Context as _, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_yaml_ng::{Mapping, Value};
use sha2::{Digest as _, Sha256};

pub(crate) const KEY: &str = "verge-adaptive";
const GROUP: &str = "VERGE-ADAPTIVE";
const FIXED: [&str; 4] = ["chatgpt.com", "openai.com", "oaistatic.com", "oaiusercontent.com"];

// TUN can deliver only an IP. Recover a visible server name before rule
// matching and send that name to the selected node instead of a stale IP.
const ADAPTIVE_SNIFFER: &str = r#"
enable: true
parse-pure-ip: true
force-dns-mapping: true
override-destination: true
sniff:
  TLS: { ports: [443] }
  QUIC: { ports: [443] }
skip-dst-address:
  - 127.0.0.0/8
  - 10.0.0.0/8
  - 172.16.0.0/12
  - 192.168.0.0/16
  - 169.254.0.0/16
  - "::1/128"
  - "fc00::/7"
  - "fe80::/10"
"#;

// TUN intercepts DNS inside the core; no extra DNS listener is needed.
const ADAPTIVE_TUN_DNS: &str = r#"
enable: true
enhanced-mode: fake-ip
fake-ip-range: 198.18.0.1/16
default-nameserver: [system]
nameserver: [system]
"#;

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Selection {
    pub node: String,
    pub probe: bool,
    pub pin: bool,
    #[serde(default)]
    pub profile: String,
    #[serde(default)]
    pub persist: bool,
    #[serde(default)]
    pub network: String,
}

impl Selection {
    pub fn read(config: &Mapping) -> Result<Self> {
        let mut value = config
            .get(KEY)
            .context("Select a node before enabling adaptive mode")?
            .clone();
        // Older saved choices also contain the selector they were read from.
        if let Some(legacy) = value.as_mapping_mut() {
            legacy.remove("group");
        }
        Ok(serde_yaml_ng::from_value(value)?)
    }

    pub fn patch(&self) -> Result<Mapping> {
        let mut patch = Mapping::new();
        patch.insert("mode".into(), "adaptive".into());
        patch.insert(KEY.into(), serde_yaml_ng::to_value(self)?);
        Ok(patch)
    }

    pub fn validate<'a>(&self, config: &'a Mapping, profile: &str) -> Result<(&'a str, Option<&'static str>)> {
        let network = self.network.trim();
        ensure!(
            network.len() <= 128
                && !network.chars().any(char::is_control)
                && !network.contains([',', '\u{2028}', '\u{2029}']),
            "Network label must be at most 128 bytes without control characters or commas"
        );
        ensure!(
            !profile.is_empty() && self.profile == profile,
            "Select a node in the current profile"
        );
        let name = self.node.as_str();
        ensure!(
            !name.is_empty()
                && name == name.trim()
                && !name.contains([',', '\u{2028}', '\u{2029}'])
                && !name.chars().any(char::is_control)
                && ![
                    "DIRECT",
                    "REJECT",
                    "REJECT-DROP",
                    "GLOBAL",
                    "COMPATIBLE",
                    "PASS",
                    "PASS-RULE",
                    GROUP,
                    "VERGE-ADAPTIVE-TEST"
                ]
                .iter()
                .any(|r| name.eq_ignore_ascii_case(r)),
            "Invalid adaptive node name"
        );
        let proxies = config
            .get("proxies")
            .and_then(Value::as_sequence)
            .context("Missing profile proxies")?;
        let mut matches = proxies
            .iter()
            .filter(|p| p.get("name").and_then(Value::as_str) == Some(name));
        let node = matches
            .next()
            .and_then(Value::as_mapping)
            .context("Selected node unavailable")?;
        ensure!(matches.next().is_none(), "Ambiguous node name");
        ensure!(
            node.get("tfo").and_then(Value::as_bool) != Some(true)
                && node.get("smux").and_then(|v| v.get("enabled")).and_then(Value::as_bool) != Some(true)
                && !node.iter().any(
                    |(k, v)| k.as_str().is_some_and(|k| k.eq_ignore_ascii_case("dialer-proxy"))
                        && v.as_str() != Some("")
                ),
            "Select a single node without a proxy chain, TFO or multiplexing"
        );
        let protocol = node.get("type").and_then(Value::as_str).context("Missing node type")?;
        let capability = match protocol {
            "vless" | "vmess" => {
                ensure!(
                    !node.contains_key("network")
                        || matches!(node.get("network").and_then(Value::as_str), Some("" | "tcp" | "ws")),
                    "Unsupported {protocol} transport"
                );
                Some(if protocol == "vmess" {
                    "destination-vmess-tls"
                } else {
                    "destination-vless-tls"
                })
            }
            "hysteria2" => Some("destination-hysteria2-tls"),
            "http" | "socks5" => None,
            _ => anyhow::bail!("Select a Hysteria2, VLESS or VMess TCP/WS, HTTP or SOCKS5 node"),
        };
        ensure!(
            capability.is_none() || self.probe,
            "Confirm TLS probes in Adaptive before selecting this node"
        );
        Ok((protocol, capability))
    }

    pub fn render(&self, config: &mut Mapping, profile: &str) -> Result<()> {
        let (_, probe) = self.validate(config, profile)?;
        let tls = probe.is_some();
        let node = self.node.as_str();
        let persistent_scope = if self.persist {
            let definition = config["proxies"]
                .as_sequence()
                .and_then(|proxies| {
                    proxies
                        .iter()
                        .find(|proxy| proxy.get("name").and_then(Value::as_str) == Some(node))
                })
                .context("Selected node unavailable")?;
            // The automatic network fingerprint is added by the core. A change to
            // credentials or transport must also invalidate a saved preference.
            let encoded = serde_json::to_vec(&(profile, self.network.trim(), definition))?;
            Some(format!(
                "verge-v1-{}",
                crate::utils::help::hex_encode(&Sha256::digest(encoded))
            ))
        } else {
            None
        };
        let reserved = |p: &Value| p.get("name").and_then(Value::as_str) == Some(GROUP);
        ensure!(
            !config
                .get("proxies")
                .and_then(Value::as_sequence)
                .into_iter()
                .flatten()
                .any(reserved),
            "Reserved adaptive group name"
        );
        let groups = config
            .entry(Value::from("proxy-groups"))
            .or_insert_with(|| Value::Sequence(Vec::new()))
            .as_sequence_mut()
            .context("Invalid proxy groups")?;
        ensure!(!groups.iter().any(reserved), "Reserved adaptive group name");
        let mut group = Mapping::new();
        group.insert("name".into(), GROUP.into());
        group.insert("type".into(), "fallback".into());
        group.insert("hidden".into(), true.into());
        group.insert("destination-aware".into(), true.into());
        if let Some(scope) = persistent_scope {
            group.insert("destination-network".into(), scope.into());
            group.insert("destination-network-auto".into(), true.into());
        }
        if tls {
            group.insert("destination-tls-probe".into(), true.into());
        }
        let choices = if tls { [node, "DIRECT"] } else { ["DIRECT", node] };
        group.insert(
            "proxies".into(),
            Value::Sequence(choices.into_iter().map(Value::from).collect()),
        );
        groups.push(Value::Mapping(group));
        let mut rules = Vec::new();
        if self.pin {
            rules.extend(FIXED.map(|host| Value::from(format!("DOMAIN-SUFFIX,{host},{node}"))));
        }
        rules.push(format!("NETWORK,UDP,{node}").into());
        // A rule targeting a node without UDP support is skipped by Mihomo.
        rules.push("NETWORK,UDP,REJECT".into());
        rules.push(format!("MATCH,{GROUP}").into());
        config.insert("rules".into(), Value::Sequence(rules));
        Ok(())
    }
}

// Apply only after all profile edits and scripts. The original profile stays intact.
pub(crate) fn apply(config: &mut Mapping, selection: &Selection, profile: &str, use_local_dns: bool) -> Result<()> {
    config.insert("mode".into(), "rule".into());
    for field in [
        "rule-providers",
        "sub-rules",
        "rules",
        "script",
        "listeners",
        "tunnels",
        "hosts",
        "sniffer",
        KEY,
    ] {
        config.remove(field);
    }
    if !use_local_dns {
        config.remove("dns");
        if config
            .get("tun")
            .and_then(|tun| tun.get("enable"))
            .and_then(Value::as_bool)
            == Some(true)
        {
            let mut dns: Mapping = serde_yaml_ng::from_str(ADAPTIVE_TUN_DNS)?;
            let ipv6 = config.get("ipv6").and_then(Value::as_bool).unwrap_or(false);
            dns.insert("ipv6".into(), ipv6.into());
            if ipv6 {
                dns.insert("fake-ip-range6".into(), "2001:2::0/64".into());
            }
            config.insert("dns".into(), dns.into());
        }
    }
    // If the saved selection is stale, never inherit a new profile's routes
    // or Mihomo's default outbound. A valid render replaces this guard.
    config.insert("rules".into(), Value::Sequence(vec!["MATCH,REJECT".into()]));
    config.insert("sniffer".into(), serde_yaml_ng::from_str(ADAPTIVE_SNIFFER)?);
    selection.render(config, profile)
}

#[cfg(test)]
mod tests {
    use super::{GROUP, KEY, Selection, apply};
    use anyhow::{Context as _, Result};
    use serde_yaml_ng::{Mapping, Value};

    fn fixture() -> Result<(Mapping, Selection)> {
        let config = serde_yaml_ng::from_str(
            r#"
mode: global
proxies:
  - {name: NAT, type: socks5}
  - {name: SG, type: vless, network: ws}
proxy-groups:
  - {name: Manual, type: select, proxies: [NAT, SG]}
rules: ["DOMAIN-SUFFIX,openai.com,REJECT", "NETWORK,UDP,DIRECT", "MATCH,NAT"]
rule-providers: {private: {}}
sub-rules: {other: ["MATCH,NAT"]}
listeners: [{name: extra, proxy: NAT}]
hosts: {site.test: 127.0.0.1}
dns: {enable: true}
"#,
        )?;
        let selection = Selection {
            node: "SG".into(),
            profile: "one".into(),
            pin: true,
            probe: true,
            ..Selection::default()
        };
        Ok((config, selection))
    }

    #[test]
    fn legacy_settings_do_not_enable_persistence() -> Result<()> {
        let saved = serde_yaml_ng::from_str("verge-adaptive: {node: SG, profile: one, probe: true, pin: true}")?;
        let selection = Selection::read(&saved)?;
        assert!(!selection.persist);
        assert!(selection.network.is_empty());
        let (mut config, _) = fixture()?;
        apply(&mut config, &selection, "one", false)?;
        assert!(config["proxy-groups"][1].get("destination-network").is_none());
        assert!(config["proxy-groups"][1].get("destination-network-auto").is_none());
        Ok(())
    }

    #[test]
    fn persistence_is_scoped_to_profile_label_and_complete_node_definition() -> Result<()> {
        let (config, mut selection) = fixture()?;
        selection.persist = true;
        selection.network = " home ".into();
        let render = |mut source: Mapping, choice: &Selection| -> Result<Value> {
            apply(&mut source, choice, &choice.profile, false)?;
            Ok(source["proxy-groups"][1].clone())
        };
        let initial = render(config.clone(), &selection)?;
        assert_eq!(initial["destination-network-auto"], true);
        assert_eq!(initial["destination-tls-probe"], true);
        assert_eq!(initial["proxies"], serde_yaml_ng::from_str::<Value>("[SG, DIRECT]")?);
        let scope = initial["destination-network"].as_str().context("missing scope")?;
        assert_eq!(scope.len(), 73);
        assert!(scope.starts_with("verge-v1-"));
        let saved = Selection::read(&selection.patch()?)?;
        assert!(saved.persist);
        assert_eq!(saved.network, " home ");
        selection.network = "home".into();
        assert_eq!(render(config.clone(), &selection)?["destination-network"], scope);
        selection.network = "office".into();
        assert_ne!(render(config.clone(), &selection)?["destination-network"], scope);
        selection.network = "home".into();
        selection.profile = "another subscription".into();
        assert_ne!(render(config.clone(), &selection)?["destination-network"], scope);
        selection.profile = "one".into();
        let mut changed = config;
        changed["proxies"][1]["password"] = "different credential".into();
        let changed_scope = render(changed, &selection)?["destination-network"].clone();
        assert_ne!(changed_scope, scope);
        assert!(!changed_scope.as_str().unwrap().contains("different credential"));
        Ok(())
    }

    #[test]
    fn network_label_rejects_oversized_or_ambiguous_text() -> Result<()> {
        let (config, mut selection) = fixture()?;
        for label in ["x".repeat(129), "a,b".into(), "a\nb".into(), "a\u{2028}b".into()] {
            selection.network = label;
            assert!(selection.validate(&config, "one").is_err());
        }
        selection.network = "家".repeat(42);
        assert!(selection.validate(&config, "one").is_ok());
        selection.network.push('家');
        assert!(selection.validate(&config, "one").is_err());
        Ok(())
    }

    #[test]
    fn conflicting_subscription_rules_cannot_change_the_selected_exit() -> Result<()> {
        let (mut config, selection) = fixture()?;
        let choice = Selection::read(&selection.patch()?)?;
        apply(&mut config, &choice, "one", false)?;
        assert_eq!(config["mode"], "rule");
        let route = &config["proxy-groups"][1];
        assert_eq!(route["name"], GROUP);
        assert_eq!(route["proxies"], serde_yaml_ng::from_str::<Value>("[SG, DIRECT]")?);
        assert_eq!(route["destination-tls-probe"], true);
        assert_eq!(config["rules"][1], "DOMAIN-SUFFIX,openai.com,SG");
        assert_eq!(config["rules"][4], "NETWORK,UDP,SG");
        assert_eq!(config["rules"][5], "NETWORK,UDP,REJECT");
        assert_eq!(config["rules"][6], "MATCH,VERGE-ADAPTIVE");
        for key in ["rule-providers", "sub-rules", "listeners", "hosts", "dns", KEY] {
            assert!(!config.contains_key(key));
        }
        Ok(())
    }

    #[test]
    fn ip_only_tls_uses_independent_hostname_recovery() -> Result<()> {
        let (mut profile, selection) = fixture()?;
        profile.insert(
            "sniffer".into(),
            serde_yaml_ng::from_str("enable: false\nskip-domain: ['+.openai.com']\nsniff: {HTTP: {ports: [80]}}")?,
        );
        for keep_dns in [false, true] {
            let mut runtime = profile.clone();
            apply(&mut runtime, &selection, "one", keep_dns)?;
            let sniffer = &runtime["sniffer"];
            for option in ["enable", "parse-pure-ip", "force-dns-mapping", "override-destination"] {
                assert_eq!(sniffer[option], true);
            }
            assert!(sniffer.get("skip-domain").is_none());
            assert!(sniffer["sniff"].get("HTTP").is_none());
            for protocol in ["TLS", "QUIC"] {
                assert_eq!(
                    sniffer["sniff"][protocol]["ports"],
                    serde_yaml_ng::from_str::<Value>("[443]")?
                );
            }
            assert_eq!(runtime.contains_key("dns"), keep_dns);
            assert_eq!(runtime["rules"][0], "DOMAIN-SUFFIX,chatgpt.com,SG");
        }
        assert_eq!(profile["sniffer"]["enable"], false);
        Ok(())
    }

    #[test]
    fn vmess_keeps_the_selected_transport_and_requires_its_own_capability() -> Result<()> {
        let (mut source, mut selection) = fixture()?;
        source["proxies"][1]["type"] = "vmess".into();
        source["proxies"][1]["ws-opts"] = serde_yaml_ng::from_str("{path: /fixture, headers: {Host: edge.lab.test}}")?;
        for network in ["ws", "tcp", ""] {
            let mut config = source.clone();
            config["proxies"][1]["network"] = network.into();
            selection.probe = false;
            assert!(selection.validate(&config, "one").is_err());
            selection.probe = true;
            assert_eq!(
                selection.validate(&config, "one")?,
                ("vmess", Some("destination-vmess-tls"))
            );
            let leaf = config["proxies"][1].clone();
            apply(&mut config, &selection, "one", false)?;
            assert_eq!(config["proxies"][1], leaf);
            assert_eq!(config["proxy-groups"][1]["destination-tls-probe"], true);
            assert_eq!(config["rules"][1], "DOMAIN-SUFFIX,openai.com,SG");
            assert_eq!(config["rules"][4], "NETWORK,UDP,SG");
        }
        for invalid in [
            Value::from("grpc"),
            Value::from("h2"),
            Value::from("http"),
            Value::Bool(false),
        ] {
            let mut config = source.clone();
            config["proxies"][1]["network"] = invalid;
            assert!(apply(&mut config, &selection, "one", false).is_err());
            assert_eq!(config["rules"][0], "MATCH,REJECT");
        }
        Ok(())
    }

    #[test]
    fn hysteria2_requires_consent_and_uses_its_own_capability() -> Result<()> {
        let (mut config, mut selection) = fixture()?;
        let mut leaf = Mapping::new();
        leaf.insert("name".into(), "SG".into());
        leaf.insert("type".into(), "hysteria2".into());
        config["proxies"][1] = Value::Mapping(leaf);
        selection.probe = false;
        let mut refused = config.clone();
        assert!(apply(&mut refused, &selection, "one", false).is_err());
        assert_eq!(refused["rules"][0], "MATCH,REJECT");
        selection.probe = true;
        assert_eq!(
            selection.validate(&config, "one")?,
            ("hysteria2", Some("destination-hysteria2-tls"))
        );
        apply(&mut config, &selection, "one", false)?;
        let route = &config["proxy-groups"][1];
        assert_eq!(route["destination-tls-probe"], true);
        assert_eq!(route["proxies"], serde_yaml_ng::from_str::<Value>("[SG, DIRECT]")?);
        assert_eq!(config["rules"][4], "NETWORK,UDP,SG");
        assert_eq!(config["rules"][6], "MATCH,VERGE-ADAPTIVE");
        assert!(!config.contains_key("rule-providers"));
        Ok(())
    }

    #[test]
    fn adaptive_choice_survives_removed_selectors_without_changing_them() -> Result<()> {
        let (mut config, selection) = fixture()?;
        let mut saved = selection.patch()?;
        assert!(saved[KEY].get("group").is_none());
        saved[KEY]["group"] = Value::from("Manual");
        let choice = Selection::read(&saved)?;
        config["proxy-groups"][0]["proxies"] = serde_yaml_ng::from_str("[NAT]")?;
        let original = config["proxy-groups"][0].clone();
        let mut with_group = config.clone();
        apply(&mut with_group, &choice, "one", false)?;
        assert_eq!(with_group["proxy-groups"][0], original);
        config.remove("proxy-groups");
        apply(&mut config, &choice, "one", false)?;
        assert_eq!(
            config["proxy-groups"][0]["proxies"],
            serde_yaml_ng::from_str::<Value>("[SG, DIRECT]")?
        );
        assert!(choice.patch()?[KEY].get("group").is_none());
        Ok(())
    }

    #[test]
    fn invalid_or_stale_selection_blocks_other_routes() -> Result<()> {
        let (config, selection) = fixture()?;
        for (profile, node, probe) in [
            ("two", "SG", true),
            ("one", "removed", true),
            ("one", "SG", false),
            ("one", "DIRECT", true),
            ("one", "SG,REJECT", true),
        ] {
            let mut runtime = config.clone();
            let choice = Selection {
                node: node.into(),
                probe,
                ..selection.clone()
            };
            assert!(apply(&mut runtime, &choice, profile, false).is_err());
            assert_eq!(runtime["rules"], Value::Sequence(vec!["MATCH,REJECT".into()]));
            assert!(!runtime.contains_key("rule-providers"));
        }
        assert_eq!(config["rules"][2], "MATCH,NAT");
        Ok(())
    }

    #[test]
    fn local_dns_and_optional_domain_pins_are_independent() -> Result<()> {
        let (mut config, mut selection) = fixture()?;
        selection.pin = false;
        apply(&mut config, &selection, "one", true)?;
        assert_eq!(config["dns"]["enable"], true);
        assert_eq!(
            config["rules"],
            serde_yaml_ng::from_str::<Value>(r#"["NETWORK,UDP,SG","NETWORK,UDP,REJECT","MATCH,VERGE-ADAPTIVE"]"#)?
        );
        Ok(())
    }

    #[test]
    fn tun_has_its_own_dns_without_inheriting_subscription_policy() -> Result<()> {
        let (mut profile, selection) = fixture()?;
        profile.insert(
            "tun".into(),
            serde_yaml_ng::from_str("{enable: true, stack: mips, auto-route: true, dns-hijack: ['any:53']}")?,
        );
        profile.insert(
            "dns".into(),
            serde_yaml_ng::from_str(
                "{enable: false, listen: ':1053', nameserver: [192.0.2.53], nameserver-policy: {'+.openai.com': 192.0.2.54}}",
            )?,
        );
        for ipv6 in [false, true] {
            let mut runtime = profile.clone();
            runtime.insert("ipv6".into(), ipv6.into());
            apply(&mut runtime, &selection, "one", false)?;
            let dns = runtime.get("dns").context("TUN DNS was removed")?;
            assert_eq!(dns["enable"], true);
            assert_eq!(dns["enhanced-mode"], "fake-ip");
            assert_eq!(dns["fake-ip-range"], "198.18.0.1/16");
            assert_eq!(dns["ipv6"], ipv6);
            assert_eq!(dns.get("fake-ip-range6").is_some(), ipv6);
            for servers in ["nameserver", "default-nameserver"] {
                assert_eq!(dns[servers], serde_yaml_ng::from_str::<Value>("[system]")?);
            }
            for field in ["listen", "nameserver-policy", "fallback"] {
                assert!(dns.get(field).is_none());
            }
            assert_eq!(runtime["tun"], profile["tun"]);
        }
        Ok(())
    }

    #[test]
    fn tun_preserves_explicit_local_dns_and_non_tun_keeps_system_resolution() -> Result<()> {
        let (mut profile, selection) = fixture()?;
        profile.insert(
            "dns".into(),
            serde_yaml_ng::from_str("{enable: true, enhanced-mode: redir-host, nameserver: [192.0.2.53]}")?,
        );
        for tun_enabled in [false, true] {
            for use_local_dns in [false, true] {
                let mut runtime = profile.clone();
                runtime.insert(
                    "tun".into(),
                    Value::Mapping(Mapping::from_iter([("enable".into(), tun_enabled.into())])),
                );
                apply(&mut runtime, &selection, "one", use_local_dns)?;
                if use_local_dns {
                    assert_eq!(runtime["dns"], profile["dns"]);
                } else if !tun_enabled {
                    assert!(!runtime.contains_key("dns"));
                }
            }
        }
        Ok(())
    }
}
