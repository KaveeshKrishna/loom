//! Talking to Loom: the device-token API, over the LAN when possible.
//!
//! Two HTTP clients: one for the public address (system certificate store),
//! one for the LAN address that trusts *only* the certificate authority the
//! server handed out over the public address. The LAN is used while a probe
//! of `<lan>/api/client/info` answers with this server's instance id; any
//! connection failure on it switches back to the public address at once.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::StreamExt;
use reqwest::{Method, RequestBuilder, Response, StatusCode};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::json;
use url::Url;

use crate::error::{Error, Result};

const LAN_PROBE_EVERY: Duration = Duration::from_secs(60);
const LAN_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LanConfig {
    pub url: String,
    pub ca_pem: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfig {
    /// e.g. https://loom.example.com
    pub public_url: String,
    pub token: String,
    /// From /api/client/info; the LAN must answer with the same one.
    pub instance_id: Option<String>,
    pub lan: Option<LanConfig>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Via {
    Lan,
    Internet,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadLimits {
    pub chunk_size: u64,
    #[serde(default = "d_min_chunk")]
    pub min_chunk_size: u64,
    #[serde(default = "d_max_chunk")]
    pub max_chunk_size: u64,
    #[serde(default = "d_max_chunks")]
    pub max_chunks: u64,
    #[serde(default = "d_par_upload")]
    pub parallel_chunks_per_upload: u32,
    #[serde(default = "d_par_user")]
    pub parallel_chunks_per_user: u32,
}
fn d_min_chunk() -> u64 {
    1 << 20
}
fn d_max_chunk() -> u64 {
    95 << 20
}
fn d_max_chunks() -> u64 {
    100_000
}
fn d_par_upload() -> u32 {
    4
}
fn d_par_user() -> u32 {
    8
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    pub product: String,
    pub version: String,
    pub api_version: u32,
    pub instance_id: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    pub upload: UploadLimits,
    #[serde(default)]
    pub lan: Option<LanInfo>,
    #[serde(default)]
    pub user: Option<UserInfo>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanInfo {
    pub url: String,
    pub ca_pem: String,
    pub ca_sha256: String,
}

fn default_true() -> bool {
    true
}
fn default_scope_version() -> i64 {
    1
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserInfo {
    pub id: String,
    pub name: String,
    pub email: String,
    pub role: String,
    #[serde(default)]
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
    #[serde(default)]
    pub storage_quota_bytes: Option<String>,
    #[serde(default = "default_scope_version")]
    pub scope_version: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub size: u64,
    pub received: u64,
    pub chunk_size: u64,
    #[serde(default)]
    pub chunks: u64,
    #[serde(default)]
    pub missing: Vec<u64>,
    #[serde(default)]
    pub window_end: Option<i64>,
    #[serde(default)]
    pub result: Option<Finished>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Finished {
    pub path: String,
    pub name: String,
    #[serde(default)]
    pub renamed: bool,
    #[serde(default)]
    pub replaced: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictInfo {
    pub key: String,
    pub kind: String,
    #[serde(default)]
    pub same: bool,
    pub existing: ExistingInfo,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExistingInfo {
    #[serde(rename = "type")]
    pub kind: String,
    pub size: Option<f64>,
    pub modified_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    pub relative_path: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub size: Option<String>,
    #[serde(default)]
    pub modified_at: Option<String>,
}

impl Node {
    pub fn is_dir(&self) -> bool {
        self.kind == "DIRECTORY"
    }
    pub fn size(&self) -> u64 {
        self.size.as_deref().and_then(|s| s.parse().ok()).unwrap_or(0)
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub children: Vec<Node>,
    #[serde(default)]
    pub can_write: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WipeOutcome {
    #[serde(default)]
    pub cancelled_sessions: u64,
    #[serde(default)]
    pub deleted_files: u64,
    #[serde(default)]
    pub deleted_dirs: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkTestReport {
    pub route: String,
    pub lan_configured: bool,
    pub lan_reachable: bool,
    pub lan_url: Option<String>,
    pub lan_latency_ms: Option<u64>,
    pub lan_error: Option<String>,
    pub internet_latency_ms: Option<u64>,
    pub download_mbps: f64,
    pub download_bps: u64,
    pub upload_mbps: f64,
    pub upload_bps: u64,
}

fn describe_lan_err(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "Timed out reaching LAN address — check that all routers/extenders use Access Point (Bridge) mode on the same subnet, Client Isolation is off, and the LAN port is open in firewall.".into()
    } else if e.is_connect() {
        "Could not connect to LAN address — confirm this device is on the home Wi-Fi/Ethernet and the firewall allows the LAN port.".into()
    } else {
        format!("LAN probe failed: {e}")
    }
}

/// Outcome of sending one numbered chunk.
#[derive(Debug, Clone)]
pub enum ChunkOutcome {
    Stored,
    /// Outside the server's write window; send earlier chunks first.
    TooFarAhead,
    /// The server is busy (429, a chunk already in flight): try again shortly.
    Busy,
    /// Checksum mismatch: send it again.
    Corrupt,
}

struct Inner {
    cfg: RwLock<ServerConfig>,
    public: RwLock<reqwest::Client>,
    lan: RwLock<Option<(Url, reqwest::Client)>>,
    lan_ok: AtomicBool,
    lan_failures: AtomicU32,
    lan_probed: Mutex<Option<Instant>>,
    user_agent: String,
}

#[derive(Clone)]
pub struct Api {
    inner: Arc<Inner>,
}

fn base_client(user_agent: &str) -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .user_agent(user_agent)
        .connect_timeout(Duration::from_secs(15))
        // A chunk must finish within the proxy's limits; the read timeout
        // catches a stalled connection without capping a slow but moving one.
        .read_timeout(Duration::from_secs(90))
        .pool_idle_timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
}

fn lan_client(user_agent: &str, ca_pem: &str) -> Result<reqwest::Client> {
    let ca = reqwest::Certificate::from_pem(ca_pem.as_bytes()).map_err(|e| Error::Permanent(format!("Bad LAN certificate: {e}")))?;
    base_client(user_agent)
        .tls_built_in_root_certs(false)
        .add_root_certificate(ca)
        .connect_timeout(Duration::from_secs(5))
        .build()
        .map_err(|e| Error::Permanent(format!("Can't set up the LAN connection: {e}")))
}

/// Percent-encode a query value.
pub fn q(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

/// Decode the first PEM certificate block to raw DER bytes.
fn pem_cert_der(pem: &str) -> Option<Vec<u8>> {
    use base64::Engine as _;
    let begin = pem.find("-----BEGIN CERTIFICATE-----")? + "-----BEGIN CERTIFICATE-----".len();
    let end = pem[begin..].find("-----END CERTIFICATE-----")? + begin;
    let b64: String = pem[begin..end].chars().filter(|c| !c.is_ascii_whitespace()).collect();
    base64::engine::general_purpose::STANDARD.decode(b64).ok()
}

impl Api {
    pub fn new(cfg: ServerConfig, user_agent: &str) -> Result<Api> {
        Url::parse(&cfg.public_url).map_err(|e| Error::Permanent(format!("Bad server address: {e}")))?;
        let public = base_client(user_agent).build().map_err(|e| Error::Permanent(e.to_string()))?;
        let api = Api {
            inner: Arc::new(Inner {
                cfg: RwLock::new(cfg.clone()),
                public: RwLock::new(public),
                lan: RwLock::new(None),
                lan_ok: AtomicBool::new(false),
                lan_failures: AtomicU32::new(0),
                lan_probed: Mutex::new(None),
                user_agent: user_agent.to_string(),
            }),
        };
        api.set_lan(cfg.lan)?;
        Ok(api)
    }

    pub fn config(&self) -> ServerConfig {
        self.inner.cfg.read().unwrap().clone()
    }

    pub fn set_token(&self, token: String) {
        self.inner.cfg.write().unwrap().token = token;
    }

    /// The server's instance id: the LAN address must answer with the same one.
    pub fn set_instance_id(&self, id: Option<String>) {
        self.inner.cfg.write().unwrap().instance_id = id;
    }

    /// Use (or stop using) a LAN address. Takes effect after the next probe.
    pub fn set_lan(&self, lan: Option<LanConfig>) -> Result<()> {
        self.set_lan_pinned(lan, None)
    }

    /// Use (or stop using) a LAN address, optionally verifying the CA's SHA-256 hex digest.
    pub fn set_lan_pinned(&self, lan: Option<LanConfig>, expected_sha256: Option<&str>) -> Result<()> {
        let client = match &lan {
            Some(l) => {
                let parsed = Url::parse(&l.url).map_err(|e| Error::Permanent(e.to_string()))?;
                if parsed.scheme() != "https" {
                    return Err(Error::Permanent("LAN address must use HTTPS".into()));
                }
                if let Some(pin) = expected_sha256.filter(|s| !s.is_empty()) {
                    let der = pem_cert_der(&l.ca_pem).ok_or_else(|| Error::Permanent("Bad LAN certificate PEM".into()))?;
                    let got = sha256_hex(&der);
                    if !got.eq_ignore_ascii_case(pin) {
                        return Err(Error::Permanent("LAN certificate fingerprint mismatch".into()));
                    }
                }
                Some((parsed, lan_client(&self.inner.user_agent, &l.ca_pem)?))
            }
            None => None,
        };
        *self.inner.lan.write().unwrap() = client;
        self.inner.cfg.write().unwrap().lan = lan;
        self.inner.lan_ok.store(false, Ordering::SeqCst);
        *self.inner.lan_probed.lock().unwrap() = None;
        Ok(())
    }

    pub fn via(&self) -> Via {
        if self.inner.lan_ok.load(Ordering::SeqCst) {
            Via::Lan
        } else {
            Via::Internet
        }
    }

    /// Forget the LAN until the next successful probe (e.g. the network changed).
    pub fn lan_down(&self) {
        if self.inner.lan_ok.swap(false, Ordering::SeqCst) {
            tracing::info!("LAN address stopped answering; using the internet address");
        }
        *self.inner.lan_probed.lock().unwrap() = Some(Instant::now());
    }

    /// Probe the LAN address if it's time (or `force`). Returns whether it's in use.
    pub async fn probe_lan(&self, force: bool) -> bool {
        let lan = self.inner.lan.read().unwrap().clone();
        let Some((url, client)) = lan else {
            self.inner.lan_ok.store(false, Ordering::SeqCst);
            return false;
        };
        {
            let mut probed = self.inner.lan_probed.lock().unwrap();
            if !force && probed.map(|t| t.elapsed() < LAN_PROBE_EVERY).unwrap_or(false) {
                return self.inner.lan_ok.load(Ordering::SeqCst);
            }
            *probed = Some(Instant::now());
        }
        let expected = self.inner.cfg.read().unwrap().instance_id.clone();
        let ok = async {
            let res = client.get(url.join("/api/client/info").ok()?).timeout(LAN_PROBE_TIMEOUT).send().await.ok()?;
            if !res.status().is_success() {
                return None;
            }
            let info: serde_json::Value = res.json().await.ok()?;
            let id = info.get("instanceId")?.as_str()?.to_string();
            Some(expected.as_deref() == Some(id.as_str()))
        }
        .await
        .unwrap_or(false);
        let was = self.inner.lan_ok.swap(ok, Ordering::SeqCst);
        if ok {
            self.inner.lan_failures.store(0, Ordering::SeqCst);
        }
        if ok != was {
            tracing::info!(lan = ok, "LAN address {}", if ok { "is reachable: using it" } else { "isn't reachable" });
        }
        ok
    }

    fn pick(&self) -> (Url, reqwest::Client, Via) {
        if self.inner.lan_ok.load(Ordering::SeqCst) {
            let lan_target = { self.inner.lan.read().unwrap().clone() };
        if let Some((url, client)) = lan_target {
                return (url, client, Via::Lan);
            }
        }
        let base = Url::parse(&self.inner.cfg.read().unwrap().public_url).expect("checked when configured");
        (base, self.inner.public.read().unwrap().clone(), Via::Internet)
    }

    fn token(&self) -> String {
        self.inner.cfg.read().unwrap().token.clone()
    }

    /// Send a request (built fresh for each attempt), over the LAN when it's
    /// up; a LAN failure retries once over the internet. Hard connect failures
    /// (or 3 consecutive transient errors) demote LAN until the next probe.
    pub(crate) async fn send(&self, make: impl Fn(&reqwest::Client, Url) -> RequestBuilder, path: &str) -> Result<Response> {
        let (base, client, via) = self.pick();
        let url = base.join(path).map_err(|e| Error::Permanent(e.to_string()))?;
        let res = make(&client, url).bearer_auth(self.token()).send().await;
        match res {
            Err(e) if via == Via::Lan && !e.is_builder() => {
                tracing::debug!("LAN request failed ({e}); retrying over the internet");
                let fails = self.inner.lan_failures.fetch_add(1, Ordering::SeqCst) + 1;
                if e.is_connect() || fails >= 3 {
                    self.lan_down();
                } else {
                    self.inner.lan_ok.store(false, Ordering::SeqCst);
                    *self.inner.lan_probed.lock().unwrap() = Instant::now().checked_sub(Duration::from_secs(52));
                }
                let base = Url::parse(&self.inner.cfg.read().unwrap().public_url).expect("checked when configured");
                let pub_client = self.inner.public.read().unwrap().clone();
                let url = base.join(path).map_err(|e| Error::Permanent(e.to_string()))?;
                Ok(make(&pub_client, url).bearer_auth(self.token()).send().await?)
            }
            Err(e) => Err(e.into()),
            Ok(r) => {
                if via == Via::Lan {
                    self.inner.lan_failures.store(0, Ordering::SeqCst);
                }
                Ok(r)
            }
        }
    }

    pub(crate) async fn json<T: DeserializeOwned>(&self, method: Method, path: &str, body: Option<serde_json::Value>) -> Result<T> {
        let res = self
            .send(
                |c, url| {
                    let r = c.request(method.clone(), url);
                    match &body {
                        Some(b) => r.json(b),
                        None => r,
                    }
                },
                path,
            )
            .await?;
        let res = check(res).await?;
        Ok(res.json::<T>().await?)
    }

    // ── server ───────────────────────────────────────────────────────────────

    pub async fn client_info(&self) -> Result<ClientInfo> {
        self.json(Method::GET, "/api/client/info", None).await
    }

    /// Checks the token still works (401 → SignedOut).
    pub async fn me(&self) -> Result<serde_json::Value> {
        self.json(Method::GET, "/api/devices/me", None).await
    }

    pub async fn update_device(&self, app_version: &str, name: Option<&str>) -> Result<()> {
        let mut body = serde_json::Map::new();
        body.insert("appVersion".into(), json!(app_version));
        if let Some(n) = name {
            body.insert("name".into(), json!(n));
        }
        let _: serde_json::Value = self.json(Method::PATCH, "/api/devices/me", Some(serde_json::Value::Object(body))).await?;
        Ok(())
    }

    pub async fn network_test(&self, use_lan: bool) -> Result<NetworkTestReport> {
        // Refresh client info so we always inspect current LAN status from the server.
        let mut lan_configured = self.inner.lan.read().unwrap().is_some();
        let mut lan_url: Option<String> = self.inner.cfg.read().unwrap().lan.as_ref().map(|l| l.url.clone());
        if let Ok(info) = self.client_info().await {
            if !info.instance_id.is_empty() {
                self.set_instance_id(Some(info.instance_id));
            }
            if let Some(l) = info.lan {
                lan_configured = true;
                lan_url = Some(l.url.clone());
                if use_lan {
                    let _ = self.set_lan(Some(LanConfig { url: l.url, ca_pem: l.ca_pem }));
                }
            } else {
                lan_configured = false;
                lan_url = None;
            }
        }

        let token = self.token();
        let expected_id = self.inner.cfg.read().unwrap().instance_id.clone();
        let mut lan_reachable = false;
        let mut lan_latency_ms: Option<u64> = None;
        let mut lan_error: Option<String> = None;

        let lan_target = if use_lan { self.inner.lan.read().unwrap().clone() } else { None };
        if let Some((url, client)) = lan_target {
            let t0 = Instant::now();
            match client.get(url.join("/api/client/info").map_err(|e| Error::Permanent(e.to_string()))?).timeout(LAN_PROBE_TIMEOUT).send().await {
                Ok(res) if res.status().is_success() => {
                    let info_val: serde_json::Value = res.json().await.unwrap_or_default();
                    let matches_id = expected_id.as_deref() == info_val.get("instanceId").and_then(|v| v.as_str());
                    if matches_id {
                        let ping_res = client
                            .get(url.join("/api/network/ping").map_err(|e| Error::Permanent(e.to_string()))?)
                            .bearer_auth(&token)
                            .timeout(LAN_PROBE_TIMEOUT)
                            .send()
                            .await;
                        match ping_res {
                            Ok(pr) if pr.status().is_success() => {
                                lan_latency_ms = Some(t0.elapsed().as_millis().max(1) as u64);
                                lan_reachable = true;
                                self.inner.lan_ok.store(true, Ordering::SeqCst);
                                self.inner.lan_failures.store(0, Ordering::SeqCst);
                            }
                            Ok(pr) => lan_error = Some(format!("LAN server answered HTTP {}", pr.status().as_u16())),
                            Err(e) => lan_error = Some(describe_lan_err(&e)),
                        }
                    } else {
                        lan_error = Some("A different Loom server answered at the LAN address.".into());
                    }
                }
                Ok(res) => lan_error = Some(format!("LAN address returned HTTP {}", res.status().as_u16())),
                Err(e) => lan_error = Some(describe_lan_err(&e)),
            }
        } else if lan_configured {
            lan_error = Some("Home network connection is turned off in Settings.".into());
        } else {
            lan_error = Some("Direct LAN access is not enabled on the server (run scripts/lan.sh enable on the server).".into());
        }

        // Measure Internet baseline latency.
        let pub_url_str = { self.inner.cfg.read().unwrap().public_url.clone() };
        let pub_base = Url::parse(&pub_url_str).map_err(|e| Error::Permanent(e.to_string()))?;
        let pub_client = { self.inner.public.read().unwrap().clone() };
        let mut internet_latency_ms: Option<u64> = None;
        let t_pub = Instant::now();
        if let Ok(r) = pub_client
            .get(pub_base.join("/api/network/ping").map_err(|e| Error::Permanent(e.to_string()))?)
            .bearer_auth(&token)
            .timeout(Duration::from_secs(10))
            .send()
            .await
        {
            if r.status().is_success() {
                internet_latency_ms = Some(t_pub.elapsed().as_millis().max(1) as u64);
            }
        }

        // Pick active target for throughput test (LAN when reachable, else Internet).
        let (bench_base, bench_client, route) = if lan_reachable {
            let (u, c) = { self.inner.lan.read().unwrap().clone() }.unwrap();
            (u, c, "lan".to_string())
        } else {
            (pub_base, pub_client, "internet".to_string())
        };

        let test_bytes: usize = 8 * 1024 * 1024;
        let dl_url = bench_base.join(&format!("/api/network/speedtest?bytes={test_bytes}")).map_err(|e| Error::Permanent(e.to_string()))?;
        let t_dl = Instant::now();
        let dl_res = check(bench_client.get(dl_url).bearer_auth(&token).timeout(Duration::from_secs(60)).send().await?).await?;
        let dl_data = dl_res.bytes().await?;
        let dl_secs = t_dl.elapsed().as_secs_f64().max(0.005);
        let dl_bps = dl_data.len() as f64 / dl_secs;
        let download_mbps = (dl_bps * 8.0) / 1_000_000.0;

        let mut payload = vec![0u8; test_bytes];
        let mut x: u32 = 0x1357_9bdf;
        let mut i = 0;
        while i + 4 <= payload.len() {
            x = x.wrapping_mul(0x85eb_ca6b) ^ (x >> 15);
            payload[i..i + 4].copy_from_slice(&x.to_le_bytes());
            i += 4;
        }
        let ul_url = bench_base.join("/api/network/speedtest").map_err(|e| Error::Permanent(e.to_string()))?;
        let t_ul = Instant::now();
        let _ = check(
            bench_client
                .post(ul_url)
                .bearer_auth(&token)
                .header("content-type", "application/octet-stream")
                .timeout(Duration::from_secs(60))
                .body(payload)
                .send()
                .await?,
        )
        .await?;
        let ul_secs = t_ul.elapsed().as_secs_f64().max(0.005);
        let ul_bps = test_bytes as f64 / ul_secs;
        let upload_mbps = (ul_bps * 8.0) / 1_000_000.0;

        Ok(NetworkTestReport {
            route,
            lan_configured,
            lan_reachable,
            lan_url,
            lan_latency_ms,
            lan_error,
            internet_latency_ms,
            download_mbps: (download_mbps * 100.0).round() / 100.0,
            download_bps: dl_bps.round() as u64,
            upload_mbps: (upload_mbps * 100.0).round() / 100.0,
            upload_bps: ul_bps.round() as u64,
        })
    }

    /// A one-time path that signs the app's web view in.
    pub async fn web_login(&self) -> Result<String> {
        let v: serde_json::Value = self.json(Method::POST, "/api/devices/web-login", Some(json!({}))).await?;
        v.get("path").and_then(|p| p.as_str()).map(String::from).ok_or_else(|| Error::Permanent("Unexpected answer".into()))
    }

    pub async fn sign_out(&self) -> Result<()> {
        let _: serde_json::Value = self.json(Method::DELETE, "/api/devices/me", None).await?;
        Ok(())
    }

    // ── folders ──────────────────────────────────────────────────────────────

    pub async fn list(&self, path: &str) -> Result<Listing> {
        self.json(Method::GET, &format!("/api/files?path={}", q(path)), None).await
    }

    pub async fn mkdir(&self, parent: &str, name: &str) -> Result<()> {
        let res = self.send(|c, url| c.post(url).json(&json!({ "parentPath": parent, "name": name })), "/api/fs/mkdir").await?;
        if res.status() == StatusCode::CONFLICT {
            return Ok(()); // already there
        }
        check(res).await?;
        Ok(())
    }

    /// Create or reuse an existing folder without generating `(1)` duplicates.
    pub async fn mkdir_reuse(&self, parent: &str, name: &str, batch_id: Option<&str>) -> Result<()> {
        let mut body = serde_json::Map::new();
        body.insert("parentPath".into(), json!(parent));
        body.insert("name".into(), json!(name));
        body.insert("ifExists".into(), json!("reuse"));
        if let Some(b) = batch_id {
            body.insert("batchId".into(), json!(b));
        }
        let body = serde_json::Value::Object(body);
        let res = self.send(|c, url| c.post(url).json(&body), "/api/fs/mkdir").await?;
        if res.status() == StatusCode::CONFLICT {
            return Err(Error::Permanent(format!("\"{name}\" already exists as a file")));
        }
        check(res).await?;
        Ok(())
    }

    /// Which of these files (paths relative to dest_dir) already exist.
    pub async fn conflicts(&self, dest_dir: &str, files: &[(String, u64, i64)]) -> Result<Vec<ConflictInfo>> {
        let mut out = Vec::new();
        for batch in files.chunks(5000) {
            let body = json!({
                "op": "upload",
                "destDir": dest_dir,
                "files": batch.iter().map(|(p, s, m)| json!({ "path": p, "size": s, "lastModified": m })).collect::<Vec<_>>(),
            });
            #[derive(Deserialize)]
            struct R {
                conflicts: Vec<ConflictInfo>,
            }
            let r: R = self.json(Method::POST, "/api/fs/conflicts", Some(body)).await?;
            out.extend(r.conflicts);
        }
        Ok(out)
    }

    // ── uploads ──────────────────────────────────────────────────────────────

    #[allow(clippy::too_many_arguments)]
    pub async fn create_session(
        &self,
        dest_dir: &str,
        relative_path: &str,
        size: u64,
        last_modified: i64,
        client_ref: &str,
        batch_id: Option<&str>,
        chunk_size: u64,
    ) -> Result<Session> {
        let mut body = serde_json::Map::new();
        body.insert("destDir".into(), json!(dest_dir));
        body.insert("relativePath".into(), json!(relative_path));
        body.insert("size".into(), json!(size));
        body.insert("lastModified".into(), json!(last_modified));
        body.insert("mode".into(), json!("chunks"));
        body.insert("clientRef".into(), json!(client_ref));
        body.insert("chunkSize".into(), json!(chunk_size));
        if let Some(b) = batch_id {
            body.insert("batchId".into(), json!(b));
        }
        self.json(Method::POST, "/api/upload/sessions", Some(serde_json::Value::Object(body))).await
    }

    pub async fn wipe_batch(&self, batch_id: Option<&str>, session_ids: &[String]) -> Result<WipeOutcome> {
        let body = json!({
            "batchId": batch_id,
            "sessionIds": session_ids,
        });
        self.json(Method::POST, "/api/upload/wipe", Some(body)).await
    }

    pub async fn get_session(&self, id: &str) -> Result<Session> {
        let res = self.send(|c, url| c.get(url), &format!("/api/upload/sessions/{id}")).await?;
        if res.status() == StatusCode::NOT_FOUND {
            return Err(Error::SessionGone);
        }
        Ok(check(res).await?.json().await?)
    }

    pub async fn delete_session(&self, id: &str) -> Result<()> {
        let res = self.send(|c, url| c.delete(url), &format!("/api/upload/sessions/{id}")).await?;
        if res.status() == StatusCode::NOT_FOUND {
            return Ok(());
        }
        check(res).await?;
        Ok(())
    }

    /// Send chunk `index`. `body` streams it (lets the caller count progress and limit speed).
    pub async fn put_chunk(
        &self,
        id: &str,
        index: u64,
        len: u64,
        sha256_hex: &str,
        make_body: impl Fn() -> reqwest::Body,
    ) -> Result<ChunkOutcome> {
        let path = format!("/api/upload/sessions/{id}?chunk={index}");
        let res = self
            .send(
                |c, url| {
                    c.put(url)
                        .header("content-type", "application/octet-stream")
                        .header("content-length", len)
                        .header("x-chunk-sha256", sha256_hex)
                        .timeout(Duration::from_secs(600))
                        .body(make_body())
                },
                &path,
            )
            .await?;
        let status = res.status();
        if status.is_success() {
            return Ok(ChunkOutcome::Stored);
        }
        let body: serde_json::Value = res.json().await.unwrap_or_default();
        match status.as_u16() {
            409 if body.get("windowEnd").is_some() => Ok(ChunkOutcome::TooFarAhead),
            409 if body.get("retry").is_some() => Ok(ChunkOutcome::Busy),
            409 if body.get("result").is_some() => Ok(ChunkOutcome::Stored), // already finished
            422 => Ok(ChunkOutcome::Corrupt),
            429 => Ok(ChunkOutcome::Busy),
            404 => Err(Error::SessionGone),
            _ => Err(classify(status, &body)),
        }
    }

    /// Finish an upload whose chunks have all arrived. Repeating it is safe.
    pub async fn complete(&self, id: &str, conflict: &str) -> Result<std::result::Result<Finished, Vec<u64>>> {
        let res = self
            .send(|c, url| c.post(url).json(&json!({})), &format!("/api/upload/sessions/{id}/complete?conflict={}", q(conflict)))
            .await?;
        let status = res.status();
        let body: serde_json::Value = res.json().await.unwrap_or_default();
        if status.is_success() {
            return serde_json::from_value(body).map(Ok).map_err(|e| Error::Permanent(format!("Unexpected answer: {e}")));
        }
        match status.as_u16() {
            404 => Err(Error::SessionGone),
            409 if body.get("missing").is_some() => {
                let missing = body["missing"].as_array().map(|a| a.iter().filter_map(|v| v.as_u64()).collect()).unwrap_or_default();
                Ok(Err(missing))
            }
            409 => Err(Error::Transient("The upload is being finished".into())),
            _ => Err(classify(status, &body)),
        }
    }

    // ── downloads ────────────────────────────────────────────────────────────

    /// Convert a local path or `gdrive://<accountId>/<fileId>[?exportMime=...]` into a download endpoint path.
    pub fn download_endpoint(path: &str) -> Result<String> {
        if let Some(rest) = path.strip_prefix("gdrive://") {
            let (base, qs) = match rest.split_once('?') {
                Some((b, qstr)) => (b, Some(qstr)),
                None => (rest, None),
            };
            let (acc, fid) = base.split_once('/').ok_or_else(|| Error::Permanent("Invalid Google Drive download path".into()))?;
            let valid_id = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
            if !valid_id(acc) || !valid_id(fid) {
                return Err(Error::Permanent("Invalid Google Drive download path".into()));
            }
            let mut ep = format!("/api/gdrive/accounts/{acc}/files/{fid}/serve?download=1");
            if let Some(raw_q) = qs {
                for pair in raw_q.split('&') {
                    if let Some((k, v)) = pair.split_once('=') {
                        if k == "exportMime" && !v.is_empty() {
                            let decoded = crate::download::pct_decode_utf8(v).unwrap_or_else(|| v.to_string());
                            let enc = q(&decoded).replace('+', "%20");
                            ep.push_str(&format!("&exportMime={enc}"));
                        }
                    }
                }
            }
            return Ok(ep);
        }
        Ok(format!("/api/files/serve?path={}&download=1", q(path)))
    }

    /// GET a file from `offset` on (Range + If-Range when resuming).
    pub async fn download(&self, path: &str, offset: u64, etag: Option<&str>) -> Result<Response> {
        let p = Self::download_endpoint(path)?;
        let res = self
            .send(
                |c, url| {
                    let mut r = c.get(url).timeout(Duration::from_secs(24 * 3600));
                    if offset > 0 {
                        r = r.header("range", format!("bytes={offset}-"));
                        if let Some(e) = etag {
                            r = r.header("if-range", e);
                        }
                    }
                    r
                },
                &p,
            )
            .await?;
        let s = res.status();
        if s.is_success() || s == StatusCode::RANGE_NOT_SATISFIABLE {
            return Ok(res);
        }
        let body: serde_json::Value = res.json().await.unwrap_or_default();
        if s == StatusCode::NOT_FOUND {
            return Err(Error::Permanent("The file is no longer in Loom".into()));
        }
        Err(classify(s, &body))
    }

    /// Resolve a serialized ZIP download spec (`{"entries":[...],"name":"..."}`) into
    /// `(endpoint, json_body)` for either `/api/download/zip` or `/api/gdrive/accounts/:id/download/zip`.
    pub fn download_zip_request(spec: &str) -> Result<(String, serde_json::Value)> {
        #[derive(serde::Deserialize)]
        struct ZipSpec {
            entries: Vec<crate::model::RemoteEntry>,
            name: String,
        }
        let parsed: ZipSpec = serde_json::from_str(spec).map_err(|_| Error::Permanent("Invalid ZIP download request".into()))?;
        if parsed.entries.is_empty() {
            return Err(Error::Permanent("No items selected for ZIP download".into()));
        }
        let valid_id = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
        let any_gdrive = parsed.entries.iter().any(|e| e.path.starts_with("gdrive://"));
        if any_gdrive {
            let mut account_id: Option<String> = None;
            let mut file_ids = Vec::with_capacity(parsed.entries.len());
            for e in &parsed.entries {
                let rest = e.path.strip_prefix("gdrive://").ok_or_else(|| {
                    Error::Permanent("Cannot mix Google Drive and local files in one ZIP".into())
                })?;
                let base = rest.split_once('?').map(|(b, _)| b).unwrap_or(rest);
                let (acc, fid) = base
                    .split_once('/')
                    .ok_or_else(|| Error::Permanent("Invalid Google Drive ZIP entry".into()))?;
                if !valid_id(acc) || !valid_id(fid) {
                    return Err(Error::Permanent("Invalid Google Drive ZIP entry".into()));
                }
                match &account_id {
                    Some(prev) if prev != acc => {
                        return Err(Error::Permanent("All items in a Google Drive ZIP must be from the same account".into()));
                    }
                    None => account_id = Some(acc.to_string()),
                    _ => {}
                }
                file_ids.push(fid.to_string());
            }
            let acc = account_id.ok_or_else(|| Error::Permanent("Missing Google Drive account ID".into()))?;
            let ep = format!("/api/gdrive/accounts/{acc}/download/zip");
            return Ok((ep, serde_json::json!({ "fileIds": file_ids, "name": parsed.name })));
        }
        let paths: Vec<String> = parsed.entries.into_iter().map(|e| e.path).collect();
        Ok(("/api/download/zip".to_string(), serde_json::json!({ "paths": paths })))
    }

    /// POST a streaming ZIP request (local or Google Drive).
    pub async fn download_zip(&self, spec: &str) -> Result<Response> {
        let (ep, payload) = Self::download_zip_request(spec)?;
        let res = self
            .send(|c, url| c.post(url).timeout(Duration::from_secs(24 * 3600)).json(&payload), &ep)
            .await?;
        let s = res.status();
        if s.is_success() {
            return Ok(res);
        }
        let body: serde_json::Value = res.json().await.unwrap_or_default();
        Err(classify(s, &body))
    }
}

/// Turn a non-success answer into an error the engine knows how to handle.
pub(crate) fn classify(status: StatusCode, body: &serde_json::Value) -> Error {
    let msg = body.get("error").and_then(|e| e.as_str()).map(String::from);
    match status.as_u16() {
        401 => Error::SignedOut,
        507 => {
            let is_quota = body.get("quotaExceeded").and_then(|v| v.as_bool()) == Some(true)
                || msg.as_deref().map(|m| m.to_ascii_lowercase().contains("quota")).unwrap_or(false);
            if is_quota {
                Error::QuotaExceeded(msg.unwrap_or_else(|| "Storage quota exceeded".into()))
            } else {
                Error::DiskFull
            }
        }
        408 | 425 | 429 => Error::Transient(msg.unwrap_or_else(|| "Loom is busy".into())),
        500..=599 => Error::Transient(msg.unwrap_or_else(|| format!("Loom isn't answering properly ({status})"))),
        _ => Error::Permanent(format!("{} {}", status.as_u16(), msg.unwrap_or_else(|| status.canonical_reason().unwrap_or("error").to_string()))),
    }
}

async fn check(res: Response) -> Result<Response> {
    let status = res.status();
    if status.is_success() {
        return Ok(res);
    }
    let body: serde_json::Value = res.json().await.unwrap_or_default();
    Err(classify(status, &body))
}

/// SHA-256 of a chunk, hex.
pub fn sha256_hex(data: &[u8]) -> String {
    use sha2::Digest;
    hex::encode(sha2::Sha256::digest(data))
}

/// Make a request body that streams `data` in small pieces, calling `on_piece`
/// (progress + speed limit) before each.
pub fn piece_stream<F, Fut>(data: Bytes, piece: usize, on_piece: F) -> reqwest::Body
where
    F: Fn(usize) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let on_piece = Arc::new(on_piece);
    let pieces: Vec<Bytes> = (0..data.len()).step_by(piece.max(1)).map(|o| data.slice(o..(o + piece).min(data.len()))).collect();
    let stream = futures_util::stream::iter(pieces).then(move |p| {
        let f = on_piece.clone();
        async move {
            f(p.len()).await;
            Ok::<Bytes, std::io::Error>(p)
        }
    });
    reqwest::Body::wrap_stream(stream)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn download_endpoint_handles_local_and_gdrive() {
        assert_eq!(
            Api::download_endpoint("Photos/a b.jpg").unwrap(),
            "/api/files/serve?path=Photos%2Fa+b.jpg&download=1"
        );
        assert_eq!(
            Api::download_endpoint("gdrive://acc_1/file_2").unwrap(),
            "/api/gdrive/accounts/acc_1/files/file_2/serve?download=1"
        );
        assert_eq!(
            Api::download_endpoint("gdrive://acc_1/doc_3?exportMime=application%2Fpdf").unwrap(),
            "/api/gdrive/accounts/acc_1/files/doc_3/serve?download=1&exportMime=application%2Fpdf"
        );
        assert_eq!(
            Api::download_endpoint("gdrive://acc_1/doc_3?exportMime=application/pdf&x=1").unwrap(),
            "/api/gdrive/accounts/acc_1/files/doc_3/serve?download=1&exportMime=application%2Fpdf"
        );
        assert_eq!(
            Api::download_endpoint("gdrive://acc_1/doc_4?exportMime=application/vnd.custom+xml").unwrap(),
            "/api/gdrive/accounts/acc_1/files/doc_4/serve?download=1&exportMime=application%2Fvnd.custom%2Bxml"
        );
        assert!(Api::download_endpoint("gdrive://badonly").is_err());
        assert!(Api::download_endpoint("gdrive://../admin/files").is_err());
        assert!(Api::download_endpoint("gdrive://acc_1/a/b").is_err());
    }

    #[test]
    fn download_zip_request_routes_local_and_gdrive() {
        let gdrive = r#"{"entries":[{"path":"gdrive://acc_1/fld_1","name":"Videos","is_dir":true},{"path":"gdrive://acc_1/file_2","name":"clip.mp4","is_dir":false}],"name":"Videos.zip"}"#;
        let (ep, body) = Api::download_zip_request(gdrive).unwrap();
        assert_eq!(ep, "/api/gdrive/accounts/acc_1/download/zip");
        assert_eq!(body["fileIds"], serde_json::json!(["fld_1", "file_2"]));
        assert_eq!(body["name"], serde_json::json!("Videos.zip"));

        let local = r#"{"entries":[{"path":"Photos/Trip","name":"Trip","is_dir":true}],"name":"Trip.zip"}"#;
        let (ep, body) = Api::download_zip_request(local).unwrap();
        assert_eq!(ep, "/api/download/zip");
        assert_eq!(body["paths"], serde_json::json!(["Photos/Trip"]));

        let mixed = r#"{"entries":[{"path":"gdrive://acc_1/f1","name":"a","is_dir":false},{"path":"Photos/b.jpg","name":"b","is_dir":false}],"name":"x.zip"}"#;
        assert!(Api::download_zip_request(mixed).is_err());

        let diff_acc = r#"{"entries":[{"path":"gdrive://acc_1/f1","name":"a","is_dir":false},{"path":"gdrive://acc_2/f2","name":"b","is_dir":false}],"name":"x.zip"}"#;
        assert!(Api::download_zip_request(diff_acc).is_err());
    }

    #[test]
    fn set_lan_enforces_https_and_ca_pin() {
        let api = Api::new(
            ServerConfig { public_url: "https://loom.example.com".into(), token: "t".into(), instance_id: None, lan: None },
            "LoomTest/1.0",
        )
        .unwrap();
        assert!(api.set_lan(Some(LanConfig { url: "http://192.168.1.5:8443".into(), ca_pem: "invalid".into() })).is_err());
        let cert = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
        let pem = cert.cert.pem();
        let der_hash = sha256_hex(cert.cert.der());
        assert_eq!(pem_cert_der(&pem).as_deref(), Some(cert.cert.der().as_ref()));
        assert!(api
            .set_lan_pinned(
                Some(LanConfig { url: "https://192.168.1.5:8443".into(), ca_pem: pem.clone() }),
                Some("0000000000000000000000000000000000000000000000000000000000000000")
            )
            .is_err());
        assert!(api
            .set_lan_pinned(Some(LanConfig { url: "https://192.168.1.5:8443".into(), ca_pem: pem }), Some(&der_hash))
            .is_ok());
    }
}

