//! Folder packing — collapse a whole directory tree into ONE archive so a
//! folder send is a single transfer instead of one P2P handshake per file.
//!
//! Why this exists: the old folder send looped `sendFileToFriend` once per
//! file. Each call did a full WebRTC negotiation (flow-request, 4 data
//! channels, ICE, teardown) — fine for 200 photos, catastrophic for a
//! source tree with 32k tiny files (the negotiation dwarfs the ~1 KB of
//! payload, turning a 32 MB folder into hours). Packing makes the folder a
//! single ~32 MB transfer that reuses the entire existing single-file
//! pipeline (P2P engine, queue fallback, progress, the avatar ring).
//!
//! Format (custom, dependency-free, streamable — no `tar`/`zip` crate to
//! avoid the native-linking traps that have bitten this toolchain):
//!
//!   magic  : 8 bytes  "VORPPK01"
//!   then repeated entries until EOF:
//!     relLen : u16 LE        length of the relative path in bytes
//!     rel    : relLen bytes  UTF-8, '/'-separated, NO folder-name prefix
//!     fLen   : u64 LE        file content length
//!     data   : fLen bytes    file content
//!
//! Packing and unpacking both stream in 256 KB chunks, so peak memory is one
//! buffer regardless of folder size. Every path from the wire is treated as
//! untrusted and validated against traversal before a byte is written.

use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};

const MAGIC: &[u8; 8] = b"VORPPK01";
const COPY_BUF: usize = 256 * 1024;

#[derive(serde::Serialize)]
pub struct PackResult {
    #[serde(rename = "archivePath")]
    pub archive_path: String,
    #[serde(rename = "folderName")]
    pub folder_name: String,
    #[serde(rename = "fileCount")]
    pub file_count: u64,
    #[serde(rename = "totalBytes")]
    pub total_bytes: u64,
    #[serde(rename = "archiveBytes")]
    pub archive_bytes: u64,
    /// Files/folders that couldn't be read (locked, permission denied) and
    /// were left out or truncated, as "<relative path> (<reason>)". Empty
    /// on a clean pack. The rest of the folder is still sent.
    pub skipped: Vec<String>,
}

/// What `pack_to` produced.
struct PackStats {
    file_count: u64,
    total_bytes: u64,
    skipped: Vec<String>,
}

/// Short, human reason for a file we couldn't read.
fn skip_reason(e: &io::Error) -> &'static str {
    // ERROR_SHARING_VIOLATION (32) / ERROR_LOCK_VIOLATION (33) on Windows.
    if cfg!(windows) && matches!(e.raw_os_error(), Some(32) | Some(33)) {
        return "locked by another app";
    }
    match e.kind() {
        io::ErrorKind::PermissionDenied => "permission denied",
        io::ErrorKind::NotFound => "deleted while packing",
        _ => "unreadable",
    }
}

#[derive(serde::Serialize)]
pub struct UnpackResult {
    #[serde(rename = "destDir")]
    pub dest_dir: String,
    #[serde(rename = "fileCount")]
    pub file_count: u64,
}

/// A relative path is safe to materialize only if every segment is a plain
/// name — no absolute root, no drive letter, no `..`/`.`/empty, no
/// backslash (we normalize to '/'). Rejects classic zip-slip payloads.
fn safe_rel(rel: &str) -> bool {
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\\') {
        return false;
    }
    #[cfg(target_os = "macos")]
    if rel.len() >= 1024 {
        return false;
    }
    for seg in rel.split('/') {
        if seg.is_empty() || seg == ".." || seg == "." || seg.contains(':') {
            return false;
        }
        // Windows: a segment that sanitizes to something else is either a
        // device name (CON, NUL, COM1 -- File::create would open the device),
        // has reserved chars, or a trailing dot/space that Windows silently
        // strips (so "a." would overwrite "a").
        if crate::sanitize_segment(seg) != seg {
            return false;
        }
    }
    true
}

/// Reduce a wire-supplied folder name to a single safe directory name.
/// The sender controls this string, so strip any path structure and take
/// the last real segment; never let it climb out of the save dir.
fn sanitize_folder(name: &str) -> String {
    let cleaned = name.replace('\\', "/");
    let leaf = cleaned
        .split('/')
        .filter(|s| !s.is_empty() && *s != "." && *s != ".." && !s.contains(':'))
        .last()
        .unwrap_or("folder");
    if leaf.is_empty() { "folder".to_string() } else { crate::sanitize_segment(leaf) }
}

/// Make a filesystem-safe stem for the temp archive file name.
fn sanitize_stem(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    if s.is_empty() { "folder".to_string() } else { s }
}

/// Core packer: walk `src` and write the archive to `archive_path`.
/// Streams each file; the entry header's declared length is honored exactly
/// (pad/truncate on a mid-pack size race or read error) so the archive
/// structure can never desync from its lengths. Files that can't be opened
/// (locked by another app, permission denied) are skipped and reported
/// instead of failing the whole pack; unreadable directories are reported
/// too. Only archive WRITE errors (disk full) abort.
fn pack_to(src: &Path, archive_path: &Path) -> Result<PackStats, String> {
    let out = File::create(archive_path).map_err(|e| e.to_string())?;
    let mut w = BufWriter::new(out);
    w.write_all(MAGIC).map_err(|e| e.to_string())?;

    let mut file_count: u64 = 0;
    let mut total_bytes: u64 = 0;
    let mut skipped: Vec<String> = Vec::new();
    let mut buf = vec![0u8; COPY_BUF];
    let zeros = [0u8; 8192];

    let rel_display = |p: &Path| -> String {
        p.strip_prefix(src)
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| p.to_string_lossy().to_string())
    };

    // Deterministic packing order is LOAD-BEARING for delta sync. Re-packing the
    // same folder must produce a byte-identical archive layout (aside from files
    // whose contents actually changed) so the receiver's content-addressed chunks
    // still line up on a re-send — otherwise a shift in walkdir's OS-readdir order
    // moves every subsequent byte and dedup silently collapses to 0%. Sorting
    // siblings by name gives a stable depth-first traversal across runs and
    // machines. (Adding/removing a file still only shifts bytes after it, which
    // FastCDC re-syncs past — but only if the surrounding order is stable.)
    for entry in walkdir::WalkDir::new(src)
        .sort_by(|a, b| a.file_name().cmp(b.file_name()))
        .into_iter()
    {
        let entry = match entry {
            Ok(e) => e,
            Err(e) => {
                // An unreadable directory (or entry): report it rather than
                // silently sending a folder with a hole in it.
                let what = e.path().map(|p| rel_display(p)).unwrap_or_default();
                let what = if what.is_empty() { ".".to_string() } else { what };
                let reason = e.io_error().map(skip_reason).unwrap_or("unreadable");
                skipped.push(format!("{} ({})", what, reason));
                continue;
            }
        };
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let rel = match path.strip_prefix(src) {
            Ok(r) => r,
            Err(_) => continue,
        };
        if rel.as_os_str().is_empty() {
            continue;
        }
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if !safe_rel(&rel_str) {
            skipped.push(format!("{} (name not allowed on Windows)", rel_str));
            continue;
        }
        let rel_bytes = rel_str.as_bytes();
        if rel_bytes.len() > u16::MAX as usize {
            skipped.push(format!("{} (path too long)", rel_str));
            continue;
        }
        // Open BEFORE writing the header: a locked file is skipped cleanly
        // without leaving a dangling entry in the archive.
        let mut f = match File::open(path) {
            Ok(f) => f,
            Err(e) => {
                skipped.push(format!("{} ({})", rel_str, skip_reason(&e)));
                continue;
            }
        };
        let len = match f.metadata() {
            Ok(m) => m.len(),
            Err(e) => {
                skipped.push(format!("{} ({})", rel_str, skip_reason(&e)));
                continue;
            }
        };

        w.write_all(&(rel_bytes.len() as u16).to_le_bytes()).map_err(|e| e.to_string())?;
        w.write_all(rel_bytes).map_err(|e| e.to_string())?;
        w.write_all(&len.to_le_bytes()).map_err(|e| e.to_string())?;

        let mut remaining = len;
        while remaining > 0 {
            let want = remaining.min(buf.len() as u64) as usize;
            let n = match f.read(&mut buf[..want]) {
                Ok(n) => n,
                Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    // Mid-file read failure (e.g. a byte-range lock): pad
                    // below and tell the user this file arrived incomplete.
                    skipped.push(format!("{} (incomplete: {})", rel_str, skip_reason(&e)));
                    break;
                }
            };
            if n == 0 {
                break; // file shrank since metadata; pad below
            }
            w.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            remaining -= n as u64;
        }
        // Honor the declared length exactly even if the file shrank or a
        // read failed mid-way, so the reader's framing stays aligned.
        while remaining > 0 {
            let chunk = remaining.min(zeros.len() as u64) as usize;
            w.write_all(&zeros[..chunk]).map_err(|e| e.to_string())?;
            remaining -= chunk as u64;
        }

        file_count += 1;
        total_bytes += len;
    }

    w.flush().map_err(|e| e.to_string())?;
    Ok(PackStats { file_count, total_bytes, skipped })
}

/// Core unpacker: read `archive_path` and materialize every entry under
/// `dest_root` (which must already exist). Returns the file count.
#[cfg(test)]
fn unpack_to(archive_path: &Path, dest_root: &Path) -> Result<u64, String> {
    #[cfg(target_os = "macos")]
    let root = crate::open_receive_dir(dest_root).map_err(|e| e.to_string())?;
    unpack_into(
        archive_path,
        dest_root,
        #[cfg(target_os = "macos")]
        &root,
    )
}

fn unpack_into(
    archive_path: &Path,
    dest_root: &Path,
    #[cfg(target_os = "macos")] root: &rustix::fd::OwnedFd,
) -> Result<u64, String> {
    let f = File::open(archive_path).map_err(|e| e.to_string())?;
    let mut r = BufReader::new(f);

    let mut magic = [0u8; 8];
    r.read_exact(&mut magic).map_err(|e| format!("read magic: {}", e))?;
    if &magic != MAGIC {
        return Err("not a VORP folder archive (bad magic)".to_string());
    }

    let mut file_count: u64 = 0;
    let mut buf = vec![0u8; COPY_BUF];

    while !r.fill_buf().map_err(|e| e.to_string())?.is_empty() {
        let mut len_b = [0u8; 2];
        r.read_exact(&mut len_b).map_err(|e| e.to_string())?;
        let plen = u16::from_le_bytes(len_b) as usize;
        let mut p_bytes = vec![0u8; plen];
        r.read_exact(&mut p_bytes).map_err(|e| e.to_string())?;
        let rel = String::from_utf8(p_bytes).map_err(|_| "bad path encoding in archive".to_string())?;
        if !safe_rel(&rel) {
            return Err(format!("unsafe path in archive: {}", rel));
        }

        let mut flen_b = [0u8; 8];
        r.read_exact(&mut flen_b).map_err(|e| e.to_string())?;
        let mut remaining = u64::from_le_bytes(flen_b);

        let rel_path = Path::new(&rel);
        let dest = dest_root.join(rel_path);
        #[cfg(target_os = "macos")]
        let out = {
            let parent = root.try_clone().map_err(|e| e.to_string())?;
            let parent = crate::open_receive_subdirs(parent, rel_path.parent().unwrap())
                .map_err(|e| e.to_string())?;
            crate::ensure_free_space_at(&parent, remaining)?;
            crate::create_receive_file_at(&parent, rel_path.file_name().unwrap())
                .map_err(|e| e.to_string())?
        };
        #[cfg(not(target_os = "macos"))]
        let out = {
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            File::create_new(&dest).map_err(|e| e.to_string())?
        };
        let mut bw = BufWriter::new(out);
        while remaining > 0 {
            let want = remaining.min(buf.len() as u64) as usize;
            let n = r.read(&mut buf[..want]).map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("archive truncated mid-file".to_string());
            }
            bw.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            remaining -= n as u64;
        }
        bw.flush().map_err(|e| e.to_string())?;
        #[cfg(target_os = "macos")]
        bw.get_ref().sync_all().map_err(|e| e.to_string())?;
        drop(bw);
        // Each extracted file came from someone else: tag it like a download.
        crate::util::mark_downloaded_checked(&dest)?;
        file_count += 1;
    }

    Ok(file_count)
}

/// Pack a folder into a temp `.vorpfolder` archive. The caller sends that
/// archive as a single file and deletes it afterwards.
// `async` attribute = run off the UI thread (sync commands block the window
// for the whole pack, which is minutes for a big folder).
#[tauri::command(async)]
pub fn pack_folder(folder_path: String) -> Result<PackResult, String> {
    let src = Path::new(&folder_path);
    if !src.is_dir() {
        return Err(format!("Not a directory: {}", folder_path));
    }
    let folder_name = src
        .file_name()
        .map(|f| f.to_string_lossy().to_string())
        .unwrap_or_else(|| "folder".to_string());

    // Unique temp path; Date/rand are unavailable here, so disambiguate by
    // probing for a free name.
    let stem = sanitize_stem(&folder_name);
    let mut archive_path: PathBuf = std::env::temp_dir();
    archive_path.push(format!("vorp-pack-{}.vorpfolder", stem));
    let mut i = 1u32;
    while archive_path.exists() {
        archive_path = std::env::temp_dir();
        archive_path.push(format!("vorp-pack-{}-{}.vorpfolder", stem, i));
        i += 1;
    }

    // A failed pack (unreadable/locked file, disk full) used to leave a
    // partial, possibly multi-GB archive in %TEMP% forever.
    let stats = match pack_to(src, &archive_path) {
        Ok(v) => v,
        Err(e) => {
            let _ = crate::util::remove_file_retry(&archive_path);
            return Err(e);
        }
    };
    let archive_bytes = fs::metadata(&archive_path).map(|m| m.len()).unwrap_or(0);

    Ok(PackResult {
        archive_path: archive_path.to_string_lossy().to_string(),
        folder_name,
        file_count: stats.file_count,
        total_bytes: stats.total_bytes,
        archive_bytes,
        skipped: stats.skipped,
    })
}

/// Unpack a received `.vorpfolder` archive into ~/VORP/<folderName>/ (with a
/// " (2)" suffix if that folder already exists), then return the dest dir.
/// The caller deletes the archive file afterwards.
#[tauri::command(async)]
pub fn unpack_folder(archive_path: String, folder_name: String) -> Result<UnpackResult, String> {
    let dir = crate::vorp_save_dir()?;
    let safe = sanitize_folder(&folder_name);
    let (dest_root, file_count) = unpack_in_selected_dir(Path::new(&archive_path), &dir, &safe)?;
    Ok(UnpackResult {
        dest_dir: dest_root.to_string_lossy().to_string(),
        file_count,
    })
}

fn folder_candidate(name: &str, attempt: usize) -> String {
    if attempt == 0 {
        name.into()
    } else {
        format!("{name} ({})", attempt + 1)
    }
}

#[cfg(not(target_os = "macos"))]
fn unpack_in_selected_dir(
    archive: &Path,
    dir: &Path,
    name: &str,
) -> Result<(PathBuf, u64), String> {
    for attempt in 0..1000 {
        let dest = dir.join(folder_candidate(name, attempt));
        match fs::create_dir(&dest) {
            Ok(()) => {
                return match unpack_into(archive, &dest) {
                    Ok(count) => Ok((dest, count)),
                    Err(error) => {
                        fs::remove_dir_all(&dest)
                            .map_err(|cleanup| format!("{error}; could not remove partial folder: {cleanup}"))?;
                        Err(error)
                    }
                };
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Err(format!("Could not find a free directory name for {name}"))
}

#[cfg(target_os = "macos")]
fn unpack_in_selected_dir(
    archive: &Path,
    dir: &Path,
    name: &str,
) -> Result<(PathBuf, u64), String> {
    use crate::ReceiveStage;
    use rustix::fs::{fstat, mkdirat, renameat_with, unlinkat, AtFlags, Mode, RenameFlags};
    use rustix::io::Errno;
    use std::ffi::OsStr;

    let parent = crate::open_receive_dir(dir).map_err(|e| e.to_string())?;
    let parent_stat = fstat(&parent).map_err(|e| e.to_string())?;
    let mut stage = format!(".vorp-unpack-{:032x}", rand::random::<u128>());
    mkdirat(&parent, stage.as_str(), Mode::RWXU).map_err(|e| e.to_string())?;
    let fd = crate::open_receive_child_dir(&parent, OsStr::new(&stage), false)
        .map_err(|e| e.to_string())?;
    let check_parent = || -> Result<(), String> {
        crate::open_receive_dir(dir)
            .and_then(fstat)
            .and_then(|current| ReceiveStage::same_inode(current, parent_stat))
            .map_err(|e| format!("Receive folder changed or is unavailable: {e}"))
    };
    let stage_matches = |entry: &str| {
        ReceiveStage::check_entry(&parent, OsStr::new(entry), &fd).is_ok()
    };

    let result = (|| {
        let count = unpack_into(archive, &dir.join(&stage), &fd)?;
        check_parent()?;
        if !stage_matches(&stage) {
            return Err("Archive staging folder changed while unpacking".into());
        }
        crate::util::mark_downloaded_checked(&dir.join(&stage))?;
        check_parent()?;
        for attempt in 0..1000 {
            let candidate = folder_candidate(name, attempt);
            if !stage_matches(&stage) {
                return Err("Archive staging folder changed while unpacking".into());
            }
            match renameat_with(&parent, stage.as_str(), &parent, candidate.as_str(), RenameFlags::NOREPLACE) {
                Ok(()) => {
                    stage = candidate;
                    check_parent()?;
                    if !stage_matches(&stage) {
                        return Err("Archive destination changed while unpacking".into());
                    }
                    return Ok((dir.join(&stage), count));
                }
                Err(Errno::EXIST) => {}
                Err(e) => return Err(e.to_string()),
            }
        }
        Err(format!("Could not find a free directory name for {name}"))
    })();

    if result.is_err() {
        let _ = clear_unpacked_dir(&fd);
        if stage_matches(&stage) {
            let _ = unlinkat(&parent, stage.as_str(), AtFlags::REMOVEDIR);
        }
    }
    result
}

#[cfg(target_os = "macos")]
fn clear_unpacked_dir(dir: &rustix::fd::OwnedFd) -> rustix::io::Result<()> {
    use rustix::fs::{unlinkat, AtFlags, Dir, FileType};
    use std::os::unix::ffi::OsStrExt;

    let mut entries = Dir::read_from(dir)?;
    while let Some(entry) = entries.read() {
        let entry = entry?;
        let name = entry.file_name();
        if matches!(name.to_bytes(), b"." | b"..") {
            continue;
        }
        if entry.file_type() == FileType::Directory {
            let name = std::ffi::OsStr::from_bytes(name.to_bytes());
            let child = crate::open_receive_child_dir(dir, name, false)?;
            clear_unpacked_dir(&child)?;
            crate::ReceiveStage::check_entry(dir, name, &child)?;
            unlinkat(dir, name, AtFlags::REMOVEDIR)?;
        } else {
            unlinkat(dir, name, AtFlags::empty())?;
        }
    }
    Ok(())
}

/// Cheap dir/file probe so the drag-drop handler can route a dropped path
/// (file → send as-is, directory → pack first) without reading any bytes.
#[tauri::command]
pub fn path_is_dir(path: String) -> bool {
    Path::new(&path).is_dir()
}

/// Delete a `.vorpfolder` archive (the transport wrapper) once it's been
/// sent or unpacked. Gated to the archive extension so a bug can't turn this
/// into an arbitrary-file delete.
#[tauri::command]
pub fn remove_temp_archive(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    let is_archive = p
        .extension()
        .map(|e| e.eq_ignore_ascii_case("vorpfolder"))
        .unwrap_or(false);
    if !is_archive {
        return Err("refusing to delete non-archive path".to_string());
    }
    if p.is_file() {
        // Antivirus often still has the fresh archive open; retry.
        crate::util::remove_file_retry(p).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_tmp(tag: &str) -> PathBuf {
        let mut p = std::env::temp_dir().canonicalize().unwrap();
        // Tests run single-threaded enough that pid+tag is unique; probe anyway.
        let mut n = 0u32;
        loop {
            let cand = p.join(format!("vorp-test-{}-{}-{}", tag, std::process::id(), n));
            if !cand.exists() {
                p = cand;
                break;
            }
            n += 1;
        }
        p
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn archive_rejects_symlink_escape() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let src = root.join("src");
        fs::create_dir_all(src.join("nested")).unwrap();
        fs::write(src.join("nested/data"), b"received").unwrap();
        let archive = root.join("archive.vorpfolder");
        pack_to(&src, &archive).unwrap();

        let dest = root.join("dest");
        fs::create_dir(&dest).unwrap();
        std::os::unix::fs::symlink(&root, dest.join("nested")).unwrap();
        assert!(unpack_to(&archive, &dest).is_err());
        assert!(!root.join("data").exists());
    }

    #[test]
    fn archive_extraction_preserves_existing_file() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let src = root.join("src");
        fs::create_dir(&src).unwrap();
        fs::write(src.join("data"), b"received").unwrap();
        let archive = root.join("archive.vorpfolder");
        pack_to(&src, &archive).unwrap();

        let dest = root.join("dest");
        fs::create_dir(&dest).unwrap();
        fs::write(dest.join("data"), b"original").unwrap();
        assert!(unpack_to(&archive, &dest).is_err());
        assert_eq!(fs::read(dest.join("data")).unwrap(), b"original");
    }

    #[test]
    fn archive_failure_removes_partial_output() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let src = root.join("src");
        fs::create_dir_all(src.join("nested")).unwrap();
        fs::write(src.join("nested/data"), b"received").unwrap();
        let archive = root.join("archive.vorpfolder");
        pack_to(&src, &archive).unwrap();
        let original = fs::read(&archive).unwrap();
        let mut truncated = original.clone();
        truncated.push(0);
        fs::write(&archive, truncated).unwrap();

        let dest = root.join("dest");
        fs::create_dir_all(dest.join("album")).unwrap();
        fs::write(dest.join("album/data"), b"original").unwrap();
        assert!(unpack_in_selected_dir(&archive, &dest, "album").is_err());
        assert_eq!(fs::read(dest.join("album/data")).unwrap(), b"original");
        assert_eq!(fs::read_dir(&dest).unwrap().count(), 1);

        fs::write(&archive, original).unwrap();
        let (published, count) = unpack_in_selected_dir(&archive, &dest, "album").unwrap();
        assert_eq!(count, 1);
        assert_eq!(published, dest.join("album (2)"));
        #[cfg(target_os = "macos")]
        {
            crate::util::verify_downloaded(&published).unwrap();
            crate::util::verify_downloaded(&published.join("nested/data")).unwrap();
        }
        assert_eq!(fs::read(published.join("nested/data")).unwrap(), b"received");
    }

    #[test]
    fn roundtrip_preserves_tree_and_bytes() {
        let src = unique_tmp("src");
        fs::create_dir_all(src.join("sub/deep")).unwrap();
        fs::write(src.join("a.txt"), b"hello").unwrap();
        fs::write(src.join("sub/b.bin"), vec![7u8; 100_000]).unwrap();
        fs::write(src.join("sub/deep/c.txt"), b"").unwrap(); // zero-byte file
        fs::write(src.join("sub/deep/d.dat"), b"\x00\x01\x02\xff").unwrap();

        let archive = unique_tmp("arc").with_extension("vorpfolder");
        let stats = pack_to(&src, &archive).unwrap();
        assert_eq!(stats.file_count, 4);
        assert_eq!(stats.total_bytes, 5 + 100_000 + 0 + 4);
        assert!(stats.skipped.is_empty(), "{:?}", stats.skipped);

        let dest = unique_tmp("dest");
        fs::create_dir_all(&dest).unwrap();
        let unpacked = unpack_to(&archive, &dest).unwrap();
        assert_eq!(unpacked, 4);

        assert_eq!(fs::read(dest.join("a.txt")).unwrap(), b"hello");
        assert_eq!(fs::read(dest.join("sub/b.bin")).unwrap(), vec![7u8; 100_000]);
        assert_eq!(fs::read(dest.join("sub/deep/c.txt")).unwrap(), Vec::<u8>::new());
        assert_eq!(fs::read(dest.join("sub/deep/d.dat")).unwrap(), b"\x00\x01\x02\xff");

        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_file(&archive);
        let _ = fs::remove_dir_all(&dest);
    }

    #[cfg(windows)]
    #[test]
    fn locked_file_is_skipped_and_reported() {
        use std::os::windows::fs::OpenOptionsExt;
        let src = unique_tmp("locksrc");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("ok.txt"), b"fine").unwrap();
        fs::write(src.join("locked.txt"), b"secret").unwrap();
        // share_mode(0): nobody else may open it while this handle lives.
        let _lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(src.join("locked.txt"))
            .unwrap();
        let archive = unique_tmp("lockarc").with_extension("vorpfolder");
        let stats = pack_to(&src, &archive).unwrap();
        assert_eq!(stats.file_count, 1);
        assert_eq!(stats.skipped.len(), 1, "{:?}", stats.skipped);
        assert!(stats.skipped[0].starts_with("locked.txt"), "{:?}", stats.skipped);

        let dest = unique_tmp("lockdest");
        fs::create_dir_all(&dest).unwrap();
        assert_eq!(unpack_to(&archive, &dest).unwrap(), 1);
        assert_eq!(fs::read(dest.join("ok.txt")).unwrap(), b"fine");
        drop(_lock);
        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_file(&archive);
        let _ = fs::remove_dir_all(&dest);
    }

    #[test]
    fn rejects_traversal_paths() {
        assert!(!safe_rel("../escape"));
        assert!(!safe_rel("/abs"));
        assert!(!safe_rel("a/../b"));
        assert!(!safe_rel("a\\b"));
        assert!(!safe_rel("C:/x"));
        assert!(!safe_rel(""));
        assert!(!safe_rel("CON"));
        assert!(!safe_rel("sub/nul.txt"));
        assert!(!safe_rel("COM1/x"));
        assert!(!safe_rel("trailing."));
        assert!(!safe_rel("q?.txt"));
        assert!(safe_rel("console.txt"));
        assert!(safe_rel("a/b/c.txt"));
        assert!(safe_rel("file.txt"));
    }

    #[test]
    fn sanitize_folder_strips_structure() {
        assert_eq!(sanitize_folder("../../etc"), "etc");
        assert_eq!(sanitize_folder("a/b/c"), "c");
        assert_eq!(sanitize_folder("C:/Windows"), "Windows");
        assert_eq!(sanitize_folder(""), "folder");
        assert_eq!(sanitize_folder("photos"), "photos");
        assert_eq!(sanitize_folder("CON"), "_CON");
    }

    #[test]
    fn bad_magic_is_rejected() {
        let bad = unique_tmp("bad").with_extension("bin");
        fs::write(&bad, b"NOTVORP!").unwrap();
        let dest = unique_tmp("baddest");
        fs::create_dir_all(&dest).unwrap();
        assert!(unpack_to(&bad, &dest).is_err());
        let _ = fs::remove_file(&bad);
        let _ = fs::remove_dir_all(&dest);
    }
}
