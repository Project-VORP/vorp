//! Sender-side record of P2P-direct prestaged files.
//!
//! After v0.8.0-push successfully ships the missing chunks of a file to
//! a recipient over warm WebRTC, the sender remembers WHICH file went to
//! WHICH recipient and the full chunk manifest needed for reassembly.
//! At send-time the sender consults this store; on a hit it emits a
//! `prestage-p2p-release` event with the manifest and never uploads
//! anything — the recipient already has every chunk in its content-
//! addressed chunkstore and assembles directly to ~/VORP.
//!
//! Storage layout mirrors `prestage.rs` (the S3-based equivalent):
//! single JSON file at `<config>/vorp/prestage-p2p.json`, atomic write,
//! 24-hour TTL, swept at app startup. Keyed by file_hash alone (v0.8.14:
//! dropped recipient_id from the key, so re-staging one file never forks
//! into per-recipient duplicate records). The record still remembers WHICH
//! recipients the chunks were pushed to (`recipient_ids`), and a lookup for a
//! given recipient only hits if the chunks went to them; otherwise a file
//! staged to Alice was "released" to Bob, who had none of the chunks.
//!
//! NOT a replacement for `prestage.rs`. That covers offline recipients
//! via S3. This covers online-recipients-with-warm-channel via WebRTC.
//! Different transports for different conditions.

use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::chunker::Manifest;

const PRESTAGE_TTL_MS: u64 = 24 * 60 * 60 * 1000; // 24h, same as the S3 prestage TTL

/// One pre-staged-via-P2P file. Holds the full manifest because the
/// recipient needs the chunk-hash list (in order) to assemble at
/// release time.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct P2pPrestageRecord {
    /// blake3 of the source file's full plaintext content. The lookup
    /// key. Re-chunking the same file produces the same hash, so dedup
    /// is automatic.
    pub file_hash: String,
    /// The chunk manifest. Sender emits this in the release event so
    /// the recipient knows what to assemble.
    pub manifest: Manifest,
    /// MIME type guessed at staging time. Forwarded to recipient.
    pub mime_type: String,
    /// Number of chunks actually pushed (vs already-in-chunkstore via
    /// dedup). Diagnostics only — the manifest carries the truth.
    pub chunks_pushed: u32,
    /// Total chunks in the manifest. chunks_pushed / chunks_total =
    /// dedup rate for the predictor's eval.
    pub chunks_total: u32,
    /// Unix ms. Past this point the recipient may have evicted some
    /// chunks via chunkstore LRU; release-time assembly will fail and
    /// fall back to the regular send paths.
    pub expires_at: u64,
    /// Sealed-stage key material, present only when the chunks pushed to
    /// the recipient are CIPHERTEXT (see prestage_seal.rs). The recipient
    /// holds ciphertext it can't read; on release the sender hands over
    /// `enc` and the recipient decrypts + assembles. Absent = legacy
    /// plaintext stage (release is just an assemble signal). Held ONLY in
    /// this sender-local file and never uploaded — it IS the withheld key.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enc: Option<SealEnvelope>,
    /// Recipients this file's chunks were pushed to. Empty on records written
    /// before this field existed (those match any recipient; the sender
    /// still verifies the recipient holds every chunk before releasing).
    #[serde(default)]
    pub recipient_ids: Vec<String>,
}

impl P2pPrestageRecord {
    fn staged_to(&self, recipient_id: Option<&str>) -> bool {
        match recipient_id {
            None => true,
            Some(r) => self.recipient_ids.is_empty() || self.recipient_ids.iter().any(|x| x == r),
        }
    }
}

/// The withheld key for a sealed stage. Rides the release message on click,
/// never before. `sealed_manifest` carries ciphertext hashes + plaintext
/// offsets/hashes so the recipient can decrypt + verify + place each chunk.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealEnvelope {
    /// AES-256 key, base64 (32 bytes).
    pub key: String,
    /// GCM nonce prefix, base64 (4 bytes); nonce = prefix || chunk_index.
    pub nonce_prefix: String,
    /// The sealed manifest (ciphertext hashes + plaintext layout).
    pub sealed_manifest: crate::prestage_seal::SealedManifest,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn store_path() -> Result<std::path::PathBuf, String> {
    let dir = dirs::config_dir()
        .ok_or_else(|| "config dir unavailable".to_string())?
        .join("vorp");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("prestage-p2p.json"))
}

fn load() -> Vec<P2pPrestageRecord> {
    let path = match store_path() {
        Ok(p) => p,
        Err(_) => return Vec::new(),
    };
    match std::fs::read_to_string(&path) {
        Ok(s) => serde_json::from_str(&s).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

fn save(items: &[P2pPrestageRecord]) -> Result<(), String> {
    let path = store_path()?;
    let json = serde_json::to_string_pretty(items).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    crate::util::rename_retry(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(())
}

// ─── Pure helpers (no disk; unit-tested below) ──────────────────────

/// Drop records whose TTL has lapsed relative to `now`. Returns the
/// number dropped. Mutates in place.
fn retain_unexpired(items: &mut Vec<P2pPrestageRecord>, now: u64) -> u32 {
    let before = items.len();
    items.retain(|r| r.expires_at > now);
    (before - items.len()) as u32
}

/// Most-recent unexpired record matching file_hash (and, if given, staged
/// to `recipient_id`).
pub(crate) fn find_match<'a>(
    items: &'a [P2pPrestageRecord],
    file_hash: &str,
    recipient_id: Option<&str>,
    now: u64,
) -> Option<&'a P2pPrestageRecord> {
    items
        .iter()
        .filter(|r| r.expires_at > now && r.file_hash == file_hash && r.staged_to(recipient_id))
        .max_by_key(|r| r.expires_at)
}

/// Insert a record, replacing any matching existing record.
/// Plaintext records dedup on file_hash and merge recipient_ids (same hash =
/// same bytes). Sealed records carry a per-recipient key, so they only replace
/// an existing sealed record for the same (file_hash, recipient_ids) — staging
/// to Bob never overwrites Alice's key.
fn upsert(items: &mut Vec<P2pPrestageRecord>, mut record: P2pPrestageRecord) {
    if record.enc.is_none() {
        for old in items.iter().filter(|r| r.file_hash == record.file_hash && r.enc.is_none()) {
            for id in &old.recipient_ids {
                if !record.recipient_ids.contains(id) {
                    record.recipient_ids.push(id.clone());
                }
            }
        }
        items.retain(|r| !(r.file_hash == record.file_hash && r.enc.is_none()));
    } else {
        items.retain(|r| {
            !(r.file_hash == record.file_hash
                && r.enc.is_some()
                && r.recipient_ids == record.recipient_ids)
        });
    }
    items.push(record);
}

/// Drop records whose TTL has lapsed. Called on startup.
#[tauri::command]
pub fn p2p_prestage_sweep_expired() -> Result<u32, String> {
    let mut items = load();
    let now = now_ms();
    let dropped = retain_unexpired(&mut items, now);
    if dropped > 0 {
        save(&items)?;
    }
    Ok(dropped)
}

/// Send-time lookup. Returns the most-recent unexpired record matching
/// file_hash or None. JS calls this in sendFileToFriend before any
/// other path; on a hit it emits prestage-p2p-release (with the user's
/// chosen recipient) and short-circuits.
#[tauri::command]
pub fn p2p_prestage_get(file_hash: String, recipient_id: Option<String>) -> Option<P2pPrestageRecord> {
    let now = now_ms();
    let items = load();
    find_match(&items, &file_hash, recipient_id.as_deref(), now).cloned()
}

/// All records (for diagnostics / activity panel).
#[tauri::command]
pub fn p2p_prestage_list() -> Vec<P2pPrestageRecord> {
    let mut items = load();
    items.sort_by(|a, b| b.expires_at.cmp(&a.expires_at));
    items
}

/// Drop one record (e.g. release failed, want next attempt to re-stage).
#[tauri::command]
pub fn p2p_prestage_remove(file_hash: String) -> Result<(), String> {
    let mut items = load();
    let before = items.len();
    items.retain(|r| r.file_hash != file_hash);
    if items.len() != before {
        save(&items)?;
    }
    Ok(())
}

/// Record a successful prestage push. Idempotent on file_hash —
/// re-staging the same file replaces the prior record (refreshes TTL +
/// updates manifest in case the file content changed).
#[tauri::command]
pub fn p2p_prestage_record(
    file_hash: String,
    manifest: Manifest,
    mime_type: Option<String>,
    chunks_pushed: u32,
    enc: Option<SealEnvelope>,
    recipient_id: Option<String>,
) -> Result<P2pPrestageRecord, String> {
    let chunks_total = manifest.chunks.len() as u32;
    let record = P2pPrestageRecord {
        file_hash,
        manifest,
        mime_type: mime_type.unwrap_or_else(|| "application/octet-stream".to_string()),
        chunks_pushed,
        chunks_total,
        expires_at: now_ms() + PRESTAGE_TTL_MS,
        enc,
        recipient_ids: recipient_id.into_iter().collect(),
    };
    let mut items = load();
    upsert(&mut items, record.clone());
    save(&items)?;
    Ok(record)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chunker::Manifest;

    fn rec(file_hash: &str, expires_at: u64) -> P2pPrestageRecord {
        P2pPrestageRecord {
            file_hash: file_hash.into(),
            manifest: Manifest {
                file_name: "f.bin".into(),
                file_size: 0,
                chunker_version: 1,
                chunks: vec![],
            },
            mime_type: "application/octet-stream".into(),
            chunks_pushed: 0,
            chunks_total: 0,
            expires_at,
            enc: None,
            recipient_ids: vec![],
        }
    }

    #[test]
    fn retain_drops_only_expired() {
        let now = 1000;
        let mut items = vec![
            rec("a", 500),   // expired
            rec("b", 1500),  // alive
            rec("c", 1000),  // exactly now → expired (strict >)
        ];
        let dropped = retain_unexpired(&mut items, now);
        assert_eq!(dropped, 2);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].file_hash, "b");
    }

    #[test]
    fn find_match_respects_hash_and_ttl() {
        let now = 1000;
        let items = vec![
            rec("h1", 2000),
            rec("h2", 2000),
        ];
        let m = find_match(&items, "h1", None, now);
        assert!(m.is_some());
        assert_eq!(m.unwrap().expires_at, 2000);
        assert!(find_match(&items, "h3", None, now).is_none());
        let only_expired = vec![rec("h9", 500)];
        assert!(find_match(&only_expired, "h9", None, now).is_none());
    }

    #[test]
    fn find_match_returns_most_recent() {
        let now = 1000;
        let items = vec![
            rec("h", 1500),
            rec("h", 3000), // newest TTL wins
            rec("h", 2000),
        ];
        assert_eq!(find_match(&items, "h", None, now).unwrap().expires_at, 3000);
    }

    #[test]
    fn release_only_matches_the_recipient_it_was_staged_to() {
        let now = 1000;
        let mut alice = rec("h", 2000);
        alice.recipient_ids = vec!["alice".into()];
        let items = vec![alice];
        assert!(find_match(&items, "h", Some("alice"), now).is_some());
        assert!(find_match(&items, "h", Some("bob"), now).is_none());
        // Re-staging the same file to bob keeps alice.
        let mut items = items;
        let mut bob = rec("h", 3000);
        bob.recipient_ids = vec!["bob".into()];
        upsert(&mut items, bob);
        assert_eq!(items.len(), 1);
        assert!(find_match(&items, "h", Some("alice"), now).is_some());
        assert!(find_match(&items, "h", Some("bob"), now).is_some());
        assert!(find_match(&items, "h", Some("carol"), now).is_none());
    }

    #[test]
    fn upsert_dedups_on_hash() {
        let mut items = vec![rec("h", 1000), rec("g", 1000)];
        // Re-stage h with a fresh TTL — replaces, doesn't append.
        upsert(&mut items, rec("h", 9999));
        assert_eq!(items.len(), 2);
        let updated = items.iter().find(|r| r.file_hash == "h").unwrap();
        assert_eq!(updated.expires_at, 9999);
        // g untouched.
        assert!(items.iter().any(|r| r.file_hash == "g" && r.expires_at == 1000));
    }

    #[test]
    fn sealed_records_keep_separate_keys_per_recipient() {
        let sealed = |recipient: &str, key: &str, expires_at: u64| {
            let mut r = rec("h", expires_at);
            r.recipient_ids = vec![recipient.into()];
            r.enc = Some(SealEnvelope {
                key: key.into(),
                nonce_prefix: "AAAA".into(),
                sealed_manifest: crate::prestage_seal::SealedManifest {
                    file_name: "f.bin".into(),
                    file_size: 0,
                    chunker_version: 1,
                    file_hash: None,
                    chunks: vec![],
                },
            });
            r
        };
        let mut items = Vec::new();
        upsert(&mut items, sealed("alice", "key-alice-1", 2000));
        upsert(&mut items, sealed("bob", "key-bob-1", 3000));
        assert_eq!(items.len(), 2);
        assert_eq!(find_match(&items, "h", Some("alice"), 1000).unwrap().enc.as_ref().unwrap().key, "key-alice-1");
        assert_eq!(find_match(&items, "h", Some("bob"), 1000).unwrap().enc.as_ref().unwrap().key, "key-bob-1");
        assert!(find_match(&items, "h", Some("carol"), 1000).is_none());
        // Re-sealing for alice updates only alice's record.
        upsert(&mut items, sealed("alice", "key-alice-2", 4000));
        assert_eq!(items.len(), 2);
        assert_eq!(find_match(&items, "h", Some("alice"), 1000).unwrap().enc.as_ref().unwrap().key, "key-alice-2");
        assert_eq!(find_match(&items, "h", Some("bob"), 1000).unwrap().enc.as_ref().unwrap().key, "key-bob-1");
    }
}
