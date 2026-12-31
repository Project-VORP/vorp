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

/// Incremental decoder for the chunked AEAD stream: feed it ciphertext as it
/// arrives, get plaintext chunks back. Peak buffer is one ciphertext chunk.
/// Tracks the plaintext total so a stream truncated at a chunk boundary
/// (which every per-chunk tag check accepts) or padded past the end is
/// rejected against the expected file size.
pub(crate) struct ChunkedDecryptor {
    cipher: Aes256Gcm,
    prefix: Vec<u8>,
    cipher_chunk_full: usize,
    buf: Vec<u8>,
    chunk_index: u64,
    written: u64,
    expected_size: Option<u64>,
}

impl ChunkedDecryptor {
    pub(crate) fn new(cipher: Aes256Gcm, prefix: Vec<u8>, chunk_plain_size: u32, expected_size: Option<u64>) -> Self {
        let cipher_chunk_full = chunk_plain_size as usize + TAG_LEN;
        Self {
            cipher,
            prefix,
            cipher_chunk_full,
            buf: Vec::with_capacity(cipher_chunk_full),
            chunk_index: 0,
            written: 0,
            expected_size,
        }
    }

    fn decrypt_one(&mut self, chunk: &[u8], what: &str) -> Result<Vec<u8>, String> {
        let nonce_bytes = build_nonce(&self.prefix, self.chunk_index)?;
        let plaintext = self
            .cipher
            .decrypt(Nonce::from_slice(&nonce_bytes), chunk)
            .map_err(|e| format!("decrypt failed at {what} {}: {e}", self.chunk_index))?;
        self.chunk_index += 1;
        self.written += plaintext.len() as u64;
        if let Some(exp) = self.expected_size {
            if self.written > exp {
                return Err(format!("decrypted data runs past the expected file size {exp}"));
            }
        }
        Ok(plaintext)
    }

    /// Append ciphertext; returns the plaintext of every full chunk now available.
    pub(crate) fn push(&mut self, bytes: &[u8]) -> Result<Vec<Vec<u8>>, String> {
        self.buf.extend_from_slice(bytes);
        let mut out = Vec::new();
        while self.buf.len() >= self.cipher_chunk_full {
            let chunk: Vec<u8> = self.buf.drain(..self.cipher_chunk_full).collect();
            out.push(self.decrypt_one(&chunk, "chunk")?);
        }
        Ok(out)
    }

    /// End of stream: decrypt the final (possibly short) chunk, then check
    /// the total. Even the last chunk has a 16-byte tag, so a remainder
    /// shorter than that is corrupt.
    pub(crate) fn finish(&mut self) -> Result<Option<Vec<u8>>, String> {
        let mut last = None;
        if !self.buf.is_empty() {
            if self.buf.len() < TAG_LEN {
                return Err(format!("trailing bytes too short for tag: {} < {}", self.buf.len(), TAG_LEN));
            }
            let chunk = std::mem::take(&mut self.buf);
            last = Some(self.decrypt_one(&chunk, "final chunk")?);
        }
        // Reject the success path if literally nothing got decrypted —
        // means the sender claimed a chunked AEAD stream but the
        // ciphertext was empty. Without this check a wrong-key /
        // chunk_plain_size mismatch could silently land a 0-byte
        // file as a "success".
        if self.chunk_index == 0 {
            return Err("received empty stream — transfer aborted".to_string());
        }
        if let Some(exp) = self.expected_size {
            if self.written != exp {
                return Err(format!(
                    "received {} of {} bytes — the encrypted file was cut short",
                    self.written, exp
                ));
            }
        }
        Ok(last)
    }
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
///
/// `expected_size` is the plaintext file size from the queue row. The
/// nonce scheme (prefix || index) has no final-chunk marker, so a
/// ciphertext cut off at a chunk boundary decrypts cleanly as a shorter
/// file; checking the total against `expected_size` is what catches that.
/// Optional only so older frontends keep working; pass it.
#[tauri::command]
pub async fn queue_download_decrypt_streaming(
    url: String,
    file_name: String,
    key_b64: String,
    nonce_prefix_b64: String,
    chunk_plain_size: u32,
    expected_size: Option<u64>,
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
    if let Some(n) = expected_size {
        crate::ensure_free_space(&crate::vorp_save_dir()?, n)?;
    }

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
        let mut dec = ChunkedDecryptor::new(cipher, prefix, chunk_plain_size, expected_size);

        while let Some(bytes) = stream.next_chunk().await? {
            for plaintext in dec.push(&bytes)? {
                file.write_all(&plaintext).await.map_err(|e| e.to_string())?;
            }
        }
        if let Some(plaintext) = dec.finish()? {
            file.write_all(&plaintext).await.map_err(|e| e.to_string())?;
        }

        file.flush().await.map_err(|e| e.to_string())?;
        // Durable before we report the file as received.
        file.sync_all().await.map_err(|e| e.to_string())?;
        Ok(())
    }
    .await;

    match inner {
        Ok(()) => {
            crate::util::finish_download(&dest)?;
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

#[cfg(test)]
mod tests {
    use super::*;

    const PREFIX: [u8; 4] = [9, 8, 7, 6];

    fn cipher() -> Aes256Gcm {
        Aes256Gcm::new_from_slice(&[3u8; 32]).unwrap()
    }

    /// Encrypt `pt` the way the sender's part uploads do: one AEAD chunk per
    /// `chunk` bytes, nonce = prefix || index, concatenated.
    fn seal(pt: &[u8], chunk: usize) -> Vec<u8> {
        let c = cipher();
        let mut out = Vec::new();
        for (i, part) in pt.chunks(chunk).enumerate() {
            let nonce = build_nonce(&PREFIX, i as u64).unwrap();
            out.extend(c.encrypt(Nonce::from_slice(&nonce), part).unwrap());
        }
        out
    }

    fn open(ct: &[u8], chunk: u32, expected: Option<u64>, feed: usize) -> Result<Vec<u8>, String> {
        let mut dec = ChunkedDecryptor::new(cipher(), PREFIX.to_vec(), chunk, expected);
        let mut got = Vec::new();
        for piece in ct.chunks(feed) {
            for p in dec.push(piece)? {
                got.extend(p);
            }
        }
        if let Some(p) = dec.finish()? {
            got.extend(p);
        }
        Ok(got)
    }

    fn data(n: usize) -> Vec<u8> {
        (0..n).map(|i| (i * 31 % 251) as u8).collect()
    }

    #[test]
    fn chunked_roundtrip_with_and_without_expected_size() {
        for n in [1usize, 99, 100, 101, 250, 300] {
            let pt = data(n);
            let ct = seal(&pt, 100);
            assert_eq!(open(&ct, 100, Some(n as u64), 37).unwrap(), pt, "n={n}");
            // Old callers that don't pass the size still decrypt (wire format unchanged).
            assert_eq!(open(&ct, 100, None, 64).unwrap(), pt, "n={n}");
        }
    }

    /// Dropping whole trailing chunks leaves every remaining tag valid; only
    /// the size check notices.
    #[test]
    fn truncation_at_chunk_boundary_is_rejected() {
        let pt = data(300);
        let ct = seal(&pt, 100);
        let cut = &ct[..2 * (100 + TAG_LEN)];
        let err = open(cut, 100, Some(300), 50).unwrap_err();
        assert!(err.contains("cut short"), "{err}");
        // A different declared size than what the stream holds also fails.
        assert!(open(&ct, 100, Some(301), 50).is_err());
        assert!(open(&ct, 100, Some(299), 50).is_err());
    }

    #[test]
    fn empty_and_garbage_tails_are_rejected() {
        assert!(open(&[], 100, Some(0), 10).is_err());
        let mut ct = seal(&data(100), 100);
        ct.extend([0u8; 5]);
        assert!(open(&ct, 100, Some(100), 10).is_err());
    }
}
