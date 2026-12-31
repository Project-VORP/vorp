//! prestage_seal.rs — withheld-key sealing for P2P-direct prestage.
//!
//! The plain P2P-direct prestage (prestage_p2p.rs) pushes PLAINTEXT chunks
//! into the recipient's chunkstore ahead of the click; the release message is
//! only an "assemble now" signal. That means the recipient physically holds
//! readable plaintext before the sender has committed to sending — the gap the
//! "key unlocks it on click" idea is pointing at.
//!
//! Sealing closes it. Each content chunk is AES-256-GCM encrypted with a
//! per-file random key BEFORE it leaves the sender. The recipient stores the
//! CIPHERTEXT — content-addressed by the ciphertext's OWN blake3 hash, so the
//! existing chunkstore/push/dedup machinery (which verifies bytes==hash on put)
//! works completely unchanged; it just happens to be moving ciphertext. The
//! recipient holds no key and no manifest, so the staged bytes are inert.
//!
//! On click, `prestage-p2p-release` carries the sealed manifest + the AES key
//! + nonce prefix. Only then can the recipient decrypt each chunk, verify it
//! against its plaintext hash, and assemble the file into ~/VORP. If the click
//! never comes, the ciphertext ages out of the chunkstore LRU having never been
//! decryptable, and the sender's key (held only in prestage-p2p.json) TTL-sweeps
//! at 24h — no key ever crosses the wire, so the stage stays sealed then dies.
//!
//! AEAD scheme is identical to queue_crypto.rs (shared `build_nonce`): 32-byte
//! key, 4-byte nonce prefix, nonce = prefix || (chunk_index u64 BE), ciphertext
//! = plaintext || 16-byte tag. Key + prefix are generated in JS
//! (crypto.getRandomValues) and passed in, mirroring the queue path — Rust
//! never invents key material.
//!
//! Dedup tradeoff (deliberate): a per-file random key means the ciphertext of a
//! given file differs every time it's sealed, so cross-file / cross-send chunk
//! dedup does NOT apply to sealed stages (same as the S3 prestage, which also
//! encrypts). That's the accepted cost of the seal. Delta-style dedup still
//! applies on the plaintext re-send path for files the recipient already holds
//! in the clear from a prior real transfer.

use serde::{Deserialize, Serialize};

use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};

/// One sealed chunk. `ct_hash` is what the recipient's chunkstore holds and
/// what the push/dedup path operates on; the rest is what release-time
/// decrypt + assemble needs.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedChunk {
    /// blake3 of the CIPHERTEXT (plaintext || tag). The chunkstore key.
    pub ct_hash: String,
    /// blake3 of the PLAINTEXT chunk. Verified after decrypt so a wrong key or
    /// corrupt ciphertext can't yield a silently-wrong file.
    pub pt_hash: String,
    /// Plaintext offset of this chunk in the output file.
    pub offset: u64,
    /// Plaintext length (ciphertext is this + 16-byte tag).
    pub pt_len: u32,
    /// 0-based chunk index; drives the GCM nonce (prefix || index).
    pub index: u64,
}

/// The sealed equivalent of chunker::Manifest. Emitted in the release message;
/// the recipient needs all of it (plus the key) to reconstruct the file.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedManifest {
    pub file_name: String,
    pub file_size: u64,
    pub chunker_version: u32,
    /// blake3 of the exact plaintext bytes sealed into `chunks`, computed
    /// during sealing so the caller never re-hashes a path that may have
    /// been edited mid-push. Optional for backwards compatibility.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_hash: Option<String>,
    pub chunks: Vec<SealedChunk>,
}

fn decode_key_and_prefix(key_b64: &str, nonce_prefix_b64: &str) -> Result<(Vec<u8>, Vec<u8>), String> {
    let key = B64.decode(key_b64).map_err(|e| format!("key decode: {e}"))?;
    if key.len() != 32 {
        return Err(format!("key must be 32 bytes, got {}", key.len()));
    }
    let prefix = B64.decode(nonce_prefix_b64).map_err(|e| format!("nonce decode: {e}"))?;
    if prefix.len() != 4 {
        return Err(format!("nonce prefix must be 4 bytes, got {}", prefix.len()));
    }
    Ok((key, prefix))
}

/// SENDER side. Chunk the file (FastCDC), AES-256-GCM-encrypt each chunk with
/// the supplied key + derived nonce, store each ciphertext chunk in THIS
/// machine's chunkstore keyed by its ciphertext hash, and return the sealed
/// manifest. The JS caller then runs the normal chunk-query/push flow over the
/// sealed manifest's `ct_hash`es to ship the ciphertext to the recipient, and
/// stashes the key + prefix + this manifest in the p2p-prestage record so the
/// release can hand them over on click.
///
/// Reads one plaintext chunk at a time — peak memory is one chunk, not the file.
#[tauri::command]
pub fn p2p_seal_file(
    file_path: String,
    key_b64: String,
    nonce_prefix_b64: String,
) -> Result<SealedManifest, String> {
    use std::io::{Read, Seek, SeekFrom};

    let (key, prefix) = decode_key_and_prefix(&key_b64, &nonce_prefix_b64)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| format!("key init: {e}"))?;

    let meta_file = std::fs::File::open(&file_path).map_err(|e| e.to_string())?;
    let size = meta_file.metadata().map_err(|e| e.to_string())?.len();
    let file_name = std::path::Path::new(&file_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file.bin")
        .to_string();

    // Chunk the plaintext exactly as the normal sender path does, so the
    // plaintext offsets/lengths in the sealed manifest are the real ones.
    let manifest =
        crate::chunker::chunk_reader(std::io::BufReader::new(meta_file), file_name.clone(), size)?;

    let mut file = std::fs::File::open(&file_path).map_err(|e| e.to_string())?;
    let mut hasher = blake3::Hasher::new();
    let mut sealed = Vec::with_capacity(manifest.chunks.len());
    for (i, c) in manifest.chunks.iter().enumerate() {
        file.seek(SeekFrom::Start(c.offset)).map_err(|e| e.to_string())?;
        let mut pt = vec![0u8; c.len as usize];
        file.read_exact(&mut pt).map_err(|e| e.to_string())?;
        hasher.update(&pt);

        let nonce = crate::queue_crypto::build_nonce(&prefix, i as u64)?;
        let ct = cipher
            .encrypt(Nonce::from_slice(&nonce), pt.as_slice())
            .map_err(|e| format!("encrypt chunk {i}: {e}"))?;
        let ct_hash = blake3::hash(&ct).to_hex().to_string();
        crate::chunkstore::put_chunk(&ct_hash, &ct)?;

        sealed.push(SealedChunk {
            ct_hash,
            pt_hash: c.hash.clone(),
            offset: c.offset,
            pt_len: c.len,
            index: i as u64,
        });
    }

    Ok(SealedManifest {
        file_name,
        file_size: size,
        chunker_version: manifest.chunker_version,
        file_hash: Some(hasher.finalize().to_hex().to_string()),
        chunks: sealed,
    })
}

/// RECIPIENT side, at release. Every sealed chunk's ciphertext must already be
/// in this machine's chunkstore (pushed during prestage). Decrypt each with the
/// released key + nonce, verify the plaintext against its hash, and write it at
/// its offset into a fresh file in ~/VORP. Fails loudly (and writes nothing on a
/// missing chunk; the partial file is removed on any mid-assembly error) rather
/// than materialize a corrupt or wrong file.
#[tauri::command(async)]
pub fn p2p_unseal_assemble(
    manifest: SealedManifest,
    key_b64: String,
    nonce_prefix_b64: String,
    file_name: Option<String>,
) -> Result<String, String> {
    use std::io::{Seek, SeekFrom, Write};

    let (key, prefix) = decode_key_and_prefix(&key_b64, &nonce_prefix_b64)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| format!("key init: {e}"))?;

    // The manifest arrives from the sender: chunks must tile the file exactly
    // and the file must fit on disk, or a hostile offset grows a giant file.
    crate::chunkstore::validate_layout(manifest.file_size, manifest.chunks.iter().map(|c| (c.offset, c.pt_len)))?;
    crate::ensure_free_space(&crate::vorp_save_dir()?, manifest.file_size)?;

    // Preflight: confirm we hold every ciphertext chunk before writing a byte.
    let ct_hashes: Vec<String> = manifest.chunks.iter().map(|c| c.ct_hash.clone()).collect();
    let have = crate::chunkstore::chunks_have(ct_hashes)?;
    let missing = have.iter().filter(|h| !**h).count();
    if missing > 0 {
        return Err(format!(
            "cannot unseal: {missing} of {} sealed chunk(s) missing from store — recipient likely evicted them; re-stage needed",
            manifest.chunks.len()
        ));
    }

    // Prefer the release filename (file may have been renamed without changing
    // content/hash), still through the same validated unique-name helper.
    let out_name = file_name
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(&manifest.file_name);
    let (file, dest) = crate::create_unique_in_vorp(out_name)?;

    let inner = move || -> Result<(), String> {
        let mut file = file;

        for c in &manifest.chunks {
            let ct = crate::chunkstore::read_chunk_bytes(&c.ct_hash)?;
            let nonce = crate::queue_crypto::build_nonce(&prefix, c.index)?;
            let pt = cipher
                .decrypt(Nonce::from_slice(&nonce), ct.as_slice())
                .map_err(|e| format!("decrypt chunk {}: {e} (wrong key or corrupt ciphertext)", c.index))?;
            if blake3::hash(&pt).to_hex().to_string() != c.pt_hash {
                return Err(format!("chunk {} plaintext hash mismatch after decrypt", c.index));
            }
            if pt.len() as u64 != c.pt_len as u64 {
                return Err(format!("chunk {} is {} bytes, manifest says {}", c.index, pt.len(), c.pt_len));
            }
            file.seek(SeekFrom::Start(c.offset)).map_err(|e| e.to_string())?;
            file.write_all(&pt).map_err(|e| e.to_string())?;
        }
        file.flush().map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        Ok(())
    };

    match inner() {
        Ok(()) => {
            crate::util::mark_downloaded(&dest);
            Ok(dest.to_string_lossy().to_string())
        }
        Err(e) => {
            // Don't leave a half-written stub in the user's VORP folder.
            let _ = std::fs::remove_file(&dest);
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn now_ns() -> u128 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    }

    /// Deterministic multi-MB buffer so FastCDC produces several chunks.
    fn make_buffer() -> Vec<u8> {
        const TOTAL: usize = 5 * 1024 * 1024 + 4_321;
        let mut v = vec![0u8; TOTAL];
        for (i, b) in v.iter_mut().enumerate() {
            *b = ((i.wrapping_mul(2654435761)) >> 13 & 0xFF) as u8;
        }
        v
    }

    fn write_temp(bytes: &[u8]) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("vorp-seal-src-{}-{}.bin", std::process::id(), now_ns()));
        std::fs::write(&p, bytes).unwrap();
        p
    }

    // 32-byte key + 4-byte prefix, base64. Fixed is fine for a test.
    fn key_prefix() -> (String, String) {
        let key = [7u8; 32];
        let prefix = [1u8, 2, 3, 4];
        (B64.encode(key), B64.encode(prefix))
    }

    /// The load-bearing guarantee: seal → (ciphertext lands in the store) →
    /// unseal with the key reproduces the exact original bytes in ~/VORP.
    #[test]
    fn seal_then_unseal_reproduces_original() {
        let original = make_buffer();
        let src = write_temp(&original);
        let (key, prefix) = key_prefix();

        let manifest = p2p_seal_file(src.to_string_lossy().to_string(), key.clone(), prefix.clone())
            .expect("seal");
        assert!(manifest.chunks.len() >= 2, "expected multiple chunks, got {}", manifest.chunks.len());
        assert_eq!(manifest.file_size, original.len() as u64);

        let saved = p2p_unseal_assemble(manifest, key, prefix, None).expect("unseal");
        let mut got = Vec::new();
        std::fs::File::open(&saved).unwrap().read_to_end(&mut got).unwrap();
        assert_eq!(got.len(), original.len(), "assembled size mismatch");
        assert!(got == original, "assembled bytes differ from original");

        let _ = std::fs::remove_file(&src);
        let _ = std::fs::remove_file(&saved);
    }

    /// The seal must actually protect: the same staged ciphertext must NOT
    /// decrypt under a different key. Proves the recipient can't open the stage
    /// without the released key.
    #[test]
    fn unseal_with_wrong_key_fails() {
        let original = make_buffer();
        let src = write_temp(&original);
        let (key, prefix) = key_prefix();

        let manifest = p2p_seal_file(src.to_string_lossy().to_string(), key, prefix.clone())
            .expect("seal");

        let wrong_key = B64.encode([9u8; 32]);
        let res = p2p_unseal_assemble(manifest, wrong_key, prefix, None);
        assert!(res.is_err(), "unseal with wrong key must fail, got {res:?}");
        assert!(res.unwrap_err().contains("decrypt"), "should fail at decrypt (GCM tag)");

        let _ = std::fs::remove_file(&src);
    }

    /// A stage missing even one ciphertext chunk must fail preflight, not write
    /// a holed file. Simulates the recipient having LRU-evicted a chunk before
    /// the release arrived.
    #[test]
    fn unseal_missing_chunk_fails() {
        let original = make_buffer();
        let src = write_temp(&original);
        let (key, prefix) = key_prefix();

        let mut manifest = p2p_seal_file(src.to_string_lossy().to_string(), key.clone(), prefix.clone())
            .expect("seal");
        // Point the last chunk at a ciphertext hash the store does not hold.
        let last = manifest.chunks.last_mut().unwrap();
        last.ct_hash = "0".repeat(64);

        let res = p2p_unseal_assemble(manifest, key, prefix, None);
        assert!(res.is_err(), "unseal with a missing chunk must fail");
        assert!(res.unwrap_err().contains("missing from store"));

        let _ = std::fs::remove_file(&src);
    }

    /// A released manifest whose offsets don't tile the declared file size
    /// (here: one chunk moved a terabyte out) must be refused before any
    /// file is created, not seek-written into a giant sparse file.
    #[test]
    fn unseal_rejects_hostile_layout() {
        let original = make_buffer();
        let src = write_temp(&original);
        let (key, prefix) = key_prefix();

        let manifest = p2p_seal_file(src.to_string_lossy().to_string(), key.clone(), prefix.clone())
            .expect("seal");

        let mut far = manifest.clone();
        far.chunks.last_mut().unwrap().offset = 1u64 << 40;
        let err = p2p_unseal_assemble(far, key.clone(), prefix.clone(), None).unwrap_err();
        assert!(err.contains("contiguous"), "{err}");

        let mut short = manifest.clone();
        short.file_size += 1;
        let err = p2p_unseal_assemble(short, key.clone(), prefix.clone(), None).unwrap_err();
        assert!(err.contains("file size"), "{err}");

        let mut huge = manifest;
        huge.file_size = u64::MAX;
        assert!(p2p_unseal_assemble(huge, key, prefix, None).is_err());

        let _ = std::fs::remove_file(&src);
    }

    /// Replacing the source path with a same-size edit after sealing must not
    /// bind version B's lookup hash to version A's sealed chunks.
    #[test]
    fn seal_file_hash_matches_sealed_bytes_after_same_size_edit() {
        let ver_a = make_buffer();
        let mut ver_b = ver_a.clone();
        ver_b[0] ^= 0xFF;
        assert_eq!(ver_a.len(), ver_b.len());
        let src = write_temp(&ver_a);
        let (key, prefix) = key_prefix();

        let sealed = p2p_seal_file(src.to_string_lossy().to_string(), key.clone(), prefix.clone())
            .expect("seal");
        let sealed_hash = sealed.file_hash.clone().expect("file_hash set");
        assert_eq!(sealed_hash, blake3::hash(&ver_a).to_hex().to_string());

        // Overwrite the source with same-size version B before recording.
        std::fs::write(&src, &ver_b).unwrap();
        let hash_b = blake3::hash(&ver_b).to_hex().to_string();
        assert_ne!(sealed_hash, hash_b);

        let rec = crate::prestage_p2p::P2pPrestageRecord {
            file_hash: sealed_hash.clone(),
            manifest: crate::chunker::Manifest {
                file_name: sealed.file_name.clone(),
                file_size: sealed.file_size,
                chunker_version: sealed.chunker_version,
                chunks: vec![],
            },
            mime_type: "application/octet-stream".into(),
            chunks_pushed: 0,
            chunks_total: 0,
            expires_at: 2000,
            enc: Some(crate::prestage_p2p::SealEnvelope {
                key,
                nonce_prefix: prefix,
                sealed_manifest: sealed,
            }),
            recipient_ids: vec!["alice".into()],
        };
        assert!(crate::prestage_p2p::find_match(&[rec.clone()], &hash_b, Some("alice"), 1000).is_none());
        assert!(crate::prestage_p2p::find_match(&[rec], &sealed_hash, Some("alice"), 1000).is_some());

        let _ = std::fs::remove_file(&src);
    }

    /// Renaming a staged file before sending must save under the release name.
    #[test]
    fn unseal_uses_release_file_name_when_given() {
        let original = make_buffer();
        let src = write_temp(&original);
        let (key, prefix) = key_prefix();

        let mut manifest = p2p_seal_file(src.to_string_lossy().to_string(), key.clone(), prefix.clone())
            .expect("seal");
        manifest.file_name = "draft.pdf".into();

        let saved = p2p_unseal_assemble(manifest, key, prefix, Some("final.pdf".into()))
            .expect("unseal");
        let saved_name = std::path::Path::new(&saved)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        assert!(saved_name.starts_with("final") && saved_name.ends_with(".pdf"), "got {saved_name}");
        assert_eq!(std::fs::read(&saved).unwrap(), original);

        let _ = std::fs::remove_file(&src);
        let _ = std::fs::remove_file(&saved);
    }
}
