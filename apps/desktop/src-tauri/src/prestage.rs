//! Predictive pre-stager (Phase 3 — "the AI").
//!
//! When the watcher decides a file is likely to be sent to a known
//! recipient soon, this module:
//!
//!   1. Hashes the plaintext (blake3) to key dedup.
//!   2. Generates a fresh 256-bit AES-GCM key + 96-bit nonce per file.
//!   3. Encrypts the bytes in memory.
//!   4. POSTs `/api/prewarm/presign` to get a sender-namespaced S3 PUT URL.
//!   5. PUTs the ciphertext.
//!   6. Records `{abs_path, sha256, s3_key, recipient_id, enc_key,
//!      nonce, file_name, file_size, mime_type, expires_at}` in a local
//!      JSON store at `<config>/vorp/prestage.json`.
//!
//! At send-time, JS looks up `sha256` in this store via `prestage_get`.
//! On hit, it calls `/api/prewarm/release` with the encryption metadata
//! plus the user's chosen recipient — the server creates a queue row
//! pointing at the existing ciphertext, and the recipient downloads +
//! decrypts. Perceived send-time approaches zero for hits.
//!
//! v0.8.14: keying changed from (sha256, recipient_id) → sha256 alone.
//! The ciphertext + key are recipient-agnostic; the recipient is only
//! chosen at release time. Lets us pre-stage eagerly the moment a file
//! appears in a watched folder, without waiting on a recipient
//! prediction.
//!
//! Storage format mirrors `outbox.rs` — single JSON file, atomic write
//! (temp + rename), corruption-tolerant load. No SQLite to keep deps
//! light; the table is small (one row per pre-staged file, expired rows
//! evicted on startup).
//!
//! Phase 1 caps prestage at 250 MB per file. AES-GCM in this module is
//! in-memory (recipient-side decrypt is also in-memory). Streaming AEAD
//! comes later if the cap becomes painful.

use aes_gcm::{
    aead::{Aead, AeadInPlace, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

/// One pre-staged file. The encryption key lives ONLY in this local
/// record (and is sent over TLS to the recipient at release time). The
/// S3 object holds opaque ciphertext until released.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrestageRecord {
    /// Absolute path the bytes came from on this machine. Watcher uses
    /// this to skip re-staging when the file content + recipient match.
    pub abs_path: String,
    /// blake3 of the PLAINTEXT. Doubles as the dedup key in the S3 path
    /// (`prewarm/<userId>/<sha256>`).
    pub sha256: String,
    /// S3 key the ciphertext was uploaded to.
    pub s3_key: String,
    /// Base64 of the 32-byte AES-256-GCM key (random per file).
    pub enc_key: String,
    /// Base64 of the 12-byte AES-GCM nonce (random per file).
    pub nonce: String,
    /// Original file name (display + recipient-side write path).
    pub file_name: String,
    /// Plaintext size in bytes (NOT ciphertext — ciphertext is +16 for
    /// the auth tag).
    pub file_size: u64,
    /// MIME type guessed at upload time.
    pub mime_type: String,
    /// Unix ms — record + S3 object both expire at this time. The S3
    /// 24h lifecycle rule is the bucket-side belt; this is the
    /// client-side suspenders.
    pub expires_at: u64,
}

const PRESTAGE_TTL_MS: u64 = 24 * 60 * 60 * 1000; // 24h, matches the S3 lifecycle rule
const PRESTAGE_MAX_BYTES: u64 = 250 * 1024 * 1024; // 250 MB cap, see module doc

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// `<config>/vorp/prestage.json`. Same dir as outbox.json + receive-folder.txt.
fn prestage_path() -> Result<std::path::PathBuf, String> {
    let dir = dirs::config_dir()
        .ok_or_else(|| "config dir unavailable".to_string())?
        .join("vorp");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("prestage.json"))
}

fn load() -> Vec<PrestageRecord> {
    let path = match prestage_path() {
        Ok(p) => p,
        Err(_) => return Vec::new(),
    };
    match std::fs::read_to_string(&path) {
        Ok(s) => serde_json::from_str(&s).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

fn save(items: &[PrestageRecord]) -> Result<(), String> {
    let path = prestage_path()?;
    let json = serde_json::to_string_pretty(items).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    crate::util::rename_retry(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(())
}

/// Drop records whose TTL has lapsed. Call on startup so a stale record
/// (the S3 object is already gone via the bucket lifecycle rule) doesn't
/// produce a false "hit" that 404s at release time.
#[tauri::command]
pub fn prestage_sweep_expired() -> Result<u32, String> {
    let mut items = load();
    let before = items.len();
    let now = now_ms();
    items.retain(|r| r.expires_at > now);
    let dropped = (before - items.len()) as u32;
    if dropped > 0 {
        save(&items)?;
    }
    Ok(dropped)
}

/// Send-time lookup. Returns the most-recent unexpired record matching
/// `sha256`, or `None`. JS calls this in `sendFileToFriend` before any
/// other path; on a hit it short-circuits to `/api/prewarm/release`
/// with the user's chosen recipient.
#[tauri::command]
pub fn prestage_get(sha256: String) -> Option<PrestageRecord> {
    let now = now_ms();
    load()
        .into_iter()
        .filter(|r| r.expires_at > now && r.sha256 == sha256)
        .max_by_key(|r| r.expires_at)
}

/// All records (for the activity panel / debugging). Newest first.
#[tauri::command]
pub fn prestage_list() -> Vec<PrestageRecord> {
    let mut items = load();
    items.sort_by(|a, b| b.expires_at.cmp(&a.expires_at));
    items
}

/// Drop a specific record (e.g., user cancels, or release failed and we
/// want the next attempt to re-stage from scratch).
#[tauri::command]
pub fn prestage_remove(sha256: String) -> Result<(), String> {
    let mut items = load();
    let before = items.len();
    items.retain(|r| r.sha256 != sha256);
    if items.len() != before {
        save(&items)?;
    }
    Ok(())
}

/// Receiver-side counterpart to `prestage_upload`. Downloads the
/// ciphertext from the presigned URL the server returned via /queue/
/// :id/preview, AES-GCM-decrypts it, and writes the plaintext into
/// ~/VORP under a unique name (same collision rules as a normal queue
/// receive). Returns the on-disk path.
///
/// Decrypt happens in Rust so the JS heap never holds 250 MB of bytes.
/// Same in-memory profile as the sender's encrypt step — fine within
/// the prestage cap.
#[tauri::command]
pub async fn prestage_download_decrypt(
    url: String,
    file_name: String,
    enc_key_b64: String,
    nonce_b64: String,
) -> Result<String, String> {
    // Validate key material before spending bandwidth.
    let key_bytes = B64
        .decode(&enc_key_b64)
        .map_err(|e| format!("key decode: {e}"))?;
    let nonce_bytes = B64
        .decode(&nonce_b64)
        .map_err(|e| format!("nonce decode: {e}"))?;
    if key_bytes.len() != 32 {
        return Err(format!("key must be 32 bytes, got {}", key_bytes.len()));
    }
    if nonce_bytes.len() != 12 {
        return Err(format!("nonce must be 12 bytes, got {}", nonce_bytes.len()));
    }

    // The sender's cap is 250 MB plaintext; enforce it here too so a bad or
    // hostile object can't make us buffer an unbounded body.
    const MAX_CIPHERTEXT: u64 = PRESTAGE_MAX_BYTES + 16;
    let mut stream = crate::util::ResumableGet::start(&url)
        .await
        .map_err(|e| format!("download failed: {e}"))?;
    if let Some(total) = stream.total() {
        if total > MAX_CIPHERTEXT {
            return Err(format!(
                "prestaged object is {total} bytes; cap is {MAX_CIPHERTEXT} bytes"
            ));
        }
    }
    let mut buf: Vec<u8> = Vec::with_capacity(stream.total().unwrap_or(0) as usize);
    while let Some(chunk) = stream.next_chunk().await? {
        if buf.len() as u64 + chunk.len() as u64 > MAX_CIPHERTEXT {
            return Err(format!("prestaged object exceeds the {MAX_CIPHERTEXT}-byte cap"));
        }
        buf.extend_from_slice(&chunk);
    }

    // Decrypt in place: one buffer, not ciphertext + plaintext copies.
    let cipher =
        Aes256Gcm::new_from_slice(&key_bytes).map_err(|e| format!("key init: {e}"))?;
    cipher
        .decrypt_in_place(Nonce::from_slice(&nonce_bytes), b"", &mut buf)
        .map_err(|e| format!("decrypt failed (key/nonce/tag mismatch?): {e}"))?;

    use std::io::Write;
    let (mut file, dest) = crate::create_unique_in_vorp(&file_name)?;
    if let Err(e) = file.write_all(&buf).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(&dest);
        return Err(e.to_string());
    }
    drop(file);
    crate::util::finish_download(&dest)?;
    Ok(dest.to_string_lossy().to_string())
}

/// Stream-hash a file from disk and return its blake3 hex digest.
/// JS uses this at send-time to look up `(hash, recipientId)` in the
/// local prestage store before falling through to the regular paths.
/// Streaming so a 250 MB file doesn't slurp into memory just to hash.
#[tauri::command]
pub fn prestage_hash_file(path: String) -> Result<String, String> {
    use std::io::Read;
    let mut file = std::fs::File::open(&path).map_err(|e| format!("open failed: {e}"))?;
    let mut hasher = blake3::Hasher::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("read failed: {e}"))?;
        if n == 0 { break; }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().to_hex().to_string())
}

/// Encrypt + upload + record. Returns the new (or existing) record.
///
/// Idempotent on `sha256`: if there's already an unexpired record for
/// this plaintext, returns it without re-uploading. The watcher fires
/// this opportunistically the moment a file appears in a watched
/// folder, so dedup here prevents wasted bandwidth on re-fires.
///
/// `upload_url` + `s3_key` come from a prior `/api/prewarm/presign` call
/// (server derives the userId-namespaced key from the JWT). Splitting
/// the presign HTTP from the encrypt+PUT here keeps secrets/JWT out of
/// the Rust side — JS already has the API client and the token.
#[tauri::command]
pub async fn prestage_upload(
    file_path: String,
    upload_url: String,
    s3_key: String,
    mime_type: Option<String>,
) -> Result<PrestageRecord, String> {
    let path = std::path::Path::new(&file_path);
    if !path.is_file() {
        return Err(format!("source file not found: {}", file_path));
    }
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    let file_size = meta.len();
    if file_size > PRESTAGE_MAX_BYTES {
        return Err(format!(
            "file is {} bytes; prestage cap is {} bytes",
            file_size, PRESTAGE_MAX_BYTES
        ));
    }

    crate::util::check_upload_url(&upload_url)?;
    let plaintext = std::fs::read(path).map_err(|e| e.to_string())?;
    let sha256 = blake3::hash(&plaintext).to_hex().to_string();

    // Dedup: same plaintext still active → reuse the existing ciphertext.
    if let Some(existing) = prestage_get(sha256.clone()) {
        return Ok(existing);
    }

    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| file_path.clone());

    // Fresh random key + nonce per file. AES-256-GCM. The key never
    // leaves this machine until the user clicks Send (release-time, TLS).
    let mut key_bytes = [0u8; 32];
    let mut nonce_bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut key_bytes);
    rand::thread_rng().fill_bytes(&mut nonce_bytes);
    let cipher =
        Aes256Gcm::new_from_slice(&key_bytes).map_err(|e| format!("key init failed: {e}"))?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(nonce, plaintext.as_ref())
        .map_err(|e| format!("encrypt failed: {e}"))?;

    // PUT to the presigned URL. reqwest is already pulled in elsewhere.
    let resp = crate::util::http()
        .put(&upload_url)
        .body(ciphertext)
        .send()
        .await
        .map_err(|e| format!("s3 put failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("s3 put status {}", resp.status()));
    }

    let record = PrestageRecord {
        abs_path: file_path,
        sha256,
        s3_key,
        enc_key: B64.encode(key_bytes),
        nonce: B64.encode(nonce_bytes),
        file_name,
        file_size,
        mime_type: mime_type.unwrap_or_else(|| "application/octet-stream".to_string()),
        expires_at: now_ms() + PRESTAGE_TTL_MS,
    };

    // Persist after a successful upload — if the PUT failed we don't
    // record a row, so the next attempt re-uploads cleanly.
    let mut items = load();
    // Drop any prior record for the same plaintext so we never have
    // stale duplicates.
    items.retain(|r| r.sha256 != record.sha256);
    items.push(record.clone());
    save(&items)?;
    Ok(record)
}
