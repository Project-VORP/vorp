//! Local outbox store (v0.7.0 — Build 1a).
//!
//! When you send a file to a friend who is offline / not P2P-reachable, the
//! file is NOT copied and NOT uploaded. Instead we persist a *reference* — the
//! source path on disk plus recipient metadata — to `<config>/vorp/outbox.json`.
//! The tray-resident sender drains the outbox over P2P the moment the recipient
//! comes online (see the `friend-online` handler in App.tsx), so the bytes go
//! straight peer-to-peer and never touch a server.
//!
//! This survives restarts: the outbox is the source of truth for "things I
//! still owe this friend." Each delivery attempt re-validates that the source
//! file still exists; if it was moved or deleted we mark the item failed so the
//! UI can tell the user instead of silently retrying a missing path forever.
//!
//! Commands: `outbox_add` / `outbox_list` / `outbox_remove` /
//! `outbox_mark_failed` / `outbox_record_attempt`.

use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

/// One pending send. Mirrors the JS-side shape (camelCase) so the frontend can
/// consume `outbox_list` output directly.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxItem {
    /// Stable client-generated id (the transfer-log id, so UI can correlate).
    pub id: String,
    /// Absolute path to the source file on this machine. Not copied.
    pub file_path: String,
    /// Recipient's user id (used to match presence `friend-online` events).
    pub recipient_id: String,
    /// Recipient's username — for display, and the receiver-side routing key.
    pub recipient_username: String,
    /// Display name of the file (basename), cached so the UI shows it even if
    /// the source later disappears.
    pub file_name: String,
    /// File size in bytes at enqueue time (display + staleness heuristics).
    pub file_size: u64,
    /// When the item was first enqueued (ms since epoch).
    pub added_at: u64,
    /// How many P2P delivery attempts we've made.
    pub attempts: u32,
    /// Timestamp of the most recent attempt (ms since epoch), 0 if none.
    pub last_attempt_at: u64,
    /// Set when the source file went missing or a hard error occurred. When
    /// present the UI surfaces it and we stop auto-retrying.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_reason: Option<String>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Hard ceiling on outbox size. The outbox is for "files I still owe a friend
/// who was offline" — a human-scale list. It must NEVER grow unbounded: the old
/// per-file folder send could park tens of thousands of entries (one per file in
/// a node_modules tree), and loading + rendering + auto-draining 32k items froze
/// the whole app on every launch. Folders now ship as a single packed transfer,
/// but we cap here too so no legacy or pathological case can ever wedge the app
/// again. When over the cap we keep the most RECENT items and drop the rest.
const OUTBOX_CAP: usize = 200;

/// Hard ceiling on the on-disk outbox FILE size, checked before we ever parse
/// it. `OUTBOX_CAP` human-scale entries serialize to well under 1 MB even with
/// very long paths, so anything dramatically larger is a pathological pile (the
/// pre-packing per-file folder queue wrote one entry per file — a 32k-file tree
/// produced a ~13 MB file that froze the app on launch). The parse itself is
/// part of that stall, so past this size we DON'T parse: `load` renames the
/// file aside and starts fresh. 4 MiB is ~10× the largest legitimate outbox and
/// well below the sizes seen in the wild, so it only ever trips on a runaway.
const QUARANTINE_MAX_BYTES: u64 = 4 * 1024 * 1024;

/// `<config>/vorp/outbox.json`. Lives alongside `receive-folder.txt` so it is
/// per-user and survives reinstalls.
fn outbox_path() -> Result<std::path::PathBuf, String> {
    let dir = dirs::config_dir()
        .ok_or_else(|| "config dir unavailable".to_string())?
        .join("vorp");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("outbox.json"))
}

/// Load the outbox from disk. A missing or corrupt file is treated as empty —
/// we never want a malformed JSON to wedge sending forever.
fn load() -> Vec<OutboxItem> {
    match outbox_path() {
        Ok(p) => load_from(&p),
        Err(_) => Vec::new(),
    }
}

/// Path-injectable core of `load` so the quarantine guard is unit-testable
/// without touching the real per-user config file. Applies the size gate,
/// then parses.
fn load_from(path: &std::path::Path) -> Vec<OutboxItem> {
    // Startup guard: a cheap `stat` BEFORE any parse. If the file is over the
    // sanity ceiling it's a runaway pile that would stall (or has stalled) the
    // app — rename it aside and start fresh rather than parse megabytes of dead
    // entries on the launch path. Best-effort: if the rename fails we STILL
    // return empty (never parse the monster); the next `save` overwrites it.
    if let Ok(meta) = std::fs::metadata(path) {
        if meta.len() > QUARANTINE_MAX_BYTES {
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| "outbox.json".to_string());
            let dest = path.with_file_name(format!("{}.bak-{}", name, now_ms()));
            let renamed = std::fs::rename(path, &dest).is_ok();
            eprintln!(
                "[outbox] quarantined oversized outbox ({} bytes){}",
                meta.len(),
                if renamed { format!(" → {}", dest.display()) } else { " (rename failed; ignoring in place)".to_string() }
            );
            return Vec::new();
        }
    }
    match std::fs::read_to_string(path) {
        Ok(s) => serde_json::from_str(&s).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

/// Persist the outbox. Written atomically (temp + rename) so a crash mid-write
/// can't leave a half-written file that fails to parse on next boot.
fn save(items: &[OutboxItem]) -> Result<(), String> {
    let path = outbox_path()?;
    let json = serde_json::to_string_pretty(items).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    crate::util::rename_retry(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(())
}

/// Enqueue a pending send. If an item with the same `id` already exists it is
/// replaced (idempotent — re-sending the same transfer won't duplicate). The
/// source file must exist now; we re-check on each attempt too.
#[tauri::command]
pub fn outbox_add(
    id: String,
    file_path: String,
    recipient_id: String,
    recipient_username: String,
) -> Result<OutboxItem, String> {
    let p = std::path::PathBuf::from(&file_path);
    if !p.is_file() {
        return Err(format!("source file not found: {}", file_path));
    }
    let file_name = p
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| file_path.clone());
    let file_size = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);

    let item = OutboxItem {
        id: id.clone(),
        file_path,
        recipient_id,
        recipient_username,
        file_name,
        file_size,
        added_at: now_ms(),
        attempts: 0,
        last_attempt_at: 0,
        failed_reason: None,
    };

    let mut items = load();
    items.retain(|it| it.id != id);
    items.push(item.clone());
    // Bound the outbox. If we're over the cap, keep the most recent items only
    // so a burst of adds (or a legacy pile) can't grow the file without limit.
    if items.len() > OUTBOX_CAP {
        items.sort_by(|a, b| b.added_at.cmp(&a.added_at));
        items.truncate(OUTBOX_CAP);
    }
    save(&items)?;
    Ok(item)
}

/// All pending items, newest first. Enforces OUTBOX_CAP on read so an existing
/// oversized file (e.g. a 32k-entry pile written by an older build) is trimmed
/// the first time a new build loads it, before it can freeze the UI. Re-saves
/// the trimmed list so the giant file shrinks permanently.
#[tauri::command]
pub fn outbox_list() -> Vec<OutboxItem> {
    let mut items = load();
    items.sort_by(|a, b| b.added_at.cmp(&a.added_at));
    if items.len() > OUTBOX_CAP {
        items.truncate(OUTBOX_CAP);
        let _ = save(&items); // best-effort; never block the read on a write
    }
    items
}

/// Remove an item by id (call on successful P2P delivery, or user cancel).
#[tauri::command]
pub fn outbox_remove(id: String) -> Result<(), String> {
    let mut items = load();
    let before = items.len();
    items.retain(|it| it.id != id);
    if items.len() != before {
        save(&items)?;
    }
    Ok(())
}

/// Bump the attempt counter + timestamp for an item. Called before each P2P
/// delivery try so the UI can show "tried N times" and staleness logic can
/// decide when to escalate to the S3 backstop.
#[tauri::command]
pub fn outbox_record_attempt(id: String) -> Result<(), String> {
    let mut items = load();
    if let Some(it) = items.iter_mut().find(|it| it.id == id) {
        it.attempts = it.attempts.saturating_add(1);
        it.last_attempt_at = now_ms();
        save(&items)?;
    }
    Ok(())
}

/// Mark an item as failed (source file moved/deleted, or repeated hard errors).
/// Keeps the item so the UI can show *why*; auto-retry skips failed items.
#[tauri::command]
pub fn outbox_mark_failed(id: String, reason: String) -> Result<(), String> {
    let mut items = load();
    if let Some(it) = items.iter_mut().find(|it| it.id == id) {
        it.failed_reason = Some(reason);
        it.last_attempt_at = now_ms();
        save(&items)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_path(tag: &str) -> std::path::PathBuf {
        let mut p = std::env::temp_dir();
        p.push(format!("vorp-outbox-test-{}-{}-{}.json", tag, std::process::id(), now_ms()));
        p
    }

    fn sample_item(id: &str) -> OutboxItem {
        OutboxItem {
            id: id.to_string(),
            file_path: "C:/Users/x/file.bin".to_string(),
            recipient_id: "r1".to_string(),
            recipient_username: "bob".to_string(),
            file_name: "file.bin".to_string(),
            file_size: 123,
            added_at: now_ms(),
            attempts: 0,
            last_attempt_at: 0,
            failed_reason: None,
        }
    }

    // The load-bearing guard: a pathological (oversized) outbox must be moved
    // aside WITHOUT being parsed, and load must return empty so the app starts
    // clean instead of freezing on the parse/drain of tens of thousands of dead
    // entries. This is the automated version of the manual recovery that
    // un-wedged a machine in the wild.
    #[test]
    fn oversized_outbox_is_quarantined_not_parsed() {
        let path = tmp_path("big");
        // Content is deliberately NOT valid JSON — if the guard ever parsed it
        // the test would still pass (empty on parse error), so we also assert
        // the file was renamed away, proving the size gate fired pre-parse.
        let blob = vec![b'x'; (QUARANTINE_MAX_BYTES + 4096) as usize];
        std::fs::write(&path, &blob).unwrap();

        let items = load_from(&path);
        assert!(items.is_empty(), "oversized outbox must load as empty");
        assert!(!path.exists(), "oversized outbox should have been renamed aside");

        // A `<name>.bak-*` sibling must now exist; clean it up.
        let dir = path.parent().unwrap();
        let stem = path.file_name().unwrap().to_string_lossy().to_string();
        let bak = std::fs::read_dir(dir)
            .unwrap()
            .flatten()
            .find(|e| e.file_name().to_string_lossy().starts_with(&format!("{}.bak-", stem)));
        assert!(bak.is_some(), "expected a quarantined .bak-* file");
        if let Some(b) = bak {
            let _ = std::fs::remove_file(b.path());
        }
    }

    #[test]
    fn normal_outbox_loads_and_parses() {
        let path = tmp_path("ok");
        let json = serde_json::to_string(&vec![sample_item("t1"), sample_item("t2")]).unwrap();
        std::fs::write(&path, json).unwrap();

        let items = load_from(&path);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].id, "t1");
        assert!(path.exists(), "a normal-sized outbox must be left in place");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn missing_or_corrupt_outbox_is_empty() {
        // Missing file.
        let missing = tmp_path("missing");
        assert!(load_from(&missing).is_empty());

        // Corrupt-but-small file: treated as empty, NOT quarantined.
        let corrupt = tmp_path("corrupt");
        std::fs::write(&corrupt, b"{not json").unwrap();
        assert!(load_from(&corrupt).is_empty());
        assert!(corrupt.exists(), "a small corrupt file is tolerated in place, not renamed");
        let _ = std::fs::remove_file(&corrupt);
    }
}
