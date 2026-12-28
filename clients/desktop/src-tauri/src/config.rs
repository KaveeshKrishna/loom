//! What the app remembers: which Loom, this device, settings. The device
//! token itself lives in Windows Credential Manager (see `secret`), never in
//! this file.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Settings from older versions lack newer fields: those get their defaults
/// (never a failed load, which would forget the pairing).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    pub parallel_files: usize,
    pub parallel_chunks: usize,
    pub speed_limit: u64,
    pub use_lan: bool,
    pub keep_awake: bool,
    pub start_at_login: bool,
    pub explorer_menu: bool,
    pub send_to: bool,
    pub download_dir: String,
    pub ask_download_dir: bool,
    /// "ask" (download, then ask to install), "auto" (install when idle) or "notify"
    pub update_mode: String,
}

impl Default for AppSettings {
    fn default() -> Self {
        let downloads = dirs::download_dir().unwrap_or_else(|| PathBuf::from(".")).join("Loom");
        AppSettings {
            parallel_files: 3,
            parallel_chunks: 2,
            speed_limit: 0,
            use_lan: true,
            keep_awake: true,
            start_at_login: true,
            explorer_menu: true,
            send_to: true,
            download_dir: downloads.to_string_lossy().into_owned(),
            ask_download_dir: false,
            update_mode: "ask".into(),
        }
    }
}

fn default_true() -> bool {
    true
}
fn default_scope_version() -> i64 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct UserInfo {
    pub id: Option<String>,
    pub name: String,
    pub email: String,
    pub role: String,
    pub scoped: bool,
    #[serde(default = "default_true")]
    pub can_write: bool,
    #[serde(default = "default_true")]
    pub can_delete: bool,
    #[serde(default = "default_true")]
    pub can_share: bool,
    #[serde(default)]
    pub can_access_google_drive: bool,
    #[serde(default)]
    pub can_add_google_drive: bool,
    pub storage_quota_bytes: Option<String>,
    #[serde(default = "default_scope_version")]
    pub scope_version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub server_url: Option<String>,
    pub server_version: Option<String>,
    pub device_id: Option<String>,
    pub device_name: String,
    pub user: Option<UserInfo>,
    pub settings: AppSettings,
    pub recent_destinations: Vec<String>,
    /// Remembered so the LAN address works even before the first refresh.
    pub instance_id: Option<String>,
    pub lan: Option<loom_engine::LanConfig>,
    /// Where the floating mini Transfers bar was last put (logical pixels)
    pub mini_position: Option<(f64, f64)>,
}

impl Config {
    pub fn load(path: &Path) -> Config {
        let mut c: Config = std::fs::read_to_string(path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        if c.device_name.is_empty() {
            c.device_name = default_device_name();
        }
        c
    }

    /// Written to a temp file and renamed, so a crash never leaves half a file.
    pub fn save(&self, path: &Path) {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, serde_json::to_vec_pretty(self).unwrap_or_default()).is_ok() {
            let _ = std::fs::rename(&tmp, path);
        }
    }

    pub fn apply_user_json(&mut self, v: &serde_json::Value) {
        let id = v["id"].as_str().map(String::from);
        let email = v["email"].as_str().unwrap_or_default().to_string();
        let scope_version = v["scopeVersion"].as_i64().unwrap_or(1);
        let clear_recent = match &self.user {
            Some(prev) => (prev.id.is_some() && id.is_some() && prev.id != id) || prev.email != email || prev.scope_version != scope_version,
            None => false,
        };
        if clear_recent {
            self.recent_destinations.clear();
        }
        self.user = Some(UserInfo {
            id,
            name: v["name"].as_str().unwrap_or_default().to_string(),
            email,
            role: v["role"].as_str().unwrap_or("FAMILY").to_string(),
            scoped: v["scoped"].as_bool().unwrap_or(false),
            can_write: v["canWrite"].as_bool().unwrap_or(true),
            can_delete: v["canDelete"].as_bool().unwrap_or(true),
            can_share: v["canShare"].as_bool().unwrap_or(true),
            can_access_google_drive: v["canAccessGoogleDrive"].as_bool().unwrap_or(false),
            can_add_google_drive: v["canAddGoogleDrive"].as_bool().unwrap_or(false),
            storage_quota_bytes: v["storageQuotaBytes"].as_str().map(String::from),
            scope_version,
        });
    }

    pub fn apply_user_info(&mut self, u: &loom_engine::UserInfo) {
        let clear_recent = match &self.user {
            Some(prev) => (prev.id.is_some() && prev.id.as_deref() != Some(u.id.as_str())) || prev.email != u.email || prev.scope_version != u.scope_version,
            None => false,
        };
        if clear_recent {
            self.recent_destinations.clear();
        }
        self.user = Some(UserInfo {
            id: Some(u.id.clone()),
            name: u.name.clone(),
            email: u.email.clone(),
            role: u.role.clone(),
            scoped: u.scoped,
            can_write: u.can_write,
            can_delete: u.can_delete,
            can_share: u.can_share,
            can_access_google_drive: u.can_access_google_drive,
            can_add_google_drive: u.can_add_google_drive,
            storage_quota_bytes: u.storage_quota_bytes.clone(),
            scope_version: u.scope_version,
        });
    }

    pub fn remember_destination(&mut self, dir: &str) {
        self.recent_destinations.retain(|d| d != dir);
        self.recent_destinations.insert(0, dir.to_string());
        self.recent_destinations.truncate(8);
    }
}

pub fn default_device_name() -> String {
    std::env::var("COMPUTERNAME").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "Windows PC".into())
}

/// The device token, kept by the operating system's credential store.
pub mod secret {
    const SERVICE: &str = "Loom";

    fn account(server: &str) -> String {
        format!("device-token:{server}")
    }

    #[cfg(windows)]
    pub fn get(server: &str) -> Option<String> {
        keyring::Entry::new(SERVICE, &account(server)).ok()?.get_password().ok()
    }

    #[cfg(windows)]
    pub fn set(server: &str, token: &str) -> bool {
        keyring::Entry::new(SERVICE, &account(server)).and_then(|e| e.set_password(token)).is_ok()
    }

    #[cfg(windows)]
    pub fn delete(server: &str) {
        if let Ok(e) = keyring::Entry::new(SERVICE, &account(server)) {
            let _ = e.delete_credential();
        }
    }

    // Elsewhere (development builds on Linux/macOS): a file only this user can read.
    #[cfg(not(windows))]
    fn file(server: &str) -> std::path::PathBuf {
        use sha2::Digest;
        let name = hex::encode(&sha2::Sha256::digest(account(server).as_bytes())[..8]);
        dirs::config_dir().unwrap_or_default().join("loom-desktop").join(format!("{SERVICE}-{name}.token"))
    }

    #[cfg(not(windows))]
    pub fn get(server: &str) -> Option<String> {
        std::fs::read_to_string(file(server)).ok()
    }

    #[cfg(not(windows))]
    pub fn set(server: &str, token: &str) -> bool {
        use std::os::unix::fs::PermissionsExt;
        let f = file(server);
        let _ = std::fs::create_dir_all(f.parent().unwrap());
        std::fs::write(&f, token).is_ok() && std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o600)).is_ok()
    }

    #[cfg(not(windows))]
    pub fn delete(server: &str) {
        let _ = std::fs::remove_file(file(server));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn older_configs_keep_their_pairing() {
        // A 1.0 config: no updateMode, no miniPosition.
        let dir = std::env::temp_dir().join(format!("loom-config-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.json");
        std::fs::write(
            &path,
            r#"{"serverUrl":"https://loom.example.com","deviceId":"dev1","deviceName":"PC","settings":{"parallelFiles":4,"parallelChunks":2,"speedLimit":0,"useLan":true,"keepAwake":true,"startAtLogin":true,"explorerMenu":true,"sendTo":true,"downloadDir":"D:\\Loom","askDownloadDir":false}}"#,
        )
        .unwrap();
        let c = Config::load(&path);
        assert_eq!(c.server_url.as_deref(), Some("https://loom.example.com"));
        assert_eq!(c.device_id.as_deref(), Some("dev1"));
        assert_eq!(c.settings.parallel_files, 4);
        assert_eq!(c.settings.update_mode, "ask");
        assert!(c.mini_position.is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
