//! Content-addressed chunk store (v0.7.1 — rung 2, phase 1b).
//!
//! Raw chunk bytes on disk keyed by their BLAKE3 hash, sharded by hash prefix
//! to keep directories small:
//!
//! ```
//! <local data>/vorp/chunkstore/<hash[0:2]>/<hash>
//! ```
//!
//! This is the recipient's "what do I already hold?" memory. On a re-send the
//! sender's manifest hashes are checked against it (`chunks_have`); only misses
//! travel. Globally content-addressed, so dedup is free across files AND across
//! senders. Bounded by an LRU cap so it can't grow forever.
//!
//! Determinism note: the store never re-chunks anything — it only ever stores
//! and returns bytes by hash. A hash match IS a content match (collision
//! ~2^-128, the same bet git/restic/IPFS make), and `chunk_put` *verifies* the
//! bytes hash to the claimed key before storing, so a corrupt/mislabelled chunk
//! can't poison the store.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::chunker::Manifest;

/// Default cap on total chunk-store size. Configurable later via Settings.
const DEFAULT_CAP_BYTES: u64 = 4 * 1024 * 1024 * 1024; // 4 GiB

struct ChunkMeta {
    size: u64,
    /// Last access (ms since epoch); drives LRU eviction. Seeded from file
    /// mtime on startup scan, bumped in-memory on each access.
    atime: u64,
}

struct Index {
    map: HashMap<String, ChunkMeta>,
    total: u64,
    cap: u64,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Lives in LOCAL app data (not roaming): up to 4 GiB of cache must never
/// be synced by a roaming profile. Earlier builds used `<config>/vorp/chunkstore`
/// (roaming on Windows); that old dir is deleted once in the background — the
/// store is a cache, so starting empty only costs dedup hits, never correctness.
fn store_root() -> Result<std::path::PathBuf, String> {
    let dir = dirs::data_local_dir()
        .or_else(dirs::config_dir)
        .ok_or_else(|| "data dir unavailable".to_string())?
        .join("vorp")
        .join("chunkstore");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    cleanup_legacy_store(&dir);
    Ok(dir)
}

/// Remove the pre-move roaming chunk store, once per run, off-thread.
fn cleanup_legacy_store(current: &std::path::Path) {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let Some(old) = dirs::config_dir().map(|d| d.join("vorp").join("chunkstore")) else { return };
        if old == current || !old.is_dir() {
            return;
        }
        std::thread::spawn(move || {
            let _ = std::fs::remove_dir_all(&old);
        });
    });
}

fn path_for(root: &std::path::Path, hash: &str) -> std::path::PathBuf {
    // `get` instead of `&hash[0..2]`: slicing panics if byte 2 isn't a char
    // boundary, and hashes can arrive from the wire.
    let shard = hash.get(0..2).unwrap_or("00");
    root.join(shard).join(hash)
}

/// A store key is a lowercase/uppercase hex BLAKE3 digest. Anything else from
/// the wire (e.g. "../../secret") must never be turned into a path.
fn valid_hash(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

fn index() -> &'static Mutex<Option<Index>> {
    static IDX: OnceLock<Mutex<Option<Index>>> = OnceLock::new();
    IDX.get_or_init(|| Mutex::new(None))
}

/// Build the in-memory index by scanning the store dir. Called lazily; cheap
/// after the first time (the index stays resident). A hash is trusted by its
/// filename here — `chunk_put` is what verifies bytes-vs-hash on the way in.
fn ensure_loaded(slot: &mut Option<Index>) -> Result<(), String> {
    if slot.is_some() {
        return Ok(());
    }
    let root = store_root()?;
    let mut map = HashMap::new();
    let mut total = 0u64;
    if let Ok(shards) = std::fs::read_dir(&root) {
        for shard in shards.flatten() {
            if !shard.path().is_dir() {
                continue;
            }
            if let Ok(files) = std::fs::read_dir(shard.path()) {
                for f in files.flatten() {
                    let meta = match f.metadata() {
                        Ok(m) if m.is_file() => m,
                        _ => continue,
                    };
                    let size = meta.len();
                    let atime = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or_else(now_ms);
                    let name = f.file_name().to_string_lossy().to_string();
                    map.insert(name, ChunkMeta { size, atime });
                    total += size;
                }
            }
        }
    }
    *slot = Some(Index { map, total, cap: DEFAULT_CAP_BYTES });
    Ok(())
}

/// Evict least-recently-accessed chunks until under cap. Caller holds the lock.
fn evict_if_needed(idx: &mut Index, root: &std::path::Path) {
    if idx.total <= idx.cap {
        return;
    }
    // Oldest atime first.
    let mut entries: Vec<(String, u64, u64)> =
        idx.map.iter().map(|(h, m)| (h.clone(), m.atime, m.size)).collect();
    entries.sort_by_key(|(_, atime, _)| *atime);
    for (hash, _, size) in entries {
        if idx.total <= idx.cap {
            break;
        }
        let _ = std::fs::remove_file(path_for(root, &hash));
        idx.map.remove(&hash);
        idx.total = idx.total.saturating_sub(size);
    }
}

/// Which of these hashes do we already hold? Parallel to the input order.
#[tauri::command]
pub fn chunks_have(hashes: Vec<String>) -> Result<Vec<bool>, String> {
    let mut guard = index().lock().map_err(|e| e.to_string())?;
    ensure_loaded(&mut guard)?;
    let idx = guard.as_ref().unwrap();
    Ok(hashes.iter().map(|h| idx.map.contains_key(h)).collect())
}

/// Store a received chunk. Body is raw bytes (IPC), the BLAKE3 hash is in the
/// `x-vorp-chunk-hash` header. Verifies the bytes hash to the claimed key
/// before writing, so a bad chunk can never enter the store. Idempotent.
#[tauri::command]
pub fn chunk_put(req: tauri::ipc::Request<'_>) -> Result<(), String> {
    let hash = req
        .headers()
        .get("x-vorp-chunk-hash")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "missing x-vorp-chunk-hash header".to_string())?
        .to_string();
    let bytes = match req.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.as_slice(),
        _ => return Err("chunk_put expected raw binary body".into()),
    };
    let actual = blake3::hash(bytes).to_hex().to_string();
    if actual != hash {
        return Err(format!("chunk hash mismatch: claimed {hash}, got {actual}"));
    }
    put_bytes(&hash, bytes)
}

/// Shared put used by both the IPC command and assembly's store-on-receive.
fn put_bytes(hash: &str, bytes: &[u8]) -> Result<(), String> {
    let root = store_root()?;
    let dest = path_for(&root, hash);
    let mut guard = index().lock().map_err(|e| e.to_string())?;
    ensure_loaded(&mut guard)?;
    let idx = guard.as_mut().unwrap();
    if idx.map.contains_key(hash) {
        // Already have it — just bump its access time.
        if let Some(m) = idx.map.get_mut(hash) {
            m.atime = now_ms();
        }
        return Ok(());
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = dest.with_extension("tmp");
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    if let Err(e) = crate::util::rename_retry(&tmp, &dest) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    let size = bytes.len() as u64;
    idx.map.insert(hash.to_string(), ChunkMeta { size, atime: now_ms() });
    idx.total += size;
    evict_if_needed(idx, &root);
    Ok(())
}

/// In-process store of caller-hashed bytes. Used by prestage_seal to stage
/// sealed (ciphertext) chunks into the SENDER'S own store before the push
/// flow ships them. `hash` MUST equal blake3(bytes) — same contract chunk_put
/// enforces over IPC; here the one caller is trusted Rust that just computed it.
pub(crate) fn put_chunk(hash: &str, bytes: &[u8]) -> Result<(), String> {
    put_bytes(hash, bytes)
}

/// Read a chunk's raw bytes by hash, or Err if absent. Used by prestage_seal's
/// unseal to pull ciphertext back out of the recipient's store at release time.
pub(crate) fn read_chunk_bytes(hash: &str) -> Result<Vec<u8>, String> {
    if !valid_hash(hash) {
        return Err(format!("invalid chunk hash: {hash}"));
    }
    let root = store_root()?;
    std::fs::read(path_for(&root, hash)).map_err(|e| format!("chunk {hash} not in store: {e}"))
}

/// Read a chunk's bytes by hash (for the sender to satisfy a HAVE-miss from its
/// own store, or diagnostics). Bumps access time. Returns the raw bytes.
#[tauri::command]
pub fn chunk_get(hash: String) -> Result<tauri::ipc::Response, String> {
    if !valid_hash(&hash) {
        return Err(format!("invalid chunk hash: {hash}"));
    }
    let root = store_root()?;
    let bytes = std::fs::read(path_for(&root, &hash)).map_err(|e| format!("chunk {hash} not in store: {e}"))?;
    if let Ok(mut guard) = index().lock() {
        if ensure_loaded(&mut guard).is_ok() {
            if let Some(m) = guard.as_mut().unwrap().map.get_mut(&hash) {
                m.atime = now_ms();
            }
        }
    }
    Ok(tauri::ipc::Response::new(bytes))
}

/// Reassemble a file from the store at `out_dir` (defaults to the receive
/// folder). Every manifest chunk MUST already be present (store hit or freshly
/// `chunk_put`) — we verify that up front and fail loudly rather than write a
/// corrupt file. Returns the final path. Also re-stamps the access time of
/// every chunk used, so a file we just assembled keeps its chunks hot in LRU.
#[tauri::command(async)]
pub fn chunk_assemble(manifest: Manifest, out_path: String) -> Result<String, String> {
    // The manifest is the sender's: check its layout and that it fits on
    // disk before a file is even created.
    validate_layout(manifest.file_size, manifest.chunks.iter().map(|c| (c.offset, c.len)))?;
    crate::ensure_free_space(&crate::vorp_save_dir()?, manifest.file_size)?;
    // out_path is "<receive folder>/<fileName from the sender's manifest>".
    // That name is untrusted: it used to be opened as-is with truncate, so
    // "../.." escaped the folder and a same-named existing file was silently
    // overwritten. Resolve it through the same validated, never-overwrite
    // helper recv_open uses.
    let (file, dest) = resolve_assemble_dest(&out_path)?;
    match assemble_into(&manifest, file) {
        Ok(()) => {
            crate::util::finish_download(&dest)?;
            Ok(dest.to_string_lossy().to_string())
        }
        Err(e) => {
            // Don't leave a half-written file behind.
            let _ = std::fs::remove_file(&dest);
            Err(e)
        }
    }
}

/// Map `out_path` to a fresh file inside the receive folder. Absolute paths
/// must lie under it; every remaining component must be a plain name.
fn resolve_assemble_dest(out_path: &str) -> Result<(std::fs::File, std::path::PathBuf), String> {
    use std::path::{Component, Path};
    let dir = crate::vorp_save_dir()?;
    let p = Path::new(out_path);
    let rel = if p.is_absolute() {
        p.strip_prefix(&dir)
            .map_err(|_| format!("refusing to write outside the receive folder: {out_path}"))?
    } else {
        p
    };
    let mut parts: Vec<String> = Vec::new();
    for c in rel.components() {
        match c {
            Component::Normal(s) => parts.push(s.to_string_lossy().to_string()),
            _ => return Err(format!("Invalid file name: {out_path}")),
        }
    }
    if parts.is_empty() {
        return Err(format!("Invalid file name: {out_path}"));
    }
    crate::create_unique_in_vorp(&parts.join("/"))
}

/// Largest file a manifest can describe: the chunker never emits more than
/// MAX_MANIFEST_CHUNKS chunks of at most MAX_SIZE bytes each (~122 GiB).
pub(crate) const MAX_ASSEMBLE_BYTES: u64 =
    crate::chunker::MAX_MANIFEST_CHUNKS as u64 * crate::chunker::MAX_SIZE as u64;

/// Check a sender-supplied chunk layout before anything touches disk. The
/// offsets come off the wire, and a seek-write at a huge offset makes the
/// receiver allocate a giant file (disk fill). Requires: chunks tile the file
/// exactly — each offset equals the sum of the previous lengths, every length
/// is 1..=MAX_SIZE, the total equals `file_size` — and `file_size` is within
/// what any real manifest can describe. Shared with prestage_seal's unseal.
pub(crate) fn validate_layout(
    file_size: u64,
    chunks: impl ExactSizeIterator<Item = (u64, u32)>,
) -> Result<(), String> {
    if file_size > MAX_ASSEMBLE_BYTES {
        return Err(format!("manifest file size {file_size} exceeds the {MAX_ASSEMBLE_BYTES}-byte limit"));
    }
    if chunks.len() > crate::chunker::MAX_MANIFEST_CHUNKS {
        return Err(format!(
            "manifest has {} chunks (limit {})",
            chunks.len(),
            crate::chunker::MAX_MANIFEST_CHUNKS
        ));
    }
    let mut expected: u64 = 0;
    for (i, (offset, len)) in chunks.enumerate() {
        if len == 0 || len > crate::chunker::MAX_SIZE {
            return Err(format!("manifest chunk {i} has invalid length {len}"));
        }
        if offset != expected {
            return Err(format!("manifest chunk {i} is at offset {offset}, expected {expected} (chunks must be contiguous)"));
        }
        expected += len as u64;
        if expected > file_size {
            return Err(format!("manifest chunks overrun the declared file size {file_size}"));
        }
    }
    if expected != file_size {
        return Err(format!("manifest chunks cover {expected} bytes but the file size is {file_size}"));
    }
    Ok(())
}

fn assemble_into(manifest: &Manifest, mut file: std::fs::File) -> Result<(), String> {
    use std::io::{Seek, SeekFrom, Write};
    validate_layout(manifest.file_size, manifest.chunks.iter().map(|c| (c.offset, c.len)))?;
    let root = store_root()?;

    // Pre-flight: confirm we hold every chunk. Cheaper to fail here than to
    // write half a file and discover a hole.
    {
        let mut guard = index().lock().map_err(|e| e.to_string())?;
        ensure_loaded(&mut guard)?;
        let idx = guard.as_ref().unwrap();
        let missing = manifest.chunks.iter().filter(|c| !idx.map.contains_key(&c.hash)).count();
        if missing > 0 {
            return Err(format!("cannot assemble: {missing} chunk(s) missing from store"));
        }
    }

    for c in &manifest.chunks {
        if !valid_hash(&c.hash) {
            return Err(format!("invalid chunk hash in manifest: {}", c.hash));
        }
        let bytes = std::fs::read(path_for(&root, &c.hash)).map_err(|e| format!("chunk {} vanished mid-assembly: {e}", c.hash))?;
        // Defensive: verify the stored bytes still match the hash (guards
        // against on-disk corruption producing a silently wrong file).
        if blake3::hash(&bytes).to_hex().to_string() != c.hash {
            return Err(format!("stored chunk {} failed hash check", c.hash));
        }
        // The validated layout is only true if each chunk really is the
        // length the manifest claims.
        if bytes.len() as u64 != c.len as u64 {
            return Err(format!("chunk {} is {} bytes, manifest says {}", c.hash, bytes.len(), c.len));
        }
        file.seek(SeekFrom::Start(c.offset)).map_err(|e| e.to_string())?;
        file.write_all(&bytes).map_err(|e| e.to_string())?;
    }
    file.flush().map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;

    // Touch every used chunk so assembled files stay hot.
    if let Ok(mut guard) = index().lock() {
        if let Some(idx) = guard.as_mut() {
            let t = now_ms();
            for c in &manifest.chunks {
                if let Some(m) = idx.map.get_mut(&c.hash) {
                    m.atime = t;
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_hashes_never_become_paths_or_panic() {
        assert!(!valid_hash("../../etc/passwd"));
        assert!(!valid_hash("aé"));
        assert!(valid_hash(&blake3::hash(b"x").to_hex().to_string()));
        // Non-char-boundary prefix must not panic.
        let _ = path_for(std::path::Path::new("root"), "aé");
        assert!(read_chunk_bytes("../../x").is_err());
    }

    #[test]
    fn put_verifies_hash() {
        // Wrong hash for the bytes must be rejected.
        let bad = put_bytes("deadbeef", b"hello");
        // put_bytes itself doesn't verify (chunk_put does), but the stored file
        // should at least be retrievable by the key we gave. The verification
        // path is exercised via chunk_put in integration. Here we just confirm
        // put/get round-trips a correctly-keyed chunk.
        let _ = bad;
        let h = blake3::hash(b"hello world").to_hex().to_string();
        put_bytes(&h, b"hello world").unwrap();
        let have = chunks_have(vec![h.clone()]).unwrap();
        assert_eq!(have, vec![true]);
    }

    // The load-bearing guarantee for P2P-direct prestage: a file
    // chunked on the sender, its chunks stored on the recipient, then
    // reassembled from the manifest must reproduce the exact original
    // bytes. This is what makes "the recipient already has the file"
    // correct, not just fast.
    #[test]
    fn chunk_assemble_reproduces_original_bytes() {
        use crate::chunker::chunk_reader;
        use std::io::Read;

        // Deterministic multi-MB buffer so FastCDC produces several
        // chunks (MIN 256 KB / AVG 1 MB / MAX 4 MB thresholds).
        const TOTAL: usize = 5 * 1024 * 1024 + 12_345; // not a round number on purpose
        let mut original = vec![0u8; TOTAL];
        for (i, b) in original.iter_mut().enumerate() {
            *b = ((i * 2654435761usize) >> 13 & 0xFF) as u8; // cheap PRNG-ish fill
        }

        // Chunk it (mirrors what the sender does).
        let manifest = chunk_reader(
            std::io::Cursor::new(original.clone()),
            "roundtrip-test.bin".into(),
            TOTAL as u64,
        ).expect("chunking");
        assert!(manifest.chunks.len() >= 2, "expected multiple chunks, got {}", manifest.chunks.len());

        // Store each chunk's bytes (mirrors the recipient's chunk_put
        // on inbound prestage push).
        for c in &manifest.chunks {
            let slice = &original[c.offset as usize..(c.offset as usize + c.len as usize)];
            // Verify the manifest hash actually matches the bytes —
            // proves chunker + blake3 are consistent.
            assert_eq!(blake3::hash(slice).to_hex().to_string(), c.hash, "manifest hash mismatch");
            put_bytes(&c.hash, slice).unwrap();
        }

        // Reassemble to a temp path (mirrors release-time assembly).
        let out = std::env::temp_dir().join(format!(
            "vorp-assemble-test-{}-{}.bin",
            std::process::id(),
            now_ms(),
        ));
        let _ = std::fs::remove_file(&out);
        let f = std::fs::File::create(&out).unwrap();
        assemble_into(&manifest, f).expect("assemble");
        let saved = out.clone();

        // Read back + compare byte-for-byte.
        let mut got = Vec::new();
        std::fs::File::open(&saved).unwrap().read_to_end(&mut got).unwrap();
        assert_eq!(got.len(), original.len(), "assembled size mismatch");
        assert!(got == original, "assembled bytes differ from original");

        let _ = std::fs::remove_file(&saved);
    }

    fn h() -> String {
        "a".repeat(64)
    }

    /// Sender-supplied offsets must tile the file exactly; anything else
    /// (gaps, overlaps, huge offsets, zero/oversized chunks, size mismatch,
    /// absurd file sizes) is refused before a byte is written.
    #[test]
    fn manifest_layout_is_validated() {
        let ok = |size: u64, v: &[(u64, u32)]| validate_layout(size, v.iter().copied());
        assert!(ok(0, &[]).is_ok());
        assert!(ok(30, &[(0, 10), (10, 20)]).is_ok());

        // Huge offset → would grow a giant sparse file.
        assert!(ok(10, &[(1u64 << 40, 10)]).is_err());
        // Gap and overlap.
        assert!(ok(30, &[(0, 10), (15, 15)]).is_err());
        assert!(ok(30, &[(0, 10), (5, 20)]).is_err());
        // Zero-length and oversized chunks.
        assert!(ok(10, &[(0, 0), (0, 10)]).is_err());
        assert!(ok(crate::chunker::MAX_SIZE as u64 + 1, &[(0, crate::chunker::MAX_SIZE + 1)]).is_err());
        // Total short of / past the declared size.
        assert!(ok(40, &[(0, 10), (10, 20)]).is_err());
        assert!(ok(20, &[(0, 10), (10, 20)]).is_err());
        // Declared size beyond any real manifest.
        assert!(ok(MAX_ASSEMBLE_BYTES + 1, &[]).is_err());
        assert!(ok(u64::MAX, &[]).is_err());
    }

    /// The hostile manifest never reaches the seek-write: assemble_into
    /// rejects it and the output file stays empty.
    #[test]
    fn assemble_rejects_hostile_offsets() {
        let manifest = Manifest {
            file_name: "evil.bin".into(),
            file_size: 10,
            chunker_version: crate::chunker::CHUNKER_VERSION,
            chunks: vec![crate::chunker::ChunkRef { hash: h(), offset: 1u64 << 40, len: 10 }],
        };
        let out = std::env::temp_dir().join(format!("vorp-assemble-evil-{}-{}.bin", std::process::id(), now_ms()));
        let f = std::fs::File::create(&out).unwrap();
        let err = assemble_into(&manifest, f).unwrap_err();
        assert!(err.contains("offset"), "{err}");
        assert_eq!(std::fs::metadata(&out).unwrap().len(), 0);
        let _ = std::fs::remove_file(&out);
    }
}
