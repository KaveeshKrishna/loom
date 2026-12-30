//! Downloading one file, resumable: bytes go to `<name>.loomdownload` next to
//! the target and continue from its size (HTTP Range + If-Range, so a file
//! that changed in Loom starts over). When complete it's renamed into place,
//! never over an existing file (`name (1).ext`), with Loom's date.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use futures_util::StreamExt;
use reqwest::StatusCode;
use tokio::io::AsyncWriteExt;

use crate::api::Api;
use crate::error::{Error, Result};
use crate::meter::{Limiter, Meter};
use crate::store::{Item, Store};
use crate::upload::tokio_util_lite::CancelFlag;
use crate::upload::Stop;

pub struct DownloadCtx {
    pub api: Api,
    pub store: Store,
    pub meter: Arc<Meter>,
    pub limiter: Arc<Limiter>,
    pub cancel: CancelFlag,
}

pub const PART_SUFFIX: &str = ".loomdownload";

fn part_path(target: &Path) -> PathBuf {
    let mut s = target.as_os_str().to_owned();
    s.push(PART_SUFFIX);
    PathBuf::from(s)
}

/// `name.ext`, or `name (1).ext`, … — the first that doesn't exist.
pub fn free_name(target: &Path) -> PathBuf {
    if !target.exists() {
        return target.to_path_buf();
    }
    let stem = target.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = target.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    let dir = target.parent().map(Path::to_path_buf).unwrap_or_default();
    (1..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .expect("some name is free")
}

/// Percent-decode raw UTF-8 bytes without turning `+` into space (RFC 5987).
pub(crate) fn pct_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).ok()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Extract and sanitize the filename from an HTTP `Content-Disposition` header
/// (prefers RFC 5987 `filename*=UTF-8''...` over `filename="..."`, strips paths
/// and reserves Windows-safe names).
pub fn parse_content_disposition_filename(header: &str) -> Option<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut escaped = false;
    for ch in header.chars() {
        if escaped {
            cur.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' && in_quotes {
            cur.push(ch);
            escaped = true;
            continue;
        }
        if ch == '"' {
            in_quotes = !in_quotes;
            cur.push(ch);
            continue;
        }
        if ch == ';' && !in_quotes {
            parts.push(std::mem::take(&mut cur));
            continue;
        }
        cur.push(ch);
    }
    if !cur.is_empty() {
        parts.push(cur);
    }

    let mut star: Option<String> = None;
    let mut plain: Option<String> = None;
    for part in parts {
        let Some((k, v)) = part.trim().split_once('=') else { continue };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim();
        if key == "filename*" {
            // ext-value = charset "'" [ language ] "'" value-chars
            let encoded = if let Some((_, rest)) = val.split_once('\'') {
                rest.split_once('\'').map(|(_, enc)| enc).unwrap_or(rest)
            } else {
                val.trim_matches('"')
            };
            if let Some(decoded) = pct_decode_utf8(encoded) {
                if !decoded.trim().is_empty() {
                    star = Some(decoded);
                }
            }
        } else if key == "filename" {
            let unquoted = if val.len() >= 2 && val.starts_with('"') && val.ends_with('"') {
                let inner = &val[1..val.len() - 1];
                let mut s = String::with_capacity(inner.len());
                let mut esc = false;
                for c in inner.chars() {
                    if esc {
                        s.push(c);
                        esc = false;
                    } else if c == '\\' {
                        esc = true;
                    } else {
                        s.push(c);
                    }
                }
                s
            } else {
                val.to_string()
            };
            if !unquoted.trim().is_empty() {
                plain = Some(unquoted);
            }
        }
    }

    let raw = star.or(plain)?;
    let leaf = raw.rsplit(['/', '\\']).find(|seg| !seg.trim().is_empty())?.trim();
    if leaf.is_empty() || leaf == "." || leaf == ".." {
        return None;
    }
    let safe = crate::scan::safe_local_name(leaf);
    if safe == "." || safe == ".." || safe.is_empty() {
        return None;
    }
    Some(safe)
}

impl DownloadCtx {
    pub async fn run(&self, item: &Item, progress: Arc<AtomicI64>) -> Result<std::result::Result<String, Stop>> {
        if item.kind == "zip" {
            return self.run_zip(item, progress).await;
        }
        let target = PathBuf::from(&item.local_path);
        if let Some(dir) = target.parent() {
            tokio::fs::create_dir_all(dir).await?;
        }
        // Keep the `.loomdownload` part file keyed to `item.local_path` so paused/retried
        // encrypted downloads always resume the same partial file after headers rename the target.
        let part = part_path(&target);
        let mut etag = item.etag.clone();
        let is_gdrive = item.remote_path.starts_with("gdrive://");
        let is_export = is_gdrive && item.remote_path.contains("exportMime=");
        let mut expected_size = item.size;
        let mut display_name = item.display_name.clone();
        let mut is_encrypted = item.encrypted;
        let mut range_resets = 0u32;
        loop {
            let mut offset = tokio::fs::metadata(&part).await.map(|m| m.len()).unwrap_or(0);
            if is_export || (offset > 0 && etag.is_none()) {
                offset = 0; // can't safely resume Workspace exports or un-tagged files
            }
            progress.store(offset as i64, Ordering::Relaxed);
            let res = self.api.download(&item.remote_path, offset, etag.as_deref()).await?;
            let status = res.status();
            let header_enc = res.headers().get("x-loom-encrypted").is_some();
            let header_name = if is_gdrive {
                res.headers()
                    .get("content-disposition")
                    .and_then(|v| v.to_str().ok())
                    .and_then(parse_content_disposition_filename)
            } else {
                None
            };
            if header_enc {
                is_encrypted = true;
            }
            let name_changed = header_name.is_some() && header_name != display_name;
            if header_name.is_some() {
                display_name = header_name;
            }
            if (header_enc && !item.encrypted) || name_changed {
                let _ = self.store.set_download_meta(item.id, item.batch_id, display_name.as_deref(), is_encrypted);
            }
            if status == StatusCode::RANGE_NOT_SATISFIABLE {
                // Already have everything (or the file shrank): check below.
                if expected_size > 0 && offset as i64 == expected_size {
                    break;
                }
                range_resets += 1;
                if range_resets > 2 {
                    return Err(Error::Transient("Server rejected download byte range repeatedly".into()));
                }
                tokio::fs::remove_file(&part).await.ok();
                etag = None;
                continue;
            }
            let content_range_start = if status == StatusCode::PARTIAL_CONTENT {
                res.headers()
                    .get("content-range")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|cr| cr.strip_prefix("bytes "))
                    .and_then(|rest| rest.split(['-', '/']).next())
                    .and_then(|s| s.parse::<u64>().ok())
            } else {
                None
            };
            let append = status == StatusCode::PARTIAL_CONTENT && offset > 0 && content_range_start == Some(offset);
            if status == StatusCode::PARTIAL_CONTENT && offset > 0 && !append {
                range_resets += 1;
                if range_resets > 2 {
                    return Err(Error::Transient("Server returned mismatched Content-Range start".into()));
                }
                tokio::fs::remove_file(&part).await.ok();
                etag = None;
                continue;
            }
            let new_etag = res.headers().get("etag").and_then(|v| v.to_str().ok()).map(String::from);
            if expected_size == 0 || is_encrypted {
                let parsed = if status == StatusCode::PARTIAL_CONTENT {
                    res.headers()
                        .get("content-range")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|cr| cr.rsplit('/').next())
                        .and_then(|t| t.parse::<i64>().ok())
                } else {
                    res.headers()
                        .get("content-length")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|t| t.parse::<i64>().ok())
                };
                if let Some(total) = parsed.filter(|t| *t >= 0) {
                    if total > 0 || (is_encrypted && status == StatusCode::OK) {
                        expected_size = total;
                        let _ = self.store.set_size(item.id, total);
                    }
                }
            }
            let mut file = if append {
                tokio::fs::OpenOptions::new().append(true).open(&part).await?
            } else {
                // A full answer: the file changed in Loom, or this is the start.
                progress.store(0, Ordering::Relaxed);
                tokio::fs::File::create(&part).await?
            };
            if new_etag != etag {
                etag = new_etag;
                self.store.set_etag(item.id, etag.as_deref())?;
            }
            let mut stream = res.bytes_stream();
            let mut since_flush = 0usize;
            while let Some(chunk) = stream.next().await {
                if self.cancel.is_cancelled() {
                    file.flush().await?;
                    return Ok(Err(Stop::Cancelled));
                }
                let chunk = chunk?;
                self.limiter.take(chunk.len()).await;
                file.write_all(&chunk).await?;
                self.meter.moved(item.batch_id, chunk.len() as u64);
                progress.fetch_add(chunk.len() as i64, Ordering::Relaxed);
                since_flush += chunk.len();
                if since_flush > 8 << 20 {
                    file.flush().await?;
                    since_flush = 0;
                }
            }
            file.flush().await?;
            file.sync_data().await?;
            drop(file);
            let len = tokio::fs::metadata(&part).await?.len();
            if expected_size > 0 && (len as i64) < expected_size {
                return Err(Error::Transient("The download was cut short".into()));
            }
            if expected_size == 0 {
                let _ = self.store.set_size(item.id, len as i64);
            }
            break;
        }
        // Into place using the server-provided decrypted filename when present, never over an existing file.
        let final_target = if is_gdrive {
            match display_name.as_deref() {
                Some(name) => {
                    let safe = crate::scan::safe_local_name(name);
                    target.parent().map(|d| d.join(&safe)).unwrap_or_else(|| PathBuf::from(&safe))
                }
                None => target.clone(),
            }
        } else {
            target.clone()
        };
        let final_path = free_name(&final_target);
        tokio::fs::rename(&part, &final_path).await?;
        wait_readable(&final_path).await;
        if item.mtime_ms > 0 {
            let t = filetime::FileTime::from_unix_time(item.mtime_ms / 1000, ((item.mtime_ms % 1000) * 1_000_000) as u32);
            let _ = filetime::set_file_mtime(&final_path, t);
        }
        Ok(Ok(final_path.to_string_lossy().into_owned()))
    }

    /// Stream a local or Google Drive ZIP to `<name>.zip.loomdownload`, flush & sync,
    /// rename atomically to `<name>.zip`, and wait until readable before marking Done.
    async fn run_zip(&self, item: &Item, progress: Arc<AtomicI64>) -> Result<std::result::Result<String, Stop>> {
        let target = PathBuf::from(&item.local_path);
        if let Some(dir) = target.parent() {
            tokio::fs::create_dir_all(dir).await?;
        }
        let part = part_path(&target);
        progress.store(0, Ordering::Relaxed);
        let res = self.api.download_zip(&item.remote_path).await?;
        let expected_size = res
            .headers()
            .get("x-loom-zip-expected-bytes")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<i64>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(0);
        if expected_size > 0 {
            let _ = self.store.set_size(item.id, expected_size);
        }
        let mut file = tokio::fs::File::create(&part).await?;
        let mut stream = res.bytes_stream();
        let mut since_flush = 0usize;
        while let Some(chunk) = stream.next().await {
            if self.cancel.is_cancelled() {
                drop(file);
                tokio::fs::remove_file(&part).await.ok();
                return Ok(Err(Stop::Cancelled));
            }
            let chunk = chunk?;
            self.limiter.take(chunk.len()).await;
            file.write_all(&chunk).await?;
            self.meter.moved(item.batch_id, chunk.len() as u64);
            progress.fetch_add(chunk.len() as i64, Ordering::Relaxed);
            since_flush += chunk.len();
            if since_flush > 8 << 20 {
                file.flush().await?;
                since_flush = 0;
            }
        }
        file.flush().await?;
        file.sync_data().await?;
        drop(file);
        let len = tokio::fs::metadata(&part).await?.len();
        if expected_size > 0 && (len as i64) < expected_size {
            return Err(Error::Transient("The ZIP download was cut short".into()));
        }
        let _ = self.store.set_size(item.id, len as i64);
        let final_path = free_name(&target);
        tokio::fs::rename(&part, &final_path).await?;
        wait_readable(&final_path).await;
        Ok(Ok(final_path.to_string_lossy().into_owned()))
    }
}

/// Wait briefly if Windows/Defender still holds a sharing lock on a just-written file.
async fn wait_readable(path: &Path) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    while std::time::Instant::now() < deadline {
        match std::fs::File::open(path) {
            Ok(_) => return,
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied || e.raw_os_error() == Some(32) => {
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
            Err(_) => return,
        }
    }
}

/// Throw away a cancelled download's partial file.
pub fn discard_part(local_path: &str) {
    let _ = std::fs::remove_file(part_path(Path::new(local_path)));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_content_disposition_rfc5987_and_sanitizes() {
        assert_eq!(
            parse_content_disposition_filename(r#"attachment; filename="caf_.jpg"; filename*=UTF-8''caf%C3%A9%20%2B%201.jpg"#).as_deref(),
            Some("café + 1.jpg")
        );
        assert_eq!(
            parse_content_disposition_filename(r#"attachment; filename="report (final).pdf""#).as_deref(),
            Some("report (final).pdf")
        );
        assert_eq!(
            parse_content_disposition_filename(r#"attachment; filename="ignored.txt"; filename*=UTF-8''../../evil:name?.exe"#).as_deref(),
            Some("evil_name_.exe")
        );
        assert_eq!(
            parse_content_disposition_filename(r#"attachment; filename="CON.txt""#).as_deref(),
            Some("_CON.txt")
        );
        assert_eq!(parse_content_disposition_filename(r#"attachment; filename="..""#), None);
        assert_eq!(parse_content_disposition_filename(r#"inline"#), None);
    }
}
