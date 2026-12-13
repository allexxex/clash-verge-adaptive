#[cfg(not(feature = "split-desktop"))]
use crate::cmd;
#[cfg(not(feature = "split-desktop"))]
use tauri_specta::collect_commands;

#[cfg(not(feature = "split-desktop"))]
include!("ipc_commands.rs");

#[cfg(not(feature = "split-desktop"))]
pub fn builder() -> tauri_specta::Builder<tauri::Wry> {
    tauri_specta::Builder::new()
        .types(&platform_types())
        .commands(desktop_commands!(collect_commands))
        .error_handling(tauri_specta::ErrorHandlingMode::Throw)
        .dangerously_cast_bigints_to_number()
        .typ::<crate::core::notify::notification::VergeEventPayloads>()
}

// Tauri transports YAML values as JSON; keep YAML storage out of the IPC type graph.
#[derive(serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(transparent)]
pub struct YamlMapping(#[specta(type = std::collections::HashMap<String, JsonValue>)] pub serde_yaml_ng::Mapping);

#[derive(serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(transparent)]
pub struct YamlValue(#[specta(type = JsonValue)] pub serde_yaml_ng::Value);

#[derive(serde::Serialize, specta::Type)]
pub struct WebDavFile {
    pub href: String,
    #[specta(type = String)]
    pub last_modified: chrono::DateTime<chrono::Utc>,
}

impl From<reqwest_dav::list_cmd::ListFile> for WebDavFile {
    fn from(file: reqwest_dav::list_cmd::ListFile) -> Self {
        Self {
            href: file.href,
            last_modified: file.last_modified,
        }
    }
}

#[derive(serde::Serialize, specta::Type)]
pub struct NetworkInterfaceView {
    pub name: String,
    pub addr: Vec<InterfaceAddress>,
    pub mac_addr: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize, specta::Type)]
pub enum InterfaceAddress {
    V4(IpAddress),
    V6(IpAddress),
}

#[derive(serde::Serialize, serde::Deserialize, specta::Type)]
pub struct IpAddress {
    pub ip: String,
}

impl From<network_interface::NetworkInterface> for NetworkInterfaceView {
    fn from(interface: network_interface::NetworkInterface) -> Self {
        Self {
            name: interface.name,
            addr: interface
                .addr
                .into_iter()
                .map(|address| match address {
                    network_interface::Addr::V4(address) => InterfaceAddress::V4(IpAddress {
                        ip: address.ip.to_string(),
                    }),
                    network_interface::Addr::V6(address) => InterfaceAddress::V6(IpAddress {
                        ip: address.ip.to_string(),
                    }),
                })
                .collect(),
            mac_addr: interface.mac_addr,
        }
    }
}

#[cfg(not(feature = "split-desktop"))]
fn platform_types() -> specta::Types {
    use specta::datatype::{DataType, Fields};
    let mut types = specta::Types::default().register::<crate::config::IVerge>();
    <PlatformVergeFields as specta::Type>::definition(&mut types);
    let platform = types
        .into_unsorted_iter()
        .find(|ty| ty.name == "PlatformVergeFields")
        .and_then(|ty| ty.ty.clone());
    let Some(DataType::Struct(platform)) = platform else {
        unreachable!()
    };
    let Fields::Named(platform) = platform.fields else {
        unreachable!()
    };
    types.iter_mut(|ty| {
        if ty.name != "IVerge" {
            return;
        }
        let Some(DataType::Struct(config)) = &mut ty.ty else {
            return;
        };
        let Fields::Named(fields) = &mut config.fields else {
            return;
        };
        fields
            .fields
            .retain(|(name, _)| !platform.fields.iter().any(|(platform_name, _)| name == platform_name));
        fields.fields.extend(platform.fields.iter().cloned());
    });
    types
}

// These fields exist only on some hosts; IPC generation covers every desktop target.
#[derive(serde::Serialize, serde::Deserialize, specta::Type)]
struct PlatformVergeFields {
    #[specta(optional)]
    tray_icon: Option<String>,
    #[specta(optional)]
    verge_redir_port: Option<u16>,
    #[specta(optional)]
    verge_redir_enabled: Option<bool>,
    #[specta(optional)]
    verge_tproxy_port: Option<u16>,
    #[specta(optional)]
    verge_tproxy_enabled: Option<bool>,
    #[specta(optional)]
    enable_tray_speed: Option<bool>,
}

#[derive(serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(untagged)]
pub enum JsonValue {
    Null(()),
    Bool(bool),
    Number(f64),
    String(String),
    // Specta resolves fields in nested functions, where Self is unavailable.
    Array(#[specta(type = Vec<JsonValue>)] Vec<Self>),
    Object(#[specta(type = std::collections::HashMap<String, JsonValue>)] std::collections::HashMap<String, Self>),
}
