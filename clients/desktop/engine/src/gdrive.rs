//! Resumable Google Drive transfers routed through Loom's proxy endpoints.
//!
//! - Uses `gdrive://<accountId>/<folderId>` encoded in `remote_dir`, keeping
//!   existing SQLite `transfers.db` files 100% backwards-compatible.
//! - Zero visible temporary files on Google Drive (Google holds uncommitted
//!   chunks invisibly behind Loom's encrypted session URI).
//! - Exact `308` byte-offset resume across pause/network drops/restarts.
//! - Strict source-file drift checks (`size + mtime_ms`): missing/renamed fails
//!   clearly; modified aborts Google's old buffer (`DELETE`) and restarts cleanly.

use std::io::{Read, Seek, SeekFrom};
use std::time::Duration;

use bytes::Bytes;
use reqwest::Method;
use serde::Deserialize;

use crate::api::Api;
use crate::error::{Error, Result};
use crate::meter::{Limiter, Meter};
use crate::store::{Item, Store};
use crate::upload::tokio_util_lite::CancelFlag;

const MIN_ALIGNED_CHUNK: u64 = 256 * 1024;
const DEFAULT_CHUNK: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DriveTarget {
    pub account_id: String,
    pub folder_id: String,
}

impl DriveTarget {
    pub fn to_uri(&self) -> String {
        format!("gdrive://{}/{}", self.account_id, self.folder_id)
    }

    pub fn parse(remote_dir: &str) -> Option<Self> {
        let rest = remote_dir.strip_prefix("gdrive://")?.trim_matches('/');
        if rest.is_empty() {
            return None;
        }
        let (account_id, folder_id) = match rest.split_once('/') {
            Some((a, f)) => (a, if f.is_empty() { "root" } else { f }),
            None => (rest, "root"),
        };
        if !is_safe_id(account_id) || !is_safe_id(folder_id) {
            return None;
        }
        Some(Self {
            account_id: account_id.to_string(),
            folder_id: folder_id.to_string(),
        })
    }
}

fn is_safe_id(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && s.len() <= 128
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.')
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveSessionInit {
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub chunk_size: u64,
    #[serde(default)]
    pub received: u64,
    #[serde(default)]
    pub skipped: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveSessionStatus {
    pub status: String,
    #[serde(default)]
    pub received: u64,
    #[serde(default)]
    pub chunk_size: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveChunkResult {
    #[serde(default)]
    pub done: bool,
    #[serde(default)]
    pub received: u64,
}

pub struct DriveInitParams<'a> {
    pub name: &'a str,
    pub size: u64,
    pub last_modified: i64,
    pub conflict: &'a str,
    pub batch_id: Option<&'a str>,
    pub encrypt: bool,
}

impl Api {
    pub async fn gdrive_init_upload(
        &self,
        target: &DriveTarget,
        params: &DriveInitParams<'_>,
    ) -> Result<DriveSessionInit> {
        let mut body = serde_json::json!({
            "parentId": target.folder_id,
            "name": params.name,
            "size": params.size,
            "lastModified": params.last_modified,
            "conflictAction": params.conflict,
            "encrypt": params.encrypt,
        });
        if let Some(bid) = params.batch_id {
            body["batchId"] = serde_json::json!(bid);
        }
        self.json(
            Method::POST,
            &format!("/api/gdrive/accounts/{}/upload/sessions", target.account_id),
            Some(body),
        )
        .await
    }

    pub async fn gdrive_session_offset(&self, account_id: &str, session_id: &str) -> Result<DriveSessionStatus> {
        self.json(
            Method::GET,
            &format!("/api/gdrive/accounts/{account_id}/upload/sessions/{session_id}"),
            None,
        )
        .await
    }

    pub async fn gdrive_put_chunk(&self, account_id: &str, session_id: &str, offset: u64, data: Bytes) -> Result<DriveChunkResult> {
        let path = format!("/api/gdrive/accounts/{account_id}/upload/sessions/{session_id}?offset={offset}");
        let res = self
            .send(
                |c, base| {
                    let mut u = base;
                    u.set_path(&format!("/api/gdrive/accounts/{account_id}/upload/sessions/{session_id}"));
                    u.set_query(Some(&format!("offset={offset}")));
                    c.put(u)
                        .header("Content-Type", "application/octet-stream")
                        .body(data.clone())
                },
                &path,
            )
            .await?;
        let status = res.status();
        if !status.is_success() {
            let body = res.json::<serde_json::Value>().await.unwrap_or_default();
            return Err(crate::api::classify(status, &body));
        }
        res.json::<DriveChunkResult>().await.map_err(|e| Error::Transient(e.to_string()))
    }

    pub async fn gdrive_abort_session(&self, account_id: &str, session_id: &str) {
        let _: Result<serde_json::Value> = self
            .json(
                Method::DELETE,
                &format!("/api/gdrive/accounts/{account_id}/upload/sessions/{session_id}"),
                None,
            )
            .await;
    }

    pub async fn gdrive_wipe_batch(&self, account_id: &str, batch_id: &str) -> Result<serde_json::Value> {
        self.json(
            Method::POST,
            &format!("/api/gdrive/accounts/{account_id}/upload/wipe"),
            Some(serde_json::json!({ "batchId": batch_id })),
        )
        .await
    }

    pub async fn gdrive_mkdir_reuse(&self, target: &DriveTarget, name: &str, batch_id: Option<&str>) -> Result<String> {
        let mut body = serde_json::json!({
            "parentId": target.folder_id,
            "name": name,
            "ifExists": "reuse",
        });
        if let Some(bid) = batch_id {
            body["batchId"] = serde_json::json!(bid);
        }
        let v: serde_json::Value = self
            .json(
                Method::POST,
                &format!("/api/gdrive/accounts/{}/folders", target.account_id),
                Some(body),
            )
            .await?;
        v.get("folder")
            .and_then(|f| f.get("id"))
            .and_then(|i| i.as_str())
            .map(String::from)
            .ok_or_else(|| Error::Permanent("Drive folder response missing id".into()))
    }
}

fn stat_local(path: &str) -> Result<(u64, i64)> {
    let meta = std::fs::metadata(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => Error::Permanent("The file was moved, renamed, or deleted".into()),
        std::io::ErrorKind::PermissionDenied => Error::Permanent("Windows didn't allow reading this file".into()),
        _ => Error::Io(e),
    })?;
    if !meta.is_file() {
        return Err(Error::Permanent("This isn't a file anymore".into()));
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Ok((meta.len(), mtime))
}

fn read_slice(path: &str, offset: u64, len: usize) -> Result<Bytes> {
    let mut f = std::fs::File::open(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => Error::Permanent("The file was moved, renamed, or deleted".into()),
        std::io::ErrorKind::PermissionDenied => Error::Permanent("Windows didn't allow reading this file".into()),
        _ => Error::Io(e),
    })?;
    f.seek(SeekFrom::Start(offset))?;
    let mut buf = vec![0u8; len];
    f.read_exact(&mut buf).map_err(|e| {
        if e.kind() == std::io::ErrorKind::UnexpectedEof {
            Error::Permanent("Source file changed while uploading".into())
        } else {
            Error::Io(e)
        }
    })?;
    Ok(Bytes::from(buf))
}

pub struct DriveUploadOpts<'a> {
    pub batch_id: Option<&'a str>,
    pub encrypt: bool,
    pub cancel: &'a CancelFlag,
    pub limiter: &'a Limiter,
    pub meter: &'a Meter,
}

/// Upload one queued item directly to a Google Drive folder via Loom's resumable proxy.
pub async fn upload_gdrive_item(
    api: &Api,
    store: &Store,
    target: &DriveTarget,
    start: &Item,
    opts: &DriveUploadOpts<'_>,
    on_progress: impl Fn(u64),
) -> Result<String> {
    let conflict = match start.conflict.as_deref().unwrap_or(start.policy.as_str()) {
        "replace" => "replace",
        "skip" => "skip",
        _ => "keep",
    };
    let mut size = start.size.max(0) as u64;
    let mut mtime_ms = start.mtime_ms;
    let mut session_id = start.session_id.clone();

    loop {
        if opts.cancel.is_cancelled() {
            return Err(Error::Transient("Cancelled".into()));
        }
        let (cur_size, cur_mtime) = match stat_local(&start.local_path) {
            Ok(meta) => meta,
            Err(e) => {
                if let Some(sid) = session_id.take() {
                    api.gdrive_abort_session(&target.account_id, &sid).await;
                    let _ = store.set_session(start.id, None);
                }
                return Err(e);
            }
        };
        if cur_size != size || cur_mtime != mtime_ms {
            if let Some(sid) = session_id.take() {
                api.gdrive_abort_session(&target.account_id, &sid).await;
            }
            let _ = store.set_session(start.id, None);
            let _ = store.set_source(start.id, cur_size as i64, cur_mtime);
            size = cur_size;
            mtime_ms = cur_mtime;
            on_progress(0);
            continue;
        }

        let name = start.remote_path.rsplit('/').next().unwrap_or(&start.remote_path);
        let (sid, chunk_size, mut offset) = match session_id.clone() {
            None => {
                let init = api
                    .gdrive_init_upload(
                        target,
                        &DriveInitParams {
                            name,
                            size,
                            last_modified: mtime_ms,
                            conflict,
                            batch_id: opts.batch_id,
                            encrypt: opts.encrypt,
                        },
                    )
                    .await?;
                if init.skipped {
                    return Ok(start.remote_path.clone());
                }
                let _ = store.set_session(start.id, Some(&init.session_id));
                let cs = init.chunk_size.max(MIN_ALIGNED_CHUNK);
                (init.session_id, cs, init.received)
            }
            Some(existing) => match api.gdrive_session_offset(&target.account_id, &existing).await {
                Ok(st) if st.status == "COMPLETED" => {
                    on_progress(size);
                    return Ok(start.remote_path.clone());
                }
                Ok(st) if st.status == "ACTIVE" => {
                    on_progress(st.received);
                    let cs = if st.chunk_size >= MIN_ALIGNED_CHUNK { st.chunk_size } else { DEFAULT_CHUNK };
                    (existing, cs, st.received)
                }
                Ok(_) => {
                    // Explicitly CANCELLED or FAILED on server — start fresh session.
                    session_id = None;
                    let _ = store.set_session(start.id, None);
                    continue;
                }
                Err(Error::Permanent(msg)) if msg.contains("404") || msg.contains("410") => {
                    session_id = None;
                    let _ = store.set_session(start.id, None);
                    continue;
                }
                Err(e) => {
                    // Preserve session_id across transient network/5xx errors so we resume cleanly.
                    return Err(e);
                }
            },
        };

        if size == 0 {
            let r = api.gdrive_put_chunk(&target.account_id, &sid, 0, Bytes::new()).await?;
            if r.done {
                on_progress(0);
                return Ok(start.remote_path.clone());
            }
        } else {
            let mut offset_resets = 0u32;
            while offset < size {
                if opts.cancel.is_cancelled() {
                    return Err(Error::Transient("Cancelled".into()));
                }
                let take = (size - offset).min(chunk_size) as usize;
                let path = start.local_path.clone();
                let data = match tokio::task::spawn_blocking(move || read_slice(&path, offset, take))
                    .await
                    .map_err(|e| Error::Transient(e.to_string()))
                    .and_then(|r| r)
                {
                    Ok(buf) => buf,
                    Err(e) => {
                        api.gdrive_abort_session(&target.account_id, &sid).await;
                        let _ = store.set_session(start.id, None);
                        return Err(e);
                    }
                };
                let mut sent = false;
                for attempt in 0..5u32 {
                    opts.limiter.take(take).await;
                    match api.gdrive_put_chunk(&target.account_id, &sid, offset, data.clone()).await {
                        Ok(r) => {
                            let prev = offset;
                            offset = if r.done { size } else { r.received };
                            opts.meter.moved(start.batch_id, offset.saturating_sub(prev));
                            on_progress(offset);
                            sent = true;
                            offset_resets = 0;
                            break;
                        }
                        Err(e) => {
                            if opts.cancel.is_cancelled() {
                                return Err(Error::Transient("Cancelled".into()));
                            }
                            if matches!(e, Error::Permanent(_) | Error::SignedOut) || attempt == 4 {
                                if matches!(e, Error::Permanent(_)) {
                                    api.gdrive_abort_session(&target.account_id, &sid).await;
                                    let _ = store.set_session(start.id, None);
                                }
                                return Err(e);
                            }
                            tokio::time::sleep(Duration::from_millis(700u64 << attempt)).await;
                            if let Ok(st) = api.gdrive_session_offset(&target.account_id, &sid).await {
                                if st.status == "COMPLETED" {
                                    on_progress(size);
                                    return Ok(start.remote_path.clone());
                                }
                                if st.received >= offset + take as u64 {
                                    let prev = offset;
                                    offset = st.received.min(size);
                                    opts.meter.moved(start.batch_id, offset.saturating_sub(prev));
                                    on_progress(offset);
                                    sent = true;
                                    offset_resets = 0;
                                    break;
                                }
                                if st.received != offset {
                                    offset_resets += 1;
                                    if offset_resets > 8 {
                                        return Err(Error::Transient("Upload server kept resetting offset".into()));
                                    }
                                    let prev = offset;
                                    offset = st.received.min(size);
                                    if offset > prev {
                                        opts.meter.moved(start.batch_id, offset - prev);
                                    }
                                    on_progress(offset);
                                    sent = true;
                                    break;
                                }
                            }
                        }
                    }
                }
                if !sent {
                    return Err(Error::Transient("Upload retry limit exceeded".into()));
                }
            }
        }
        return Ok(start.remote_path.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_and_rejects_invalid_drive_targets() {
        let t = DriveTarget::parse("gdrive://acc_123/folder-abc").unwrap();
        assert_eq!(t.account_id, "acc_123");
        assert_eq!(t.folder_id, "folder-abc");
        assert_eq!(t.to_uri(), "gdrive://acc_123/folder-abc");

        let root = DriveTarget::parse("gdrive://acc_123").unwrap();
        assert_eq!(root.folder_id, "root");

        assert!(DriveTarget::parse("Photos/2026").is_none());
        assert!(DriveTarget::parse("gdrive://").is_none());
        assert!(DriveTarget::parse("gdrive://bad$id/root").is_none());
        assert!(DriveTarget::parse("gdrive://acc/a/b").is_none());
        assert!(DriveTarget::parse("gdrive://../root").is_none());
        assert!(DriveTarget::parse("gdrive://acc/..").is_none());
    }

    #[test]
    fn missing_local_file_reports_clear_drift_error() {
        let err = stat_local("/definitely-does-not-exist-loom-test.bin").unwrap_err();
        assert!(matches!(err, Error::Permanent(m) if m.contains("moved, renamed, or deleted")));
    }
}
