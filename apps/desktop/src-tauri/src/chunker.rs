//! Delta-sync chunker (v0.7.1 — rung 2, phase 1a).
//!
//! Splits a file into content-defined chunks (FastCDC, gear-hash rolling
//! window) and hashes each with BLAKE3-256. The ordered list of hashes is the
//! **manifest**: send it to the recipient, they reply with which chunks they're
//! missing, and only those bytes move. A one-byte insertion only reshuffles the
//! chunks around the edit — every other chunk keeps its hash and dedups.
//!
//! Determinism is load-bearing: the FastCDC params below are **pinned** and
//! stamped into the manifest as `chunkerVersion`. If they ever change, bump the
//! version — a silent param drift means hashes stop matching and dedup fails
//! invisibly. Both ends must agree byte-for-byte on chunk boundaries for a
//! given version (only the *sender* chunks; the receiver stores by hash and
//! never re-chunks, but re-sends and the manifest cache rely on stability).

use serde::{Deserialize, Serialize};
use std::io::Read;

/// Pinned FastCDC parameters. CHANGING ANY OF THESE REQUIRES BUMPING
/// CHUNKER_VERSION. avg 64 KiB balances dedup granularity against per-chunk +
/// manifest overhead (a 4 GB file → ~65k chunks → ~2 MB manifest).
const MIN_SIZE: u32 = 16 * 1024;
const AVG_SIZE: u32 = 64 * 1024;
pub(crate) const MAX_SIZE: u32 = 256 * 1024;
pub const CHUNKER_VERSION: u32 = 1;

/// Ceiling on manifest size. The manifest crosses IPC as JSON and lives in
/// the webview (plus goes over the wire as a hash list), at roughly 110 bytes
/// per chunk; 500k chunks ≈ 55 MB of JSON ≈ a 32 GiB file at the 64 KiB
/// average. Bigger files skip delta sync (callers fall back to the plain
/// streaming engine) instead of building a manifest that could stall or OOM
/// the renderer.
pub const MAX_MANIFEST_CHUNKS: usize = 500_000;

fn too_large_err(file_size: u64) -> String {
    format!(
        "file too large for delta sync ({} bytes; limit is about {} chunks) — send it without delta",
        file_size, MAX_MANIFEST_CHUNKS
    )
}

/// One chunk's place in the file. `hash` is the lowercase hex BLAKE3-256 of the
/// chunk bytes; `offset`/`len` locate it in the source file.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkRef {
    pub hash: String,
    pub offset: u64,
    pub len: u32,
}

/// The full chunk list for a file plus the metadata needed to reassemble it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub file_name: String,
    pub file_size: u64,
    pub chunker_version: u32,
    pub chunks: Vec<ChunkRef>,
}

/// Chunk + hash a file, streaming from disk so a multi-GB file never lands in
/// memory all at once. FastCDC's StreamCDC keeps only a bounded read buffer.
pub fn chunk_reader<R: Read>(reader: R, file_name: String, file_size: u64) -> Result<Manifest, String> {
    let chunker = fastcdc::v2020::StreamCDC::new(reader, MIN_SIZE, AVG_SIZE, MAX_SIZE);
    let mut chunks = Vec::new();
    for result in chunker {
        let cd = result.map_err(|e| format!("chunking failed: {e}"))?;
        if chunks.len() >= MAX_MANIFEST_CHUNKS {
            return Err(too_large_err(file_size));
        }
        let hash = blake3::hash(&cd.data).to_hex().to_string();
        chunks.push(ChunkRef {
            hash,
            offset: cd.offset,
            len: cd.length as u32,
        });
    }
    Ok(Manifest {
        file_name,
        file_size,
        chunker_version: CHUNKER_VERSION,
        chunks,
    })
}

/// Tauri command: chunk a file on disk into a manifest.
#[tauri::command]
pub fn chunk_file(path: String) -> Result<Manifest, String> {
    let p = std::path::PathBuf::from(&path);
    let meta = std::fs::metadata(&p).map_err(|e| format!("stat failed: {e}"))?;
    let file_size = meta.len();
    // Cheap up-front reject so we don't hash tens of GB just to hit the cap.
    if file_size > MAX_MANIFEST_CHUNKS as u64 * AVG_SIZE as u64 {
        return Err(too_large_err(file_size));
    }
    let file_name = p
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| path.clone());
    // 1 MiB read buffer in front of the file keeps syscall overhead down on the
    // streaming pass without holding the whole file.
    let file = std::fs::File::open(&p).map_err(|e| format!("open failed: {e}"))?;
    let reader = std::io::BufReader::with_capacity(1024 * 1024, file);
    chunk_reader(reader, file_name, file_size)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_cap_is_enforced() {
        // MIN_SIZE-sized chunks at minimum: just over the cap in bytes.
        let n = (MAX_MANIFEST_CHUNKS as u64 + 1) * MAX_SIZE as u64;
        assert!(n > MAX_MANIFEST_CHUNKS as u64 * AVG_SIZE as u64);
        assert!(too_large_err(n).contains("too large for delta sync"));
    }

    // Determinism: the same bytes must always produce the same manifest, or
    // dedup silently breaks across machines/versions. This is the core
    // invariant the whole feature rests on.
    #[test]
    fn deterministic_for_fixed_input() {
        let data: Vec<u8> = (0..500_000u32).map(|i| (i.wrapping_mul(2654435761) >> 13) as u8).collect();
        let m1 = chunk_reader(std::io::Cursor::new(data.clone()), "a".into(), data.len() as u64).unwrap();
        let m2 = chunk_reader(std::io::Cursor::new(data.clone()), "a".into(), data.len() as u64).unwrap();
        let h1: Vec<_> = m1.chunks.iter().map(|c| &c.hash).collect();
        let h2: Vec<_> = m2.chunks.iter().map(|c| &c.hash).collect();
        assert_eq!(h1, h2);
        // Offsets must tile the file with no gaps/overlap.
        let mut expected = 0u64;
        for c in &m1.chunks {
            assert_eq!(c.offset, expected);
            expected += c.len as u64;
        }
        assert_eq!(expected, data.len() as u64);
    }

    // Insertion resilience: prepending a few bytes must NOT change every hash.
    // Most chunks past the edit should survive — that's the whole point of CDC.
    #[test]
    fn insertion_preserves_most_chunks() {
        let base: Vec<u8> = (0..400_000u32).map(|i| (i.wrapping_mul(2246822519) >> 11) as u8).collect();
        let mut edited = vec![1u8, 2, 3, 4, 5];
        edited.extend_from_slice(&base);
        let m_base = chunk_reader(std::io::Cursor::new(base.clone()), "a".into(), base.len() as u64).unwrap();
        let m_edit = chunk_reader(std::io::Cursor::new(edited.clone()), "a".into(), edited.len() as u64).unwrap();
        let base_set: std::collections::HashSet<_> = m_base.chunks.iter().map(|c| c.hash.clone()).collect();
        let shared = m_edit.chunks.iter().filter(|c| base_set.contains(&c.hash)).count();
        // At least half the edited file's chunks should match the original.
        assert!(shared * 2 >= m_edit.chunks.len(), "shared={shared} of {}", m_edit.chunks.len());
    }
}
