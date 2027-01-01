//! Small shared helpers: one HTTP client with sane timeouts, resumable
//! downloads, antivirus-tolerant rename/delete, Mark-of-the-Web, and URL
//! allow-listing for uploads.

use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

// ─── HTTP ───────────────────────────────────────────────────────────────────

/// The one reqwest client every command uses. No total timeout (a 50 GB
/// download legitimately takes hours) but: 15 s to connect, 60 s with no
/// bytes moving = dead, and TCP keepalive so NAT boxes don't silently drop a
/// long idle-looking stream.
pub fn http() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(60))
            .tcp_keepalive(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

/// The app's own S3 bucket(s) (QUEUE_BUCKET in apps/api and
/// workers/api/wrangler.toml). Presigned uploads may target only these.
const UPLOAD_BUCKETS: &[&str] = &["vorp-file-queue"];

/// "s3.amazonaws.com" or "s3.<region>.amazonaws.com" (region = a-z, 0-9, '-').
fn is_s3_endpoint(host: &str) -> bool {
    if host == "s3.amazonaws.com" {
        return true;
    }
    host.strip_prefix("s3.")
        .and_then(|h| h.strip_suffix(".amazonaws.com"))
        .map_or(false, |region| {
            !region.is_empty() && region.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

/// Uploads (presigned PUTs) may only go to OUR S3 bucket or our own API.
/// Any *.amazonaws.com used to pass, which includes buckets anyone can
/// create — so a compromised webview could exfiltrate a local file to an
/// attacker's bucket. Accepts virtual-hosted (`<bucket>.s3[.<region>].
/// amazonaws.com`) and path-style (`s3[.<region>].amazonaws.com/<bucket>/…`).
pub fn check_upload_url(url: &str) -> Result<(), String> {
    let u = reqwest::Url::parse(url).map_err(|_| "invalid upload URL".to_string())?;
    if u.scheme() != "https" {
        return Err("upload URL must be https".into());
    }
    if u.port().is_some() {
        return Err("upload URL must not set a port".into());
    }
    let host = u.host_str().unwrap_or("").to_ascii_lowercase();
    if host == "projectvorp.com" || host.ends_with(".projectvorp.com") {
        return Ok(());
    }
    let ok = if is_s3_endpoint(&host) {
        // Path-style: first path segment is the bucket.
        u.path_segments()
            .and_then(|mut s| s.next())
            .map_or(false, |b| UPLOAD_BUCKETS.contains(&b))
    } else {
        // Virtual-hosted: "<bucket>." prefix on an S3 endpoint.
        UPLOAD_BUCKETS.iter().any(|b| {
            host.strip_prefix(b)
                .and_then(|rest| rest.strip_prefix('.'))
                .map_or(false, is_s3_endpoint)
        })
    };
    if !ok {
        return Err(format!("upload host not allowed: {host}"));
    }
    Ok(())
}

/// How many times a dropped download is resumed before giving up.
const RESUME_ATTEMPTS: u32 = 5;

/// A GET body stream that survives connection drops: when the stream errors
/// it reconnects with `Range: bytes=<offset>-` and carries on. If the server
/// ignores the range (answers 200 with the full body) the already-delivered
/// prefix is skipped, so the caller always sees each byte exactly once.
pub struct ResumableGet {
    url: String,
    /// Bytes handed to the caller so far.
    offset: u64,
    /// Bytes still to discard from the current response (server ignored Range).
    skip: u64,
    total: Option<u64>,
    stream: Option<futures_util::stream::BoxStream<'static, reqwest::Result<bytes::Bytes>>>,
    failures: u32,
}

impl ResumableGet {
    /// Issue the first GET. Fails on connect error or non-2xx status.
    pub async fn start(url: &str) -> Result<Self, String> {
        let mut g = ResumableGet {
            url: url.to_string(),
            offset: 0,
            skip: 0,
            total: None,
            stream: None,
            failures: 0,
        };
        g.connect().await?;
        Ok(g)
    }

    /// Total body size if the server told us (Content-Length on the first
    /// response, or the Content-Range total on a resume).
    pub fn total(&self) -> Option<u64> { self.total }

    async fn connect(&mut self) -> Result<(), String> {
        use futures_util::StreamExt;
        let mut req = http().get(&self.url);
        if self.offset > 0 {
            req = req.header(reqwest::header::RANGE, format!("bytes={}-", self.offset));
        }
        let resp = req.send().await.map_err(|e| format!("GET failed: {e}"))?;
        let status = resp.status();
        if status == reqwest::StatusCode::PARTIAL_CONTENT && self.offset > 0 {
            self.skip = 0;
            if self.total.is_none() {
                self.total = resp
                    .headers()
                    .get(reqwest::header::CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.rsplit('/').next())
                    .and_then(|s| s.parse().ok());
            }
        } else if status.is_success() {
            // Full body (first request, or a server that ignores Range).
            self.skip = self.offset;
            if self.total.is_none() {
                self.total = resp.content_length();
            }
        } else if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE
            && self.total.map_or(false, |t| self.offset >= t)
        {
            // Everything was already delivered; the drop hit right at the end.
            self.stream = Some(futures_util::stream::empty().boxed());
            return Ok(());
        } else {
            return Err(format!("GET failed: {status}"));
        }
        self.stream = Some(resp.bytes_stream().boxed());
        Ok(())
    }

    /// Next piece of the body, `None` at the end.
    pub async fn next_chunk(&mut self) -> Result<Option<bytes::Bytes>, String> {
        use futures_util::StreamExt;
        loop {
            let item = match self.stream.as_mut() {
                Some(s) => s.next().await,
                None => None,
            };
            match item {
                Some(Ok(mut b)) => {
                    if self.skip > 0 {
                        let drop_n = (self.skip as usize).min(b.len());
                        self.skip -= drop_n as u64;
                        b = b.slice(drop_n..);
                        if b.is_empty() { continue; }
                    }
                    self.offset += b.len() as u64;
                    self.failures = 0;
                    return Ok(Some(b));
                }
                Some(Err(e)) => {
                    self.reconnect(e.to_string()).await?;
                }
                None => {
                    // Ended. If we know the size and fell short, the
                    // connection was cut cleanly mid-body: resume.
                    if let Some(t) = self.total {
                        if self.offset < t {
                            self.reconnect(format!("connection closed at {} of {} bytes", self.offset, t)).await?;
                            continue;
                        }
                    }
                    return Ok(None);
                }
            }
        }
    }

    async fn reconnect(&mut self, why: String) -> Result<(), String> {
        self.stream = None;
        loop {
            self.failures += 1;
            if self.failures > RESUME_ATTEMPTS {
                return Err(format!("download failed: {why}"));
            }
            tokio::time::sleep(Duration::from_millis(500u64 << self.failures.min(5))).await;
            match self.connect().await {
                Ok(()) => return Ok(()),
                Err(_) if self.failures < RESUME_ATTEMPTS => continue,
                Err(e) => return Err(format!("download failed: {why}; resume failed: {e}")),
            }
        }
    }
}

// ─── Files ──────────────────────────────────────────────────────────────────

/// rename() that rides out antivirus / indexer handles. Windows refuses to
/// replace a file another process has open (Defender scanning the fresh temp
/// file is the usual culprit), so retry a few times with backoff.
pub fn rename_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last = None;
    for i in 0..6u32 {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(e),
            Err(e) => last = Some(e),
        }
        if i < 5 {
            std::thread::sleep(Duration::from_millis(50 << i));
        }
    }
    Err(last.unwrap_or_else(|| std::io::Error::other("rename failed")))
}

/// remove_file() with the same retry policy. A missing file counts as done.
pub fn remove_file_retry(path: &Path) -> std::io::Result<()> {
    let mut last = None;
    for i in 0..6u32 {
        match std::fs::remove_file(path) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => last = Some(e),
        }
        if i < 5 {
            std::thread::sleep(Duration::from_millis(50 << i));
        }
    }
    Err(last.unwrap_or_else(|| std::io::Error::other("remove failed")))
}

/// Tag a file that came from someone else with the Internet zone
/// (Mark-of-the-Web), so SmartScreen / Office Protected View / Explorer treat
/// it like a browser download. Windows only; silently skipped on file
/// systems without alternate data streams (FAT32/exFAT USB sticks).
#[cfg(target_os = "windows")]
pub fn mark_downloaded(path: &Path) {
    let mut ads = path.as_os_str().to_owned();
    ads.push(":Zone.Identifier");
    let _ = std::fs::write(std::path::PathBuf::from(ads), b"[ZoneTransfer]\r\nZoneId=3\r\n");
}
/// Direct receives are marked at creation on macOS, before writing any bytes.
pub fn finish_download(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return verify_downloaded(path);
    #[cfg(not(target_os = "macos"))]
    mark_downloaded_checked(path)
}

#[cfg(not(target_os = "macos"))]
pub fn mark_downloaded_checked(path: &Path) -> Result<(), String> {
    mark_downloaded(path);
    Ok(())
}

#[cfg(target_os = "macos")]
const QUARANTINE_AGENT: &str = "VORP";

#[cfg(target_os = "macos")]
#[link(name = "CoreServices", kind = "framework")]
extern "C" {
    // Launch Services declares these as CFStrings, toll-free bridged to NSString.
    static kLSQuarantineAgentNameKey: &'static objc2_foundation::NSString;
    static kLSQuarantineTypeKey: &'static objc2_foundation::NSString;
    static kLSQuarantineTypeOtherDownload: &'static objc2_foundation::NSString;
}

#[cfg(target_os = "macos")]
fn quarantine_url(path: &Path) -> Result<objc2::rc::Retained<objc2_foundation::NSURL>, String> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt, ptr::NonNull};

    let metadata = path
        .symlink_metadata()
        .map_err(|error| format!("Could not inspect receive path for quarantine: {error}"))?;
    if !metadata.is_file() && !metadata.is_dir() {
        return Err("Quarantine requires a regular file or directory".into());
    }
    let path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| "Quarantine path contains a null byte")?;

    // Foundation copies the NUL-terminated filesystem representation during this call.
    Ok(unsafe {
        objc2_foundation::NSURL::fileURLWithFileSystemRepresentation_isDirectory_relativeToURL(
            NonNull::from(path.as_c_str()).cast(),
            metadata.is_dir(),
            None,
        )
    })
}

/// Write and verify quarantine metadata on a received file or directory.
#[cfg(target_os = "macos")]
pub fn mark_downloaded_checked(path: &Path) -> Result<(), String> {
    use objc2_foundation::{NSDictionary, NSString, NSURLQuarantinePropertiesKey};

    objc2::rc::autoreleasepool(|_| {
        let url = quarantine_url(path)?;
        let agent = NSString::from_str(QUARANTINE_AGENT);
        // The quarantine resource key accepts a dictionary of Launch Services properties.
        unsafe {
            let properties = NSDictionary::from_slices(
                &[kLSQuarantineAgentNameKey, kLSQuarantineTypeKey],
                &[&*agent, kLSQuarantineTypeOtherDownload],
            );
            url.setResourceValue_forKey_error(Some(&properties), NSURLQuarantinePropertiesKey)
        }
        .map_err(|error| format!("Could not set macOS quarantine metadata: {error}"))?;
        Ok::<_, String>(())
    })?;
    verify_downloaded(path)
}

#[cfg(target_os = "macos")]
pub fn verify_downloaded(path: &Path) -> Result<(), String> {
    use objc2_foundation::{NSDictionary, NSString, NSURLQuarantinePropertiesKey};

    objc2::rc::autoreleasepool(|_| {
        let url = quarantine_url(path)?;
        let mut value = None;
        // Use a fresh URL to check persisted metadata through Foundation.
        unsafe { url.getResourceValue_forKey_error(&mut value, NSURLQuarantinePropertiesKey) }
            .map_err(|error| format!("Could not read macOS quarantine metadata: {error}"))?;
        let properties = value
            .and_then(|value| value.downcast::<NSDictionary>().ok())
            .ok_or("macOS quarantine metadata is missing")?;
        let agent = properties
            .objectForKey(unsafe { kLSQuarantineAgentNameKey })
            .and_then(|value| value.downcast::<NSString>().ok());
        if agent.as_deref() != Some(&*NSString::from_str(QUARANTINE_AGENT)) {
            return Err("macOS quarantine agent was not persisted".into());
        }
        let kind = properties
            .objectForKey(unsafe { kLSQuarantineTypeKey })
            .and_then(|value| value.downcast::<NSString>().ok());
        if kind.as_deref() != Some(unsafe { kLSQuarantineTypeOtherDownload }) {
            return Err("macOS quarantine download type was not persisted".into());
        }
        Ok(())
    })
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub fn mark_downloaded(_path: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn quarantine_is_written_to_file_and_directory() {
        let fixture = tempfile::tempdir().unwrap();
        let directory = fixture.path().join("Example.app");
        std::fs::create_dir(&directory).unwrap();
        let file = directory.join("tést #.command");
        std::fs::write(&file, b"inert fixture").unwrap();
        let missing = fixture.path().join("missing");

        for path in [&directory, &file] {
            assert!(verify_downloaded(path).is_err());
            mark_downloaded_checked(path).unwrap();
            let mut attribute = [0; 256];
            let length =
                rustix::fs::getxattr(path, "com.apple.quarantine", &mut attribute[..]).unwrap();
            assert!(length > 0);
        }
        assert!(mark_downloaded_checked(&missing).is_err());
        std::os::unix::fs::symlink(&file, &missing).unwrap();
        assert!(mark_downloaded_checked(&missing).is_err());
        assert_eq!(std::fs::read(&file).unwrap(), b"inert fixture");
    }

    #[test]
    fn upload_url_allow_list() {
        assert!(check_upload_url("https://vorp-file-queue.s3.us-east-1.amazonaws.com/x?sig=1").is_ok());
        assert!(check_upload_url("https://vorp-file-queue.s3.amazonaws.com/q/a.bin").is_ok());
        assert!(check_upload_url("https://s3.us-east-1.amazonaws.com/vorp-file-queue/x?sig=1").is_ok());
        assert!(check_upload_url("https://s3.amazonaws.com/vorp-file-queue/x").is_ok());
        assert!(check_upload_url("https://projectvorp.com/api/x").is_ok());
        assert!(check_upload_url("http://vorp-file-queue.s3.amazonaws.com/x").is_err());
        // Someone else's bucket on real S3 hosts.
        assert!(check_upload_url("https://vorp-bucket.s3.us-east-1.amazonaws.com/x").is_err());
        assert!(check_upload_url("https://attacker.s3.amazonaws.com/x").is_err());
        assert!(check_upload_url("https://s3.us-east-1.amazonaws.com/attacker/vorp-file-queue/x").is_err());
        assert!(check_upload_url("https://vorp-file-queue-evil.s3.amazonaws.com/x").is_err());
        assert!(check_upload_url("https://evil.vorp-file-queue.s3.amazonaws.com/x").is_err());
        // Other AWS services / lookalike hosts.
        assert!(check_upload_url("https://vorp-file-queue.execute-api.us-east-1.amazonaws.com/x").is_err());
        assert!(check_upload_url("https://vorp-file-queue.s3.us-east-1.amazonaws.com.evil.com/x").is_err());
        assert!(check_upload_url("https://vorp-file-queue.s3.amazonaws.com:8443/x").is_err());
        assert!(check_upload_url("https://s3.amazonaws.com/").is_err());
        assert!(check_upload_url("https://evil.com/x").is_err());
        assert!(check_upload_url("https://amazonaws.com.evil.com/x").is_err());
        assert!(check_upload_url("https://evilprojectvorp.com/x").is_err());
        assert!(check_upload_url("file:///C:/x").is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn motw_is_written() {
        let p = std::env::temp_dir().join(format!("vorp-motw-{}.txt", std::process::id()));
        std::fs::write(&p, b"x").unwrap();
        mark_downloaded(&p);
        let mut ads = p.as_os_str().to_owned();
        ads.push(":Zone.Identifier");
        let got = std::fs::read_to_string(std::path::PathBuf::from(ads)).unwrap_or_default();
        assert!(got.contains("ZoneId=3"));
        let _ = std::fs::remove_file(&p);
    }
}
