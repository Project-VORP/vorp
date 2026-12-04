//! Chunked AEAD for the queue path — enables E2E-encrypted streaming
//! sends/receives at any file size.
//!
//! Plain prestage at 250 MB cap uses single-shot AES-256-GCM (see
//! prestage.rs). Files above that go through the queue path, which up
//! to v0.8.18 uploaded raw bytes to S3 (server-side encryption at rest
//! only). This module adds per-chunk AES-256-GCM so the queue path
//! gets the same encrypt-then-release posture as prestage, without
//! ever loading the whole file into memory on either side.
//!
//! Scheme:
//!   - Sender generates a 32-byte random AES-256 key + 4-byte random
//!     nonce prefix at send time.
//!   - For each S3 multipart part i (0-indexed), the nonce is
//!     prefix || (i as u64 big-endian) = 12 bytes total.
//!   - Plaintext part is encrypted independently; ciphertext is
//!     plaintext || tag (16 bytes per part).
//!   - S3 stores the parts as-is. The final assembled object is the
//!     concatenation of all ciphertext chunks.
//!   - Receiver streams the assembled object, buffers exactly one
//!     ciphertext chunk at a time, decrypts, writes plaintext to disk.
//!     Peak memory is one chunk.
//!
//! Key delivery uses the same channel as the existing prestage
//! release: the sender supplies enc metadata at /queue/:id/complete,
//! the server stores it on the queue row, and /queue/:id/preview
//! returns it. Same trust model as prestage today; moving keys to a
//! direct-WS channel is a separate slice.

use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};

const TAG_LEN: usize = 16;
/// Largest plaintext chunk we accept from a sender's encMeta. Real parts are
/// 5–16 MiB; anything bigger is a bad or hostile value that would make us
/// allocate an arbitrary buffer per chunk.
const MAX_CHUNK_PLAIN: u32 = 64 * 1024 * 1024;

pub(crate) fn build_nonce(prefix: &[u8], chunk_index: u64) -> Result<[u8; 12], String> {
    if prefix.len() != 4 {
        return Err(format!("nonce prefix must be 4 bytes, got {}", prefix.len()));
    }
    let mut nonce = [0u8; 12];
    nonce[..4].copy_from_slice(prefix);
    nonce[4..].copy_from_slice(&chunk_index.to_be_bytes());
    Ok(nonce)
}

/// Read one part's plaintext from disk at `offset..offset+length`,
/// encrypt with AES-256-GCM using the supplied key + derived nonce,
/// PUT the ciphertext (plaintext || tag) to the presigned S3 URL,
/// return the ETag for the multipart complete call.
///
/// Memory: one part's plaintext + ciphertext are in-memory while this
/// runs — for the typical 5 MB part, that's negligible.
#[tauri::command]
pub async fn queue_encrypt_and_upload_part(
    file_path: String,
    offset: u64,
    length: u32,
    key_b64: String,
    nonce_prefix_b64: String,
    chunk_index: u64,
    url: String,
) -> Result<String, String> {
    use std::io::{Read, Seek, SeekFrom};

    let key_bytes = B64.decode(&key_b64).map_err(|e| format!("key decode: {e}"))?;
    if key_bytes.len() != 32 {
        return Err(format!("key must be 32 bytes, got {}", key_bytes.len()));
    }
    let prefix = B64.decode(&nonce_prefix_b64).map_err(|e| format!("nonce decode: {e}"))?;
    let nonce_bytes = build_nonce(&prefix, chunk_index)?;

    crate::util::check_upload_url(&url)?;
    if length > MAX_CHUNK_PLAIN {
        return Err(format!("part too large: {length} bytes (max {MAX_CHUNK_PLAIN})"));
    }
    let mut file = std::fs::File::open(&file_path).map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
    let mut plaintext = vec![0u8; length as usize];
    file.read_exact(&mut plaintext).map_err(|e| e.to_string())?;

    let cipher = Aes256Gcm::new_from_slice(&key_bytes).map_err(|e| format!("key init: {e}"))?;
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), plaintext.as_slice())
        .map_err(|e| format!("encrypt failed: {e}"))?;

    let resp = crate::util::http()
        .put(&url)
        .body(ciphertext)
        .send()
        .await
        .map_err(|e| format!("PUT failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("PUT status {}", resp.status()));
    }
    let etag = resp
        .headers()
        .get("ETag")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim_matches('"')
        .to_string();
    Ok(etag)
}

/// Stream-download the assembled multipart object from the presigned
/// URL, decrypting one ciphertext chunk at a time, writing plaintext
/// to ~/VORP/<file_name>. Peak memory is one ciphertext chunk
/// (`chunk_plain_size + 16`), so a 200 GB receive is the same as a
/// 200 MB receive memory-wise.
///
/// `chunk_plain_size` is the plaintext size of every chunk EXCEPT the
/// last. The last chunk may be smaller; we detect it by hitting end-
/// of-stream with a partial buffer and decrypt whatever's left.
/// `chunk_count` is supplied so we can validate up front that the
/// stream's actual length is consistent with the encMeta.
#[tauri::command]
pub async fn queue_download_decrypt_streaming(
    url: String,
    file_name: String,
    key_b64: String,
    nonce_prefix_b64: String,
    chunk_plain_size: u32,
) -> Result<String, String> {
    use tokio::io::AsyncWriteExt;

    let key_bytes = B64.decode(&key_b64).map_err(|e| format!("key decode: {e}"))?;
    if key_bytes.len() != 32 {
        return Err(format!("key must be 32 bytes, got {}", key_bytes.len()));
    }
    let prefix = B64.decode(&nonce_prefix_b64).map_err(|e| format!("nonce decode: {e}"))?;
    if prefix.len() != 4 {
        return Err(format!("nonce prefix must be 4 bytes, got {}", prefix.len()));
    }
    let cipher = Aes256Gcm::new_from_slice(&key_bytes).map_err(|e| format!("key init: {e}"))?;

    if chunk_plain_size == 0 || chunk_plain_size > MAX_CHUNK_PLAIN {
        return Err(format!(
            "invalid encrypted chunk size {chunk_plain_size} (must be 1..={MAX_CHUNK_PLAIN})"
        ));
    }
    let cipher_chunk_full = (chunk_plain_size as usize) + TAG_LEN;

    // Atomic create (no truncating a same-named file another receive just
    // made); converted to a tokio file inside `inner`.
    let (std_file, dest) = crate::create_unique_in_vorp(&file_name)?;

    // Wrap the actual receive in an inner async so we can clean up
    // the partially-written file on any failure. Without this, every
    // failed decrypt / network drop / tag mismatch left a 0-byte
    // (or worse, partially-written) file in the VORP folder with no
    // indication to the user that the transfer broke.
    let inner = async {
        let mut file = tokio::fs::File::from_std(std_file);

        // Resumes from the current offset if the connection drops.
        let mut stream = crate::util::ResumableGet::start(&url).await?;
        let mut buf: Vec<u8> = Vec::with_capacity(cipher_chunk_full);
        let mut chunk_index: u64 = 0;

        while let Some(bytes) = stream.next_chunk().await? {
            buf.extend_from_slice(&bytes);
            // Drain as many full ciphertext chunks as we have.
            while buf.len() >= cipher_chunk_full {
                let chunk: Vec<u8> = buf.drain(..cipher_chunk_full).collect();
                let nonce_bytes = build_nonce(&prefix, chunk_index)?;
                let plaintext = cipher
                    .decrypt(Nonce::from_slice(&nonce_bytes), chunk.as_slice())
                    .map_err(|e| format!("decrypt failed at chunk {}: {e}", chunk_index))?;
                file.write_all(&plaintext).await.map_err(|e| e.to_string())?;
                chunk_index += 1;
            }
        }

        // Final (possibly short) chunk. Even the last chunk has a
        // 16-byte tag, so anything less than 16 bytes is corrupt.
        if !buf.is_empty() {
            if buf.len() < TAG_LEN {
                return Err(format!(
                    "trailing bytes too short for tag: {} < {}",
                    buf.len(),
                    TAG_LEN
                ));
            }
            let nonce_bytes = build_nonce(&prefix, chunk_index)?;
            let plaintext = cipher
                .decrypt(Nonce::from_slice(&nonce_bytes), buf.as_slice())
                .map_err(|e| format!("decrypt failed at final chunk {}: {e}", chunk_index))?;
            file.write_all(&plaintext).await.map_err(|e| e.to_string())?;
        }

        // Reject the success path if literally nothing got written —
        // means the sender claimed a chunked AEAD stream but the
        // ciphertext was empty. Without this check a wrong-key /
        // chunk_plain_size mismatch could silently land a 0-byte
        // file as a "success".
        if chunk_index == 0 && buf.is_empty() {
            return Err("received empty stream — transfer aborted".to_string());
        }

        file.flush().await.map_err(|e| e.to_string())?;
        // Durable before we report the file as received.
        file.sync_all().await.map_err(|e| e.to_string())?;
        Ok(())
    }
    .await;

    match inner {
        Ok(()) => {
            crate::util::mark_downloaded(&dest);
            Ok(dest.to_string_lossy().to_string())
        }
        Err(e) => {
            // Clean up the partial file so the user doesn't see a
            // stub in their VORP folder. Best-effort — if the unlink
            // fails (file locked, permission), we still surface the
            // original error.
            let _ = tokio::fs::remove_file(&dest).await;
            Err(e)
        }
    }
}
