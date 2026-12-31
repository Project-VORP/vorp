use tauri::{
    Emitter,
    Manager,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    WindowEvent,
};

#[cfg(target_os = "windows")]
mod drive;

mod outbox;
mod chunker;
mod chunkstore;
mod folder_archive;
mod prestage;
mod prestage_p2p;
mod queue_crypto;
#[cfg(target_os = "windows")]
mod toast;
mod watcher;
mod chat_windows;
mod onnx_predictor;
mod prestage_seal;
mod agent_live;
mod bridge;
mod taskbar_overlay;
mod term;
mod util;
pub use term::term_view_main;

#[cfg(target_os = "windows")]
fn register_context_menu() {
    use winreg::enums::*;
    use winreg::RegKey;

    let exe_path = std::env::current_exe().unwrap_or_default();
    let exe_str = exe_path.to_string_lossy().to_string();
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);

    // Clean up ALL old registry entries
    let old_keys = [
        r"Software\Classes\*\shell\VorpIt",
        r"Software\Classes\*\shell\Vorp it",
        r"Software\Classes\*\shell\SendToVORP",
        r"Software\Classes\*\shell\VORP",
        r"Software\Classes\Directory\shell\VorpIt",
        r"Software\Classes\Directory\shell\Vorp it",
        r"Software\Classes\Directory\shell\SendToVORP",
        r"Software\Classes\Directory\shell\VORP",
        r"Software\Classes\VORPMenu",
        r"Software\Classes\VORPDirMenu",
        r"Software\Classes\VORPSendFriend",
        r"Software\Classes\VORPSendGroup",
    ];
    for old_key in &old_keys {
        let _ = hkcu.delete_subkey_all(old_key);
    }

    // ---- "Send to Friend" submenu stored separately ----
    // Referenced by ExtendedSubCommandsKey from b_SendFriend below.
    // Starts empty — friends are added by update_quick_send_registry().
    let _ = hkcu.create_subkey(r"Software\Classes\VORPSendFriend");
    // Drop the legacy Send-to-Group key so existing installs no longer
    // surface it.
    let _ = hkcu.delete_subkey_all(r"Software\Classes\VORPSendGroup");

    // ---- Files context menu ----
    if let Ok((key, _)) = hkcu.create_subkey(r"Software\Classes\*\shell\VORP") {
        let _ = key.set_value("MUIVerb", &"VORP");
        let _ = key.set_value("Icon", &exe_str);
        let _ = key.set_value("SubCommands", &"");

        // Send to Friend — cascading submenu pointing to VORPSendFriend
        if let Ok((sub, _)) = key.create_subkey(r"shell\b_SendFriend") {
            let _ = sub.set_value("MUIVerb", &"Send to Friend");
            let _ = sub.set_value("Icon", &exe_str);
            let _ = sub.set_value("ExtendedSubCommandsKey", &"VORPSendFriend");
        }
        // Send to Phone — feature not built yet; launches the app which
        // shows a "coming soon" toast (--send-to-phone). Direct command
        // (no submenu) since there's nothing to pick yet.
        if let Ok((sub, _)) = key.create_subkey(r"shell\c_SendPhone") {
            let _ = sub.set_value("MUIVerb", &"Send to Phone");
            let _ = sub.set_value("Icon", &exe_str);
            if let Ok((cmd, _)) = sub.create_subkey("command") {
                let _ = cmd.set_value("", &format!("\"{}\" --send-to-phone \"%1\"", exe_str));
            }
        }
        // Drop legacy entries from previous installs (GenCode in v0.6.38,
        // Vault / SendGroup / Link earlier).
        let _ = key.delete_subkey_all(r"shell\a_GenCode");
        let _ = key.delete_subkey_all(r"shell\c_SendGroup");
        let _ = key.delete_subkey_all(r"shell\d_Vault");
        let _ = key.delete_subkey_all(r"shell\e_Link");
    }

    // Directory context menu was previously a VORP cascade with
    // "Generate Code" and "Store to Vault" entries. v0.6.38 removed
    // Generate Code (per user request) and Vault was removed earlier,
    // leaving an empty cascade. Rip the whole VORP entry from
    // directory shell — better to have no entry than an empty one.
    // Will come back when we wire right-click → Send to Friend for
    // folders (needs zip-then-send glue).
    let _ = hkcu.delete_subkey_all(r"Software\Classes\Directory\shell\VORP");
}

/// Update the "Send to Friend" submenu registry entries with the given friends.
/// Called from the frontend whenever Quick Send contacts change.
#[cfg(target_os = "windows")]
fn update_quick_send_registry(friends: Vec<(String, String)>) {
    use winreg::enums::*;
    use winreg::RegKey;

    let exe_path = std::env::current_exe().unwrap_or_default();
    let exe_str = exe_path.to_string_lossy().to_string();
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);

    // Update in place rather than wipe-and-recreate: Explorer reads this
    // key whenever the context menu opens, and a delete-then-rebuild
    // leaves a window where "Send to Friend" renders empty or half-built.
    // Overwrite the wanted entries first, then prune only the stale ones.
    if let Ok((menu_key, _)) = hkcu.create_subkey(r"Software\Classes\VORPSendFriend") {
        let mut wanted: Vec<String> = Vec::new();
        for (i, (friend_id, username)) in friends.iter().enumerate() {
            let verb = format!("f{}_{}", i, friend_id.chars().take(8).collect::<String>());
            if let Ok((sub, _)) = menu_key.create_subkey(format!(r"shell\{}", verb)) {
                let _ = sub.set_value("MUIVerb", &username.as_str());
                let _ = sub.set_value("Icon", &exe_str);
                if let Ok((cmd, _)) = sub.create_subkey("command") {
                    let _ = cmd.set_value("", &format!(
                        "\"{}\" --send-to-friend-id {} \"%1\"",
                        exe_str, friend_id
                    ));
                }
            }
            wanted.push(verb);
        }
        if let Ok(shell) = menu_key.open_subkey_with_flags("shell", KEY_ALL_ACCESS) {
            let stale: Vec<String> = shell
                .enum_keys()
                .filter_map(|k| k.ok())
                .filter(|k| !wanted.iter().any(|w| w.eq_ignore_ascii_case(k)))
                .collect();
            for k in stale {
                let _ = shell.delete_subkey_all(&k);
            }
        }
    }
}

#[derive(serde::Deserialize)]
struct QuickSendEntry {
    id: String,
    name: String,
}

#[tauri::command]
fn write_clipboard(text: String) -> Result<(), String> {
    let mut ctx = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    ctx.set_text(text).map_err(|e| e.to_string())
}

#[tauri::command]
fn show_incoming_file_toast_cmd(
    sender_name: String,
    file_name: String,
    transfer_id: String,
    avatar_url: Option<String>,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        toast::show_incoming_file_toast(sender_name, file_name, transfer_id, avatar_url)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (sender_name, file_name, transfer_id, avatar_url);
        Err("Interactive transfer notifications are only available on Windows".into())
    }
}

// Shared auth token between webviews. Each Tauri webview has its own
// localStorage scope, so the QuickDrop widget can't read the main
// app's token directly. Main app calls set_shared_token on login;
// QuickDrop calls get_shared_token at fetch time.
static SHARED_TOKEN: std::sync::OnceLock<std::sync::Mutex<Option<String>>> = std::sync::OnceLock::new();
fn shared_token_slot() -> &'static std::sync::Mutex<Option<String>> {
    SHARED_TOKEN.get_or_init(|| std::sync::Mutex::new(None))
}

#[tauri::command]
fn set_shared_token(token: String) {
    if let Ok(mut g) = shared_token_slot().lock() {
        *g = if token.is_empty() { None } else { Some(token) };
    }
}

#[tauri::command]
fn get_shared_token() -> Option<String> {
    shared_token_slot().lock().ok().and_then(|g| g.clone())
}

/// Swap the tray icon between plain and red-dotted variants. Called
/// from JS whenever queueItems.length transitions across 0. Resources
/// must be declared in tauri.conf.json under `bundle.resources` so
/// the .png files are reachable at runtime via path_resolver.
/// Show the small send-progress popup (bottom-right corner) and bring it
/// to front. Used by the right-click "Send to Friend" flow, which keeps
/// the main window hidden — this little card is the only visual proof a
/// file is on its way. Positioned just inside the bottom-right of the
/// primary monitor's work area. Idempotent: if already visible, just
/// repositions + refocuses.
///
/// Self-healing: the popup is pre-declared in tauri.conf.json with
/// `visible: false`, but if for any reason that window failed to spawn at
/// boot (WebView2 race, prior --autostart edge case, etc.) we rebuild it
/// here from the same config so a right-click send never silently shows
/// nothing.
#[tauri::command]
async fn show_send_popup(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    let w = match app.get_webview_window("send-popup") {
        Some(w) => w,
        None => {
            let builder = tauri::webview::WebviewWindowBuilder::new(
                &app,
                "send-popup",
                tauri::WebviewUrl::App("send-popup.html".into()),
            )
            .title("VORP")
            .inner_size(320.0, 96.0)
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            .fullscreen(false)
            .decorations(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .focused(false)
            .shadow(false)
            .visible(false);
            #[cfg(not(target_os = "macos"))]
            let builder = builder.transparent(true);
            builder.build().map_err(|e| format!("send-popup build failed: {e}"))?
        }
    };
    // Bottom-right of the work area (screen minus taskbar, wherever the
    // taskbar is and however tall it is) of the monitor the user is on: the
    // main window's monitor if it's showing, else the one under the cursor
    // (they just right-clicked in Explorer), else the primary. Best-effort —
    // if monitor info is unavailable we just show it wherever it is.
    let main_monitor = app
        .get_webview_window("main")
        .filter(|m| m.is_visible().unwrap_or(false) && !m.is_minimized().unwrap_or(false))
        .and_then(|m| m.current_monitor().ok().flatten());
    let cursor_monitor = || {
        app.cursor_position()
            .ok()
            .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
    };
    let monitor = main_monitor
        .or_else(cursor_monitor)
        .or_else(|| w.primary_monitor().ok().flatten());
    if let Some(monitor) = monitor {
        let area = monitor.work_area();
        let scale = monitor.scale_factor();
        let win_w = (320.0 * scale) as i32;
        let win_h = (96.0 * scale) as i32;
        let margin = (16.0 * scale) as i32;
        let x = area.position.x + area.size.width as i32 - win_w - margin;
        let y = area.position.y + area.size.height as i32 - win_h - margin;
        let _ = w.set_position(tauri::PhysicalPosition::new(x.max(area.position.x), y.max(area.position.y)));
    }
    w.show().map_err(|e| format!("send-popup show failed: {e}"))?;
    let _ = w.set_always_on_top(true);
    Ok(())
}

/// Hide the send-progress popup. The main window calls this ~5s after
/// the transfer finishes so the "Sent" state lingers briefly then
/// disappears.
#[tauri::command]
fn hide_send_popup(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    if let Some(w) = app.get_webview_window("send-popup") {
        w.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Update the tray icon's hover tooltip. Used to surface in-progress
/// uploads from the right-click silent flow ("VORP — Sending file.zip
/// (47%)") since that flow doesn't show the main window. Reset to
/// "VORP" on completion. Cheap to call — Tauri serializes through
/// the system tray API, no IPC bottleneck.
#[tauri::command]
fn set_tray_tooltip(app: tauri::AppHandle, text: String) -> Result<(), String> {
    let tray = app
        .tray_by_id("main")
        .ok_or_else(|| "tray 'main' not found".to_string())?;
    tray.set_tooltip(Some(text)).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn set_tray_dot(app: tauri::AppHandle, dot: bool) -> Result<(), String> {
    let resource_path = app
        .path()
        .resolve(
            if dot { "icons/icon-dot.png" } else { "icons/icon.png" },
            tauri::path::BaseDirectory::Resource,
        )
        .map_err(|e| e.to_string())?;
    let icon = tauri::image::Image::from_path(&resource_path).map_err(|e| e.to_string())?;
    let tray = app
        .tray_by_id("main")
        .ok_or_else(|| "tray 'main' not found".to_string())?;
    tray.set_icon(Some(icon)).map_err(|e| e.to_string())?;
    Ok(())
}

/// Largest file `read_file_bytes` will slurp into memory. The frontend
/// already streams anything bigger from disk (same 100 MB line); this is the
/// Rust-side backstop so one bad call can't OOM the app.
const READ_FILE_BYTES_MAX: u64 = 100 * 1024 * 1024;
/// Largest single `read_file_range` / part upload buffer.
const READ_RANGE_MAX: u64 = 256 * 1024 * 1024;

// async: a 100 MB read on the main thread froze the window.
#[tauri::command(async)]
fn read_file_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    use std::io::Read;
    let file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    if len > READ_FILE_BYTES_MAX {
        return Err(format!(
            "file is too big to load at once ({}); max is {}",
            human_bytes(len),
            human_bytes(READ_FILE_BYTES_MAX)
        ));
    }
    let mut bytes = Vec::with_capacity(len as usize);
    // take(): a file that grows while we read still can't blow the cap.
    file.take(READ_FILE_BYTES_MAX).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Read a byte range from a file without slurping the whole thing.
/// The delta-sync sender uses this to serve only the chunks the receiver
/// is missing — `read_file_bytes` on a 4 GB file would OOM the renderer
/// just to send a few MB.
#[tauri::command(async)]
fn read_file_range(path: String, offset: u64, len: u32) -> Result<tauri::ipc::Response, String> {
    use std::io::{Read, Seek, SeekFrom};
    if len as u64 > READ_RANGE_MAX {
        return Err(format!("read_file_range: {len} bytes requested, max {READ_RANGE_MAX}"));
    }
    let mut file = std::fs::File::open(&path).map_err(|e| format!("open failed: {e}"))?;
    file.seek(SeekFrom::Start(offset)).map_err(|e| format!("seek failed: {e}"))?;
    let mut buf = vec![0u8; len as usize];
    file.read_exact(&mut buf).map_err(|e| format!("read failed: {e}"))?;
    Ok(tauri::ipc::Response::new(buf))
}

/// Return the size of a file on disk without reading it into memory.
/// Used by streaming uploaders that need to know the total size upfront
/// (e.g., for multipart-part calculation and progress events).
#[tauri::command]
fn get_file_size(path: String) -> Result<u64, String> {
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    Ok(meta.len())
}

/// Stream a byte range of a file to an HTTPS URL via PUT. Used by the
/// drop-link multipart uploader: each part is streamed directly from disk
/// to S3 without ever loading the whole file into memory. Returns the
/// ETag header value so the caller can complete the multipart upload.
#[tauri::command]
async fn upload_file_part_put(
    path: String,
    offset: u64,
    length: u64,
    url: String,
) -> Result<String, String> {
    use std::io::{Seek, SeekFrom, Read};
    util::check_upload_url(&url)?;
    if length > READ_RANGE_MAX {
        return Err(format!("part too large: {length} bytes (max {READ_RANGE_MAX})"));
    }
    // Blocking file I/O is fine here — we read into a single Vec of size
    // `length`. The key win is we read one PART (e.g., 5 MB), not the
    // whole file.
    let mut file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; length as usize];
    file.read_exact(&mut buf).map_err(|e| e.to_string())?;

    let resp = util::http()
        .put(&url)
        .body(buf)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("PUT failed: {}", resp.status()));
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

/// Stream an entire file to an HTTPS URL via PUT. Body is a streamed
/// reader wrapping the file — reqwest consumes ~64 KB at a time and sends
/// each chunk on the wire, so peak memory is a few MB regardless of file
/// size. Emits "upload-progress" events so the frontend can render a
/// progress ring without ever loading the file into JS memory.
#[tauri::command]
async fn upload_file_put(
    app: tauri::AppHandle,
    path: String,
    url: String,
) -> Result<(), String> {
    use futures_util::stream::TryStreamExt;
    use tokio_util::io::ReaderStream;

    util::check_upload_url(&url)?;
    let meta = tokio::fs::metadata(&path).await.map_err(|e| e.to_string())?;
    let total = meta.len();
    let file = tokio::fs::File::open(&path).await.map_err(|e| e.to_string())?;

    // Wrap the tokio file as a Stream<Bytes>, instrumenting each chunk
    // with a progress event. reqwest pulls the stream lazily.
    let app_clone = app.clone();
    let sent = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let sent_clone = sent.clone();
    let stream = ReaderStream::new(file).map_ok(move |chunk| {
        let n = chunk.len() as u64;
        let so_far = sent_clone.fetch_add(n, std::sync::atomic::Ordering::Relaxed) + n;
        let _ = app_clone.emit("upload-progress", serde_json::json!({
            "bytes_sent": so_far,
            "total_bytes": total,
        }));
        chunk
    });

    let body = reqwest::Body::wrap_stream(stream);
    let resp = util::http()
        .put(&url)
        .header("Content-Length", total.to_string())
        .body(body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("PUT failed: {}", resp.status()));
    }
    Ok(())
}

/// Enumerate every file under a picked folder so the frontend can send
/// them one-by-one, preserving the folder structure on the recipient.
/// Returns each file's absolute path on the sender, its relative path
/// (rooted at the picked folder's NAME, using forward slashes), and
/// size. The recipient writes each file at ~/VORP/<relPath>, which
/// auto-creates the matching subdirs.
///
/// Replaces the previous zip-then-send flow — folders ship as their
/// constituent files now, not as a single .zip the recipient has to
/// extract.
#[tauri::command]
fn list_folder_files(folder_path: String) -> Result<serde_json::Value, String> {
    let src = std::path::Path::new(&folder_path);
    if !src.is_dir() {
        return Err(format!("Not a directory: {}", folder_path));
    }
    let folder_name = src
        .file_name()
        .map(|f| f.to_string_lossy().to_string())
        .unwrap_or_else(|| "folder".to_string());

    let mut files: Vec<serde_json::Value> = Vec::new();
    let mut total_size: u64 = 0;
    for entry in walkdir::WalkDir::new(src).into_iter().filter_map(|e| e.ok()) {
        let path = entry.path();
        if !path.is_file() { continue; }
        let rel = match path.strip_prefix(src) {
            Ok(r) => r,
            Err(_) => continue,
        };
        if rel.as_os_str().is_empty() { continue; }
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        // Skip anything that would escape the root after normalization.
        // Defensive — WalkDir under a real dir shouldn't produce "..",
        // but better to bail than to ship a malformed name to the wire.
        if rel_str.split('/').any(|seg| seg == ".." || seg == "." || seg.is_empty()) {
            continue;
        }
        let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        total_size += size;
        files.push(serde_json::json!({
            "path": path.to_string_lossy(),
            "relPath": format!("{}/{}", folder_name, rel_str),
            "size": size,
        }));
    }

    Ok(serde_json::json!({
        "folderName": folder_name,
        "totalSize": total_size,
        "files": files,
    }))
}

/// Create a Start Menu shortcut for VORP if one doesn't already exist.
/// Tauri's NSIS bundler is supposed to do this, but reports show it
/// doesn't reliably make one — leaving users unable to find VORP in Start
/// search. Run on every launch as a self-heal: if the .lnk already exists
/// we no-op, otherwise we shell out to PowerShell + WScript.Shell to
/// create it pointing at the current exe.
#[cfg(target_os = "windows")]
fn ensure_start_menu_shortcut() {
    let exe = match std::env::current_exe() { Ok(p) => p, Err(_) => return };
    let appdata = match std::env::var("APPDATA") { Ok(v) => v, Err(_) => return };
    let lnk_path = std::path::PathBuf::from(&appdata)
        .join("Microsoft")
        .join("Windows")
        .join("Start Menu")
        .join("Programs")
        .join("VORP.lnk");
    if lnk_path.exists() { return; }
    if let Some(parent) = lnk_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    // PowerShell here is simpler than pulling in the windows crate's
    // IShellLink + COM init bindings just for one shortcut.
    let exe_str = exe.to_string_lossy().to_string();
    let lnk_str = lnk_path.to_string_lossy().to_string();
    let ps = format!(
        "$s=(New-Object -COM WScript.Shell).CreateShortcut('{lnk}'); \
         $s.TargetPath='{exe}'; \
         $s.WorkingDirectory='{wd}'; \
         $s.Description='VORP — peer-to-peer file transfer'; \
         $s.IconLocation='{exe},0'; \
         $s.Save()",
        lnk = lnk_str.replace('\'', "''"),
        exe = exe_str.replace('\'', "''"),
        wd = exe.parent().map(|p| p.to_string_lossy().to_string()).unwrap_or_default().replace('\'', "''"),
    );
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let _ = std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &ps])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
}

/// The only file types `open_path` launches with their default app: plain
/// media and documents. This is an ALLOWLIST — a blocklist of "dangerous"
/// extensions kept missing ones (.py, .iso/.vhd, .rdp, .msp, .wsc, .jnlp,
/// .appinstaller, .website, .mht, .theme, .searchConnector-ms, ...). Anything
/// else, archives included, is revealed in its folder and the person decides.
const SAFE_OPEN_EXTS: &[&str] = &[
    // Images (no svg: it renders in a browser and can carry script)
    "jpg", "jpeg", "png", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif", "avif",
    // Video
    "mp4", "m4v", "mov", "avi", "mkv", "webm", "wmv", "mpg", "mpeg", "3gp",
    // Audio
    "mp3", "wav", "flac", "aac", "m4a", "ogg", "opus", "wma", "aif", "aiff",
    // Documents (macro-free Office / OpenDocument formats only)
    "pdf", "txt", "md", "csv", "json", "log",
    "docx", "xlsx", "pptx", "odt", "ods", "odp",
];

/// True if `p` is a plainly safe type to open directly with its default app.
fn is_safe_to_open(p: &std::path::Path) -> bool {
    let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    // Windows ignores trailing dots/spaces ("evil.exe. " runs evil.exe).
    let name = name.trim_end_matches(|c| c == '.' || c == ' ').to_ascii_lowercase();
    match name.rsplit_once('.') {
        Some((_, ext)) => SAFE_OPEN_EXTS.contains(&ext),
        None => false,
    }
}

/// Is `p` somewhere `open_path` may touch: inside the receive folder (or the
/// default ~/VORP), or a file/folder the person picked or dropped this session
/// (the dialog plugin and drag-drop add those to the fs scope)?
fn open_allowed(app: &tauri::AppHandle, p: &std::path::Path) -> bool {
    use tauri_plugin_fs::FsExt;
    let Ok(canon) = std::fs::canonicalize(p) else { return false };
    let mut roots: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(d) = vorp_save_dir() { roots.push(d); }
    if let Some(h) = dirs::home_dir() { roots.push(h.join("VORP")); }
    if roots
        .iter()
        .filter_map(|r| std::fs::canonicalize(r).ok())
        .any(|r| canon.starts_with(&r))
    {
        return true;
    }
    app.try_fs_scope().map(|s| s.is_allowed(p)).unwrap_or(false)
}

/// Launch a file or folder with its default handler.
#[cfg(target_os = "windows")]
fn shell_open(p: &std::path::Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    // ShellExecuteW instead of `explorer.exe <path>`: explorer re-parses its
    // command line (commas, long paths) and silently opens Documents when it
    // doesn't like it. Run on a fresh thread with its own COM apartment, as
    // ShellExecute expects, rather than on a pooled async worker.
    let wide: Vec<u16> = p.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    std::thread::spawn(move || unsafe {
        use windows::core::{w, PCWSTR};
        use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE};
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
        let co = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        let h = ShellExecuteW(None, w!("open"), PCWSTR(wide.as_ptr()), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL);
        if co.is_ok() { CoUninitialize(); }
        // Per the docs, values > 32 mean success.
        if h.0 as isize > 32 { Ok(()) } else { Err(format!("couldn't open (code {})", h.0 as isize)) }
    })
    .join()
    .map_err(|_| "open failed".to_string())?
}
#[cfg(target_os = "macos")]
fn shell_open(p: &std::path::Path) -> Result<(), String> {
    std::process::Command::new("open").arg(p).spawn().map(|_| ()).map_err(|e| e.to_string())
}
#[cfg(all(unix, not(target_os = "macos")))]
fn shell_open(p: &std::path::Path) -> Result<(), String> {
    std::process::Command::new("xdg-open").arg(p).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Show a file selected in its folder without running it.
#[cfg(target_os = "windows")]
fn reveal_in_folder(p: &std::path::Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    // explorer parses `/select,"<path>"` itself, so hand it that exact text
    // (raw_arg) rather than letting Rust's argv quoting wrap the whole thing,
    // which explorer misreads for paths containing commas or spaces.
    let path = p.to_string_lossy().replace('"', "");
    std::process::Command::new("explorer.exe")
        .raw_arg(format!("/select,\"{}\"", path))
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}
#[cfg(target_os = "macos")]
fn reveal_in_folder(p: &std::path::Path) -> Result<(), String> {
    std::process::Command::new("open").arg("-R").arg(p).spawn().map(|_| ()).map_err(|e| e.to_string())
}
#[cfg(all(unix, not(target_os = "macos")))]
fn reveal_in_folder(p: &std::path::Path) -> Result<(), String> {
    let dir = p.parent().unwrap_or(p);
    std::process::Command::new("xdg-open").arg(dir).spawn().map(|_| ()).map_err(|e| e.to_string())
}

fn should_reveal_path(p: &std::path::Path) -> bool {
    if p.is_file() {
        !is_safe_to_open(p)
    } else {
        // A macOS directory can be an app bundle, so reveal directories
        // there instead of letting `open` launch them.
        cfg!(target_os = "macos")
    }
}

/// Open or reveal a workspace, received, or user-selected path.
/// Returns "opened" or "revealed".
#[tauri::command(async)]
fn open_path(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let p = std::path::Path::new(&path);
    if !p.exists() { return Err("file not found".into()); }
    if !open_allowed(&app, p) {
        return Err("VORP can only open files in your VORP folder or files you picked".into());
    }
    if should_reveal_path(p) {
        reveal_in_folder(p)?;
        return Ok("revealed".into());
    }
    shell_open(p)?;
    Ok("opened".into())
}

/// Open the user's local VORP folder ($HOME/VORP) in the OS file browser.
/// Creates it first if it doesn't exist, so the button never 404s.
#[tauri::command(async)]
fn open_vorp_folder() -> Result<(), String> {
    let folder = vorp_save_dir()?;
    shell_open(&folder)
}

/// Download a URL to the system temp directory and return the path.
/// Used for drag-out-to-file-explorer from vault.
#[tauri::command]
async fn download_to_temp(url: String, file_name: String) -> Result<String, String> {
    // Keep only a sanitized leaf: the name must not climb out of %TEMP%.
    let leaf = file_name.rsplit(|c| c == '/' || c == '\\').next().unwrap_or("");
    if leaf.is_empty() || leaf == "." || leaf == ".." {
        return Err(format!("Invalid file name: {}", file_name));
    }
    let dest = std::env::temp_dir().join(sanitize_segment(leaf));
    let file = std::fs::File::create(&dest).map_err(|e| e.to_string())?;
    if let Err(e) = stream_url_to_file(&url, file, None).await {
        let _ = util::remove_file_retry(&dest);
        return Err(e);
    }
    util::mark_downloaded_checked(&dest)?;
    Ok(dest.to_string_lossy().to_string())
}

/// Stream a URL's body into `file` (resuming dropped connections with HTTP
/// Range), then flush + fsync. Peak memory is one network chunk.
async fn stream_url_to_file(url: &str, std_file: std::fs::File, expected_size: Option<u64>) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;
    let mut get = util::ResumableGet::start(url).await?;
    let mut file = tokio::fs::File::from_std(std_file);
    let mut received = 0u64;
    while let Some(bytes) = get.next_chunk().await? {
        received += bytes.len() as u64;
        if expected_size.is_some_and(|size| received > size) {
            return Err("Download exceeds the announced file size".into());
        }
        file.write_all(&bytes).await.map_err(|e| e.to_string())?;
    }
    if expected_size.is_some_and(|size| received != size) {
        return Err("Download ended before the announced file size".into());
    }
    file.flush().await.map_err(|e| e.to_string())?;
    file.sync_all().await.map_err(|e| e.to_string())?;
    Ok(())
}

/// Path to the persisted "receive folder" override. One line of text =
/// absolute path.
fn receive_folder_config_path() -> Option<std::path::PathBuf> {
    let dir = dirs::config_dir()?.join("vorp");
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join("receive-folder.txt"))
}

fn configured_receive_folder(cfg: &std::path::Path) -> Result<Option<std::path::PathBuf>, String> {
    match std::fs::read_to_string(cfg) {
        Ok(path) if !path.trim().is_empty() => {
            let path = std::path::PathBuf::from(path.trim());
            #[cfg(target_os = "macos")]
            {
                open_receive_dir(&path)
                    .map_err(|e| format!("Receive folder unavailable ({}): {e}", path.display()))?;
                Ok(Some(path))
            }
            #[cfg(not(target_os = "macos"))]
            Ok(path.is_dir().then_some(path))
        }
        #[cfg(target_os = "macos")]
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            Err(format!("Could not read the receive folder setting: {e}"))
        }
        _ => Ok(None),
    }
}

/// Resolve the persisted receive folder or create the default $HOME/VORP.
pub fn vorp_save_dir() -> Result<std::path::PathBuf, String> {
    if let Some(cfg) = receive_folder_config_path() {
        if let Some(path) = configured_receive_folder(&cfg)? {
            return Ok(path);
        }
    }

    let home = dirs::home_dir().ok_or_else(|| "home dir unavailable".to_string())?;
    let folder = home.join("VORP");
    #[cfg(target_os = "macos")]
    {
        let home = open_receive_dir(&home).map_err(|e| e.to_string())?;
        open_receive_child_dir(&home, std::ffi::OsStr::new("VORP"), true)
            .map_err(|e| format!("Receive folder unavailable ({}): {e}", folder.display()))?;
    }
    #[cfg(not(target_os = "macos"))]
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    Ok(folder)
}

/// Return the current effective receive folder so the UI can render it
/// in Settings without re-deriving the logic.
#[tauri::command]
fn get_receive_folder() -> Result<String, String> {
    let dir = vorp_save_dir()?;
    Ok(dir.to_string_lossy().to_string())
}

/// Persist a new receive-folder override. Empty path clears the
/// override (back to default $HOME/VORP on next access). Validates the
/// path is an existing directory before writing — surfacing the error
/// here is friendlier than discovering it the next time a file lands.
#[tauri::command]
fn set_receive_folder(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let cfg = receive_folder_config_path().ok_or_else(|| "config dir unavailable".to_string())?;
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() {
        match std::fs::remove_file(&cfg) {
            Ok(()) => {}
            Err(e) if cfg!(target_os = "macos") && e.kind() != std::io::ErrorKind::NotFound => {
                return Err(e.to_string());
            }
            Err(_) => {}
        }
    } else {
        let p = std::path::PathBuf::from(&trimmed);
        if !p.is_dir() {
            return Err(format!("not a directory: {}", trimmed));
        }
        // Only a folder the person picked in the dialog this session: files
        // in the receive folder can be opened by open_path, so a hijacked
        // webview must not be able to point it at an arbitrary directory.
        use tauri_plugin_fs::FsExt;
        if !app.try_fs_scope().map(|s| s.is_allowed(&p)).unwrap_or(false) {
            return Err("pick the folder with the folder picker".into());
        }
        #[cfg(target_os = "macos")]
        let trimmed = {
            let resolved = p.canonicalize().map_err(|e| e.to_string())?;
            open_receive_dir(&resolved).map_err(|e| e.to_string())?;
            resolved.into_os_string().into_string()
                .map_err(|_| "Receive folder path is not valid UTF-8".to_string())?
        };
        std::fs::write(&cfg, trimmed).map_err(|e| e.to_string())?;
    }
    let effective = vorp_save_dir()?;
    Ok(effective.to_string_lossy().to_string())
}

/// Save raw bytes (received via P2P) into the user's VORP folder.
/// LEGACY — passes the full file as a JSON array over IPC, which OOMs on
/// anything bigger than ~100 MB. New code uses recv_open/recv_write/
/// recv_close (streaming). Kept for any caller we haven't migrated yet.
#[tauri::command]
fn save_received_file(file_name: String, data: Vec<u8>) -> Result<String, String> {
    // file_name is untrusted: `dir.join("..\\x")` or an absolute name used to
    // write anywhere on disk. Same validation + no-overwrite rule as recv_open.
    use std::io::Write;
    let (mut file, dest) = create_unique_in_vorp(&file_name)?;
    if let Err(e) = file.write_all(&data).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = util::remove_file_retry(&dest);
        return Err(e.to_string());
    }
    drop(file);
    util::finish_download(&dest)?;
    Ok(dest.to_string_lossy().to_string())
}

// Streaming-receive file handles. The JS engine opens one per incoming
// transfer, writes chunks at offsets via raw-binary IPC as they arrive
// off the wire, and closes when DONE. The full file is never held in
// JS memory — peak memory is one chunk (~256 KB) plus IPC framing.
struct ReceiveHandle {
    path: std::path::PathBuf,
    // Close takes the file before syncing, leaving the name reserved until publish.
    transfer: Option<ReceiveFile>,
}

struct ReceiveFile {
    file: std::fs::File,
    expected: u64,
    written: std::collections::BTreeMap<u64, u64>,
    #[cfg(target_os = "macos")]
    stage: ReceiveStage,
}

fn recv_files() -> &'static std::sync::Mutex<std::collections::HashMap<u64, ReceiveHandle>> {
    static FILES: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<u64, ReceiveHandle>>,
    > = std::sync::OnceLock::new();
    FILES.get_or_init(Default::default)
}

static RECV_NEXT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[cfg(all(test, target_os = "macos"))]
mod receive_path_tests {
    use super::*;
    use std::{fs, io::Write, os::unix::fs::symlink};

    #[test]
    fn receive_stays_in_selected_directory() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().canonicalize().unwrap();
        let selected = root.join("chosen");
        fs::create_dir(&selected).unwrap();
        let (mut file, path) = create_unique_in_dir(&selected, "album/photo.jpg").unwrap();
        file.write_all(b"photo").unwrap();
        assert_eq!(path, selected.join("album/photo.jpg"));
        assert_eq!(fs::read(&path).unwrap(), b"photo");
        util::verify_downloaded(&path).unwrap();

        for invalid in ["/absolute", "../escape", "a/../escape", "a//empty", "a/./dot", "a\\b"] {
            assert!(create_unique_in_dir(&selected, invalid).is_err(), "{invalid}");
        }
        symlink(&root, selected.join("link")).unwrap();
        assert!(create_unique_in_dir(&selected, "link/escape").is_err());
        assert!(!root.join("escape").exists());

        for invalid in ["C:/drive", "a/invalid\0name", "a/trailing."] {
            assert!(create_unique_in_dir(&selected, invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn receive_collision_preserves_original() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().canonicalize().unwrap();
        fs::write(root.join("photo.jpg"), b"original").unwrap();
        symlink(root.join("missing"), root.join("photo (2).jpg")).unwrap();

        let (mut file, path) = create_unique_in_dir(&root, "photo.jpg").unwrap();
        file.write_all(b"received").unwrap();
        assert_eq!(path, root.join("photo (3).jpg"));
        assert_eq!(fs::read(path).unwrap(), b"received");
        assert_eq!(fs::read(root.join("photo.jpg")).unwrap(), b"original");
        assert!(!root.join("missing").exists());
    }

    #[test]
    fn macos_receive_rejects_low_disk_space() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().canonicalize().unwrap();
        assert!(ensure_free_space(&root, u64::MAX)
            .unwrap_err()
            .contains("Not enough disk space"));
    }

    #[test]
    fn configured_receive_folder_reports_lost_access() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().canonicalize().unwrap();
        let setting = root.join("receive-folder.txt");
        assert_eq!(configured_receive_folder(&setting).unwrap(), None);

        let chosen = root.join("chosen");
        fs::create_dir(&chosen).unwrap();
        fs::write(&setting, chosen.to_str().unwrap()).unwrap();
        assert_eq!(configured_receive_folder(&setting).unwrap(), Some(chosen.clone()));

        fs::remove_dir(&chosen).unwrap();
        assert!(configured_receive_folder(&setting).is_err());
        assert!(!chosen.exists());
        symlink(&root, &chosen).unwrap();
        assert!(configured_receive_folder(&setting).is_err());
    }
}

/// Validate sender-provided names, including legacy slash-separated paths.
fn receive_relative_path(file_name: &str) -> Result<std::path::PathBuf, String> {
    if file_name.is_empty() || file_name.contains('\\') || file_name.starts_with('/') {
        return Err(format!("Invalid file name: {}", file_name));
    }
    let mut rel = std::path::PathBuf::new();
    for seg in file_name.split('/') {
        if seg.is_empty() || seg == ".." || seg == "." {
            return Err(format!("Invalid file name: {}", file_name));
        }
        let safe = sanitize_segment(seg);
        #[cfg(target_os = "macos")]
        if safe != seg {
            return Err(format!("Invalid file name: {}", file_name));
        }
        rel.push(safe);
    }
    Ok(rel)
}

fn receive_candidate(leaf: &str, attempt: usize) -> std::ffi::OsString {
    if attempt == 0 {
        return leaf.into();
    }
    let path = std::path::Path::new(leaf);
    let mut candidate = path.file_stem().unwrap_or_default().to_os_string();
    candidate.push(format!(" ({})", attempt + 1));
    if let Some(ext) = path.extension() {
        candidate.push(".");
        candidate.push(ext);
    }
    candidate
}

#[cfg(target_os = "macos")]
fn open_receive_dir(path: &std::path::Path) -> rustix::io::Result<rustix::fd::OwnedFd> {
    use rustix::fs::{open, Mode, OFlags};
    use std::path::Component;

    let relative = path.strip_prefix("/").map_err(|_| rustix::io::Errno::INVAL)?;
    let mut fd = open("/", OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC, Mode::empty())?;
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return Err(rustix::io::Errno::INVAL);
        };
        fd = open_receive_child_dir(&fd, name, false)?;
    }
    Ok(fd)
}

#[cfg(target_os = "macos")]
fn open_receive_child_dir(
    parent: &rustix::fd::OwnedFd,
    name: &std::ffi::OsStr,
    create: bool,
) -> rustix::io::Result<rustix::fd::OwnedFd> {
    use rustix::fs::{mkdirat, openat, Mode, OFlags};
    use rustix::io::Errno;

    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    match openat(parent, name, flags, Mode::empty()) {
        Err(Errno::NOENT) if create => {
            match mkdirat(parent, name, Mode::RWXU) {
                Ok(()) | Err(Errno::EXIST) => {}
                Err(e) => return Err(e),
            }
            openat(parent, name, flags, Mode::empty())
        }
        result => result,
    }
}

#[cfg(target_os = "macos")]
fn receive_parent_macos(
    dir: &std::path::Path,
    file_name: &str,
) -> Result<(rustix::fd::OwnedFd, std::path::PathBuf, String), String> {
    let rel = receive_relative_path(file_name)?;
    let leaf = rel.file_name().and_then(|name| name.to_str())
        .ok_or_else(|| format!("Invalid file name: {}", file_name))?;
    let parent = rel.parent().unwrap_or_else(|| std::path::Path::new(""));
    let root = open_receive_dir(dir).map_err(|e| e.to_string())?;
    let fd = open_receive_subdirs(root, parent).map_err(|e| e.to_string())?;
    Ok((fd, dir.join(parent), leaf.to_string()))
}

#[cfg(target_os = "macos")]
fn open_receive_subdirs(
    mut dir: rustix::fd::OwnedFd,
    relative: &std::path::Path,
) -> rustix::io::Result<rustix::fd::OwnedFd> {
    for component in relative.components() {
        let std::path::Component::Normal(name) = component else {
            return Err(rustix::io::Errno::INVAL);
        };
        dir = open_receive_child_dir(&dir, name, true)?;
    }
    Ok(dir)
}

#[cfg(target_os = "macos")]
fn create_receive_file_at(
    parent: &rustix::fd::OwnedFd,
    name: &std::ffi::OsStr,
) -> rustix::io::Result<std::fs::File> {
    use rustix::fs::{openat, Mode, OFlags};

    openat(
        parent,
        name,
        OFlags::RDWR | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::RUSR | Mode::WUSR,
    ).map(std::fs::File::from)
}

/// Windows device names that can't be used as file names, with or without
/// an extension ("nul.txt" is still the NUL device). Windows also treats the
/// superscript digits as port numbers ("COM¹", "LPT³") and reserves the
/// console handles CONIN$ / CONOUT$.
pub(crate) fn is_reserved_device_name(seg: &str) -> bool {
    let stem = seg.split('.').next().unwrap_or("").trim_end_matches(' ').to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$") {
        return true;
    }
    let Some(port) = stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT")) else { return false };
    let mut chars = port.chars();
    matches!(
        (chars.next(), chars.next()),
        (Some('1'..='9' | '\u{00B9}' | '\u{00B2}' | '\u{00B3}'), None)
    )
}

/// Turn one untrusted path segment into a name Windows will create as-is:
/// no reserved characters (':' especially), no control chars, no trailing
/// dot/space (Windows strips those, merging "a." into "a"), no device names.
pub(crate) fn sanitize_segment(seg: &str) -> String {
    let mut s: String = seg
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '|' | '?' | '*' | '\\' | '/' => '_',
            c if (c as u32) < 0x20 => '_',
            c => c,
        })
        .collect();
    while s.ends_with('.') || s.ends_with(' ') {
        s.pop();
    }
    if s.is_empty() {
        s.push('_');
    }
    if is_reserved_device_name(&s) {
        s.insert(0, '_');
    }
    s
}

/// Create a received file exclusively, suffixing only the leaf on collision.
pub fn create_unique_in_vorp(file_name: &str) -> Result<(std::fs::File, std::path::PathBuf), String> {
    create_unique_in_dir(&vorp_save_dir()?, file_name)
}

fn create_unique_in_dir(dir: &std::path::Path, file_name: &str) -> Result<(std::fs::File, std::path::PathBuf), String> {
    #[cfg(target_os = "macos")]
    let (parent, target_dir, leaf) = receive_parent_macos(dir, file_name)?;
    #[cfg(not(target_os = "macos"))]
    let (target_dir, leaf) = {
        let rel = receive_relative_path(file_name)?;
        let leaf = rel.file_name().and_then(|name| name.to_str())
            .ok_or_else(|| format!("Invalid file name: {}", file_name))?;
        let target_dir = dir.join(rel.parent().unwrap_or_else(|| std::path::Path::new("")));
        std::fs::create_dir_all(&target_dir).map_err(|e| e.to_string())?;
        (target_dir, leaf.to_string())
    };

    for attempt in 0..1000 {
        let candidate = receive_candidate(&leaf, attempt);
        let dest = target_dir.join(&candidate);
        #[cfg(target_os = "macos")]
        let file = create_receive_file_at(&parent, &candidate).map_err(std::io::Error::from);
        #[cfg(not(target_os = "macos"))]
        let file = std::fs::OpenOptions::new().read(true).write(true).create_new(true).open(&dest);
        match file {
            Ok(f) => {
                #[cfg(target_os = "macos")]
                if let Err(error) = util::mark_downloaded_checked(&dest) {
                    if ReceiveStage::check_entry(&parent, &candidate, &f).is_ok() {
                        rustix::fs::unlinkat(&parent, &candidate, rustix::fs::AtFlags::empty())
                            .map_err(|e| format!("{error}; could not remove empty file: {e}"))?;
                    }
                    return Err(error);
                }
                return Ok((f, dest));
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    Err(format!("could not find a free name for {}", file_name))
}

/// Open a unique file in ~/VORP, reserve `total_size` bytes on disk, and
/// return a handle id the JS engine writes chunks against. Pre-allocating
/// length surfaces ENOSPC up front instead of mid-transfer.
/// Free bytes available to this user on the volume holding `dir`.
#[cfg(target_os = "windows")]
fn free_disk_bytes(dir: &std::path::Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    fn query(p: &std::ffi::OsStr) -> Option<u64> {
        let mut wide: Vec<u16> = p.encode_wide().collect();
        // The API wants a directory with a trailing backslash.
        if wide.last() != Some(&(b'\\' as u16)) { wide.push(b'\\' as u16); }
        wide.push(0);
        let mut avail: u64 = 0;
        unsafe { GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut avail), None, None).ok()?; }
        Some(avail)
    }
    // Plain path first (works for anything under MAX_PATH).
    if let Some(v) = query(dir.as_os_str()) { return Some(v); }
    // Deep folders: std::fs::canonicalize returns the \\?\ long-path form,
    // which isn't limited to 260 chars.
    if let Ok(c) = std::fs::canonicalize(dir) {
        if let Some(v) = query(c.as_os_str()) { return Some(v); }
    }
    // Last resort: the volume root ("C:\\", "\\\\server\\share\\"). Ignores
    // folder mount points, but beats skipping the check entirely.
    let root: std::path::PathBuf = dir
        .components()
        .take_while(|c| matches!(c, std::path::Component::Prefix(_) | std::path::Component::RootDir))
        .collect();
    if root.as_os_str().is_empty() { return None; }
    query(root.as_os_str())
}
#[cfg(target_os = "macos")]
fn ensure_free_space_at(dir: impl rustix::fd::AsFd, needed: u64) -> Result<(), String> {
    let stat = rustix::fs::fstatvfs(dir)
        .map_err(|e| format!("Could not check available disk space: {e}"))?;
    check_free_space(stat.f_bavail.saturating_mul(stat.f_frsize), needed)
}

/// Check usable capacity on the volume holding `dir`.
pub(crate) fn ensure_free_space(dir: &std::path::Path, needed: u64) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let dir = open_receive_dir(dir).map_err(|e| e.to_string())?;
        ensure_free_space_at(dir, needed)
    }
    #[cfg(target_os = "windows")]
    {
        free_disk_bytes(dir).map_or(Ok(()), |free| check_free_space(free, needed))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (dir, needed);
        Ok(())
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn check_free_space(free: u64, needed: u64) -> Result<(), String> {
    let headroom = 256 * 1024 * 1024;
    if needed.saturating_add(headroom) > free {
        return Err(format!(
            "Not enough disk space: this file needs {} but only {} is free",
            human_bytes(needed),
            human_bytes(free)
        ));
    }
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn human_bytes(n: u64) -> String {
    const U: [&str; 6] = ["B", "KB", "MB", "GB", "TB", "PB"];
    let mut v = n as f64;
    let mut i = 0;
    while v >= 1024.0 && i < U.len() - 1 { v /= 1024.0; i += 1; }
    if i == 0 { format!("{} B", n) } else { format!("{:.1} {}", v, U[i]) }
}

/// Keep the computer from going to sleep while a transfer runs (a 99 TB send
/// takes days). The display may still turn off. Call with false when done.
#[tauri::command]
fn keep_awake(on: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::sync::mpsc::{self, Sender, SyncSender};
        use windows::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};

        // Execution state is per-thread, so acquire and release on the same worker.
        static TX: std::sync::OnceLock<Sender<(bool, SyncSender<bool>)>> = std::sync::OnceLock::new();
        let tx = TX.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<(bool, SyncSender<bool>)>();
            std::thread::spawn(move || {
                for (want, reply) in rx {
                    let state = if want { ES_CONTINUOUS | ES_SYSTEM_REQUIRED } else { ES_CONTINUOUS };
                    let previous = unsafe { SetThreadExecutionState(state) };
                    let _ = reply.send(previous.0 != 0);
                }
            });
            tx
        });
        let (reply, result) = mpsc::sync_channel(1);
        tx.send((on, reply)).map_err(|e| e.to_string())?;
        if result.recv().map_err(|e| e.to_string())? {
            Ok(())
        } else {
            Err("Windows could not change the system sleep state".into())
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = on;
        Err("Transfer sleep inhibition is only available on Windows".into())
    }
}

// `async` attribute: run off the main (UI) thread. Sync Tauri commands run on
// the main thread, so every chunk write and the final fsync froze the window.
#[tauri::command(async)]
fn recv_open(file_name: String, total_size: u64) -> Result<serde_json::Value, String> {
    let (id, dest) = open_receive_in_dir(&vorp_save_dir()?, &file_name, total_size)?;
    Ok(serde_json::json!({
        "handleId": id,
        "path": dest.to_string_lossy(),
    }))
}

fn open_receive_in_dir(
    dir: &std::path::Path,
    file_name: &str,
    expected: u64,
) -> Result<(u64, std::path::PathBuf), String> {
    let mut handles = recv_files().lock().map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    let (file, path, stage) = {
        use rustix::fs::{statat, AtFlags};
        use rustix::io::Errno;

        let (parent, parent_path, leaf) = receive_parent_macos(dir, file_name)?;
        ensure_free_space_at(&parent, expected)?;
        let mut available = None;
        for attempt in 0..1000 {
            let name = receive_candidate(&leaf, attempt);
            let path = parent_path.join(&name);
            if handles.values().any(|handle| handle.path == path) {
                continue;
            }
            match statat(&parent, &name, AtFlags::SYMLINK_NOFOLLOW) {
                Err(Errno::NOENT) => {
                    available = Some(path);
                    break;
                }
                Ok(_) => continue,
                Err(e) => return Err(e.to_string()),
            }
        }
        let path = available.ok_or_else(|| format!("could not find a free name for {file_name}"))?;
        let (file, stage) = ReceiveStage::create(parent)?;
        (file, path, stage)
    };
    #[cfg(not(target_os = "macos"))]
    let (file, path) = {
        let (file, path) = create_unique_in_dir(dir, file_name)?;
        if let Err(e) = ensure_free_space(path.parent().unwrap(), expected) {
            drop(file);
            let _ = util::remove_file_retry(&path);
            return Err(e);
        }
        (file, path)
    };

    let transfer = ReceiveFile {
        file,
        expected,
        written: Default::default(),
        #[cfg(target_os = "macos")]
        stage,
    };
    let id = RECV_NEXT_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    handles.insert(id, ReceiveHandle { path: path.clone(), transfer: Some(transfer) });
    Ok((id, path))
}

/// Write a chunk of bytes to a previously-opened receive handle. The chunk
/// data is the raw IPC body (NOT JSON-serialized — that's the whole point);
/// handle id and offset travel in headers because Tauri's binary-IPC body
/// carries one payload.
#[tauri::command(async)]
fn recv_write(req: tauri::ipc::Request<'_>) -> Result<(), String> {
    let handle_id: u64 = req
        .headers()
        .get("x-vorp-handle")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "missing/invalid x-vorp-handle header".to_string())?;
    let offset: u64 = req
        .headers()
        .get("x-vorp-offset")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "missing/invalid x-vorp-offset header".to_string())?;

    let bytes: &[u8] = match req.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.as_slice(),
        _ => return Err("recv_write expected raw binary body".into()),
    };
    write_chunk_to_handle(handle_id, offset, bytes)
}

fn write_chunk_to_handle(handle_id: u64, offset: u64, bytes: &[u8]) -> Result<(), String> {
    use std::io::{Seek, SeekFrom, Write};
    let mut handles = recv_files().lock().map_err(|e| e.to_string())?;
    let handle = handles
        .get_mut(&handle_id)
        .ok_or_else(|| format!("recv_write: invalid handle id {}", handle_id))?;
    let transfer = handle.transfer.as_mut()
        .ok_or_else(|| format!("recv_write: invalid handle id {}", handle_id))?;
    let end = offset.checked_add(bytes.len() as u64)
        .filter(|end| *end <= transfer.expected)
        .ok_or_else(|| format!("recv_write: chunk at {offset} overruns file size {}", transfer.expected))?;
    #[cfg(target_os = "macos")]
    transfer.stage.validate(&handle.path, &transfer.file)?;
    if !bytes.is_empty() {
        transfer.file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
        transfer.file.write_all(bytes).map_err(|e| e.to_string())?;
        transfer.record_write(offset, end);
    }
    Ok(())
}

impl ReceiveFile {
    fn record_write(&mut self, mut start: u64, mut end: u64) {
        // Length alone misses holes left by dropped out-of-order chunks.
        if let Some((&prev_start, &prev_end)) = self.written.range(..start).next_back() {
            if prev_end >= start {
                start = prev_start;
                end = end.max(prev_end);
                self.written.remove(&prev_start);
            }
        }
        while let Some((&next_start, &next_end)) = self.written.range(start..=end).next() {
            end = end.max(next_end);
            self.written.remove(&next_start);
        }
        self.written.insert(start, end);
    }

    fn sync(&mut self) -> Result<(), String> {
        use std::io::Write;
        if (self.expected > 0 && self.written.get(&0) != Some(&self.expected))
            || self.file.metadata().map_err(|e| e.to_string())?.len() != self.expected
        {
            return Err("Receive incomplete: missing file data".into());
        }
        self.file.flush().and_then(|_| self.file.sync_all()).map_err(|e| e.to_string())
    }

    fn discard(self, _path: &std::path::Path) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        return self.stage.discard(&self.file);

        #[cfg(not(target_os = "macos"))]
        {
            drop(self.file);
            util::remove_file_retry(_path).map_err(|e| e.to_string())
        }
    }
}

/// Flush a complete receive before publishing its final path.
#[tauri::command(async)]
fn recv_close(handle_id: u64) -> Result<(), String> {
    let (path, mut transfer) = {
        let mut handles = recv_files().lock().map_err(|e| e.to_string())?;
        handles.get_mut(&handle_id)
            .and_then(|handle| Some((handle.path.clone(), handle.transfer.take()?)))
            .ok_or_else(|| format!("recv_close: invalid handle id {}", handle_id))?
    };
    let result = transfer.sync().and_then(|_| {
        let mut handles = recv_files().lock().map_err(|e| e.to_string())?;
        if handles.remove(&handle_id).is_none() {
            return Err("Receive aborted before completion".into());
        }
        #[cfg(target_os = "macos")]
        transfer.stage.publish(&path, &transfer.file)?;
        Ok(())
    });
    if let Err(error) = result {
        let cleanup = transfer.discard(&path);
        recv_files().lock().map_err(|e| e.to_string())?.remove(&handle_id);
        cleanup.map_err(|e| format!("{error}; could not clean the partial receive: {e}"))?;
        return Err(error);
    }
    #[cfg(not(target_os = "macos"))]
    {
        drop(transfer);
        util::mark_downloaded(&path);
    }
    Ok(())
}

#[tauri::command(async)]
fn recv_abort(handle_id: u64) -> Result<(), String> {
    let handle = recv_files().lock().map_err(|e| e.to_string())?.remove(&handle_id);
    if let Some(ReceiveHandle { path, transfer: Some(transfer) }) = handle {
        transfer.discard(&path)?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
struct ReceiveStage {
    parent: rustix::fd::OwnedFd,
    dir: rustix::fd::OwnedFd,
    name: String,
}

#[cfg(target_os = "macos")]
impl ReceiveStage {
    const PARTIAL: &str = "partial";

    fn create(parent: rustix::fd::OwnedFd) -> Result<(std::fs::File, Self), String> {
        use rustix::fs::{mkdirat, Mode};

        // Stage on the destination volume so publishing can be atomic.
        let name = format!(".vorp-receive-{:032x}", rand::random::<u128>());
        mkdirat(&parent, &name, Mode::RWXU).map_err(|e| e.to_string())?;
        let dir = open_receive_child_dir(&parent, name.as_ref(), false).map_err(|e| e.to_string())?;
        let stage = Self { parent, dir, name };
        match create_receive_file_at(&stage.dir, Self::PARTIAL.as_ref()) {
            Ok(file) => Ok((file, stage)),
            Err(e) => {
                let _ = stage.remove_dir();
                Err(e.to_string())
            }
        }
    }

    fn same_inode(left: rustix::fs::Stat, right: rustix::fs::Stat) -> rustix::io::Result<()> {
        if (left.st_dev, left.st_ino) != (right.st_dev, right.st_ino) {
            return Err(rustix::io::Errno::STALE);
        }
        Ok(())
    }

    fn check_entry(
        dir: impl rustix::fd::AsFd,
        name: &std::ffi::OsStr,
        expected: impl rustix::fd::AsFd,
    ) -> rustix::io::Result<()> {
        use rustix::fs::{fstat, statat, AtFlags};
        Self::same_inode(statat(dir, name, AtFlags::SYMLINK_NOFOLLOW)?, fstat(expected)?)
    }

    fn check_parent(&self, path: &std::path::Path) -> rustix::io::Result<()> {
        use rustix::fs::fstat;
        let current = open_receive_dir(path.parent().unwrap())?;
        Self::same_inode(fstat(current)?, fstat(&self.parent)?)
    }

    fn validate(&self, path: &std::path::Path, file: &std::fs::File) -> Result<(), String> {
        use rustix::fs::{statat, AtFlags};
        use rustix::io::Errno;

        self.check_parent(path)
            .and_then(|_| Self::check_entry(&self.parent, self.name.as_ref(), &self.dir))
            .and_then(|_| Self::check_entry(&self.dir, Self::PARTIAL.as_ref(), file))
            .map_err(|e| format!("Receive directory changed or is unavailable: {e}"))?;
        match statat(&self.parent, path.file_name().unwrap(), AtFlags::SYMLINK_NOFOLLOW) {
            Err(Errno::NOENT) => Ok(()),
            Ok(_) => Err("The receive destination is now occupied".into()),
            Err(e) => Err(format!("Receive destination is unavailable: {e}")),
        }
    }

    fn publish(&self, path: &std::path::Path, file: &std::fs::File) -> Result<(), String> {
        use rustix::fs::{renameat_with, RenameFlags};
        self.validate(path, file)?;
        let staged = path.parent().unwrap().join(&self.name).join(Self::PARTIAL);
        util::mark_downloaded_checked(&staged)?;
        self.validate(path, file)?;
        let leaf = path.file_name().unwrap();
        renameat_with(&self.dir, Self::PARTIAL, &self.parent, leaf, RenameFlags::NOREPLACE)
            .map_err(|e| format!("Could not publish the received file: {e}"))?;
        if let Err(e) = self.remove_dir() {
            eprintln!("Could not remove the empty receive staging directory: {e}");
        }
        self.check_parent(path)
            .and_then(|_| Self::check_entry(&self.parent, leaf, file))
            .map_err(|e| format!("Receive destination changed during completion: {e}"))
    }

    fn remove_dir(&self) -> rustix::io::Result<()> {
        use rustix::fs::{unlinkat, AtFlags};
        match Self::check_entry(&self.parent, self.name.as_ref(), &self.dir) {
            Ok(()) => unlinkat(&self.parent, &self.name, AtFlags::REMOVEDIR),
            Err(rustix::io::Errno::NOENT) => Ok(()),
            Err(e) => Err(e),
        }
    }

    fn discard(&self, file: &std::fs::File) -> Result<(), String> {
        use rustix::fs::{unlinkat, AtFlags};
        match Self::check_entry(&self.dir, Self::PARTIAL.as_ref(), file) {
            Ok(()) => unlinkat(&self.dir, Self::PARTIAL, AtFlags::empty()),
            Err(rustix::io::Errno::NOENT) => Ok(()),
            Err(e) => Err(e),
        }.and_then(|_| self.remove_dir()).map_err(|e| e.to_string())
    }
}

/// Stream-download a URL straight to ~/VORP/<file_name>. Peak memory is one
/// network chunk regardless of file size; a dropped connection resumes from
/// the current offset with an HTTP Range request (a few attempts) instead of
/// failing the whole download.
#[tauri::command]
async fn download_streamed(url: String, file_name: String, expected_size: Option<u64>) -> Result<String, String> {
    let (std_file, dest) = create_unique_in_vorp(&file_name)?;
    // On any failure, delete the partial instead of leaving a truncated file
    // in ~/VORP that looks like a finished download.
    if let Err(e) = stream_url_to_file(&url, std_file, expected_size).await {
        let _ = util::remove_file_retry(&dest);
        return Err(e);
    }
    util::finish_download(&dest)?;
    Ok(dest.to_string_lossy().to_string())
}

/// Download a URL directly to the user's VORP folder.
/// Returns the full path of the saved file.
/// (Name kept for JS-side compatibility; destination is ~/VORP.) Now the same
/// streaming, resumable, off-the-main-thread path as download_streamed — it
/// used to buffer the whole file in memory on the UI thread with a 30 s cap.
#[tauri::command]
async fn download_to_downloads(url: String, file_name: String) -> Result<String, String> {
    download_streamed(url, file_name, None).await
}

/// Read/write the Windows startup registry key so VORP launches on login.
#[tauri::command]
#[cfg(target_os = "windows")]
fn set_run_on_startup(enable: bool) -> Result<(), String> {
    use winreg::enums::*;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let run_key = hkcu
        .open_subkey_with_flags(r"Software\Microsoft\Windows\CurrentVersion\Run", KEY_SET_VALUE)
        .map_err(|e| e.to_string())?;
    if enable {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        // Append --autostart so the setup callback knows this launch came
        // from the Run registry (system startup) and can hide the window
        // → user comes back to their machine, VORP is in the tray, no
        // surprise main window in their face. Wrapping in quotes handles
        // exe paths that contain spaces (Program Files install, etc.).
        let command = format!("\"{}\" --autostart", exe.to_string_lossy());
        run_key
            .set_value("VORP", &command)
            .map_err(|e| e.to_string())?;
    } else {
        if let Err(error) = run_key.delete_value("VORP") {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(error.to_string());
            }
        }
    }
    Ok(())
}

#[tauri::command]
#[cfg(not(target_os = "windows"))]
fn set_run_on_startup(_enable: bool) -> Result<(), String> {
    Err("Launch at login is only available on Windows".into())
}

#[tauri::command]
#[cfg(target_os = "windows")]
fn get_run_on_startup() -> bool {
    use winreg::enums::*;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(run_key) = hkcu.open_subkey_with_flags(
        r"Software\Microsoft\Windows\CurrentVersion\Run",
        KEY_READ,
    ) {
        run_key.get_value::<String, _>("VORP").is_ok()
    } else {
        false
    }
}

#[tauri::command]
#[cfg(not(target_os = "windows"))]
fn get_run_on_startup() -> Result<bool, String> {
    Err("Launch at login is only available on Windows".into())
}

/// Initialize the local VORP folder (~/VORP). v0.6.27 reverted the cloud
/// projection (CfAPI sync root + placeholder fetching) — too many state
/// edge cases when offline. Now it's just a plain folder where received
/// files land. Token is accepted but ignored to keep the JS API stable.
#[tauri::command]
fn init_drive(token: String) -> Result<String, String> {
    let _ = token;
    let dir = vorp_save_dir()?;
    Ok(dir.to_string_lossy().to_string())
}

/// No-op now that the cloud projection is gone. Kept callable so the JS
/// "vault changed → refresh" call sites don't have to be touched.
#[tauri::command]
fn refresh_drive() -> Result<u32, String> { Ok(0) }

#[tauri::command]
fn update_quick_send(friends: Vec<QuickSendEntry>) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let entries: Vec<(String, String)> = friends.into_iter().map(|f| (f.id, f.name)).collect();
        update_quick_send_registry(entries);
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = friends;
        Err("Explorer Quick Send is only available on Windows".into())
    }
}

/// Parse CLI args to find the action + path
fn parse_cli_args(args: &[String]) -> (Option<String>, Option<String>, Option<String>) {
    let mut action = None;
    let mut path = None;
    let mut friend_id = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--send-to-friend-id" => {
                action = Some(args[i].clone());
                if let Some(fid) = args.get(i + 1) {
                    friend_id = Some(fid.clone());
                }
                if let Some(p) = args.get(i + 2) {
                    path = Some(p.clone());
                }
                i += 3;
            }
            "--generate-code" | "--send-to-friend" | "--send-to-phone" => {
                action = Some(args[i].clone());
                if let Some(p) = args.get(i + 1) {
                    path = Some(p.clone());
                }
                i += 2;
            }
            _ => { i += 1; }
        }
    }
    // For --send-to-friend-id, encode friendId into path as "friendId|filePath"
    if action.as_deref() == Some("--send-to-friend-id") {
        if let (Some(fid), Some(p)) = (friend_id, path) {
            return (action, Some(format!("{}|{}", fid, p)), None);
        }
        return (action, None, None);
    }
    (action, path, None)
}

/// Returns true if this action needs the window to be visible.
/// Generate Code is silent now: it generates the code, copies to
/// clipboard, fires a notification — no UI surface needed.
fn action_needs_window(action: &str) -> bool {
    // Right-click "Send to Friend" now opens the main window pointed at
    // the recipient (the JS handler navigates + setSelectedContact, then
    // auto-hides when the send completes). Previously this was a silent
    // flow paired with a corner popup — users couldn't tell whether VORP
    // was doing anything, and a stuck popup-at-93% on a failed send had
    // no path back to "the file failed because X." Visible window = the
    // user can see what's happening.
    !matches!(action, "--generate-code")
}

/// Emit the right event to the frontend based on the CLI action.
/// Unknown actions are dropped silently — there's no "default" fallback
/// because a stale --vault-upload from a pre-cleanup install would
/// otherwise trigger a no-longer-handled event.
fn emit_action(handle: &tauri::AppHandle, action: &str, path: String) {
    if let Some(event_name) = action_event_name(action) {
        let _ = handle.emit(event_name, path);
    }
}

/// Map a CLI action flag to the Tauri event name React listens for.
/// Returned `None` means "drop this action" — see emit_action above.
fn action_event_name(action: &str) -> Option<&'static str> {
    match action {
        "--generate-code"     => Some("generate-code"),
        "--send-to-friend"    => Some("send-to-friend"),
        "--send-to-friend-id" => Some("send-to-friend-id"),
        "--send-to-phone"     => Some("send-to-phone"),
        _ => None,
    }
}

/// A file the person right-clicked in Explorer ("Send to Friend") counts as
/// picked by them, same as the file dialog: add it to the fs scope so
/// open_path will accept it. `path` may be "friendId|filePath".
fn allow_cli_path(app: &tauri::AppHandle, path: Option<&str>) {
    use tauri_plugin_fs::FsExt;
    let Some(raw) = path else { return };
    let file = raw.split_once('|').map(|(_, p)| p).unwrap_or(raw);
    let p = std::path::Path::new(file);
    if p.is_file() {
        if let Some(scope) = app.try_fs_scope() { let _ = scope.allow_file(p); }
    }
}

/// Shrink the main window to the monitor's work area if the default size
/// doesn't fit, then center it there.
fn fit_main_window(window: &tauri::WebviewWindow) {
    const DEFAULT_W: f64 = 720.0;
    const DEFAULT_H: f64 = 500.0;
    const MIN_H: f64 = 440.0;
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let avail_h = area.size.height as f64 / scale;
    let avail_w = area.size.width as f64 / scale;
    let h = DEFAULT_H.min(avail_h - 8.0).max(MIN_H);
    let w = DEFAULT_W.min(avail_w).max(1.0);
    if h < DEFAULT_H || w < DEFAULT_W {
        let _ = window.set_size(tauri::LogicalSize::new(w, h));
    }
    // Center inside the work area (not the full screen), so a bottom
    // taskbar never covers the window.
    let pw = (w * scale) as i32;
    let ph = (h * scale) as i32;
    let x = area.position.x + (area.size.width as i32 - pw) / 2;
    let y = area.position.y + (area.size.height as i32 - ph) / 2;
    let _ = window.set_position(tauri::PhysicalPosition::new(x.max(area.position.x), y.max(area.position.y)));
}

/// Path to the cold-start pending-action handoff file. Lives in the
/// per-user config dir so it's per-install and OS-correct. Written by
/// the Rust setup() callback when the app is launched with CLI args
/// (cold start), read once by JS on mount via take_pending_action(),
/// then deleted. Replaces the v0.6.x 5-second sleep that previously
/// stalled cold-start context-menu actions waiting for the JS listener
/// to register — now JS can take its time and the action is still there
/// when it asks.
fn pending_action_path() -> Option<std::path::PathBuf> {
    let dir = dirs::config_dir()?.join("vorp");
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join("pending-action.json"))
}

fn write_pending_action(action: &str, path: &str) {
    let Some(file) = pending_action_path() else { return };
    let body = serde_json::json!({
        "action": action,
        "path": path,
        "ts": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0),
    });
    let _ = std::fs::write(&file, serde_json::to_vec(&body).unwrap_or_default());
}

/// Read + consume the cold-start pending-action handoff. Returns the
/// event name (already mapped from the CLI flag) and payload path. The
/// file is deleted unconditionally so a stale handoff can't fire on a
/// later launch.
#[tauri::command]
fn take_pending_action() -> Option<serde_json::Value> {
    let file = pending_action_path()?;
    let bytes = std::fs::read(&file).ok()?;
    let _ = std::fs::remove_file(&file);
    let val: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let action = val.get("action")?.as_str()?;
    let path = val.get("path")?.as_str()?;
    let event = action_event_name(action)?;
    // Drop pending actions older than 5 minutes — if React hasn't picked
    // it up by then, the user has long since moved on and re-firing
    // would be confusing.
    let ts = val.get("ts").and_then(|v| v.as_u64()).unwrap_or(0);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if now > ts && now - ts > 5 * 60 * 1000 { return None; }
    Some(serde_json::json!({ "event": event, "path": path }))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Parse args from THIS launch
    let args: Vec<String> = std::env::args().collect();
    let (cli_action, cli_path, _) = parse_cli_args(&args);
    // System-startup launches (Run registry) include `--autostart` so we
    // know to start in the tray instead of popping the main window in
    // the user's face right after they log in. Manual launches (Start
    // menu, double-click .exe) don't pass this flag, so they behave
    // exactly as before — window shows immediately.
    let is_autostart = args.iter().any(|a| a == "--autostart");

    // Drop any prestage records whose 24h TTL has lapsed. The S3
    // lifecycle rule on `prewarm/*` removes the bucket objects in
    // parallel; this keeps the local cache from offering stale hits.
    let _ = prestage::prestage_sweep_expired();
    // Same for the P2P-direct prestage records (v0.8.0). After 24h
    // the recipient may have evicted some chunks via chunkstore LRU,
    // so a release-time assembly would partially fail.
    let _ = prestage_p2p::p2p_prestage_sweep_expired();

    let builder = tauri::Builder::default();
    #[cfg(target_os = "windows")]
    let builder = builder
        .append_invoke_initialization_script("window.__VORP_WINDOWS_INTEGRATIONS__ = true;")
        .plugin(tauri_plugin_updater::Builder::new().build());
    let builder = builder
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_drag::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_deep_link::init());
    // Single-instance guard: release builds only. Debug builds skip it so a
    // dev copy can run beside the installed app — and two dev copies beside
    // each other (separate WEBVIEW2_USER_DATA_FOLDER = separate logins) for
    // two-seat testing of live sessions on one machine.
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
        let (action, path, _) = parse_cli_args(&argv);
        allow_cli_path(app, path.as_deref());

        // Only bring window to front for actions that need UI
        let needs_window = action.as_deref().map(action_needs_window).unwrap_or(true);
        if needs_window {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }

        if let (Some(act), Some(p)) = (action, path) {
            emit_action(app, &act, p);
        }
    }));
    builder
        .invoke_handler(tauri::generate_handler![write_clipboard, update_quick_send, read_file_bytes, read_file_range, get_file_size, upload_file_part_put, upload_file_put, list_folder_files, folder_archive::pack_folder, folder_archive::unpack_folder, folder_archive::path_is_dir, folder_archive::remove_temp_archive, download_to_downloads, download_to_temp, download_streamed, save_received_file, recv_open, recv_write, recv_close, recv_abort, keep_awake, set_run_on_startup, get_run_on_startup, init_drive, refresh_drive, open_vorp_folder, open_path, set_shared_token, get_shared_token, set_tray_dot, set_tray_tooltip, show_send_popup, hide_send_popup, take_pending_action, get_receive_folder, set_receive_folder, outbox::outbox_add, outbox::outbox_list, outbox::outbox_remove, outbox::outbox_record_attempt, outbox::outbox_mark_failed, chunker::chunk_file, chunkstore::chunks_have, chunkstore::chunk_put, chunkstore::chunk_get, chunkstore::chunk_assemble, prestage::prestage_upload, prestage::prestage_get, prestage::prestage_list, prestage::prestage_remove, prestage::prestage_sweep_expired, prestage::prestage_hash_file, prestage::prestage_download_decrypt, watcher::watcher_set_dirs, watcher::watcher_default_dirs, chat_windows::show_send_chat_window, chat_windows::show_receive_chat_window, prestage_p2p::p2p_prestage_record, prestage_p2p::p2p_prestage_get, prestage_p2p::p2p_prestage_list, prestage_p2p::p2p_prestage_remove, prestage_p2p::p2p_prestage_sweep_expired, queue_crypto::queue_encrypt_and_upload_part, queue_crypto::queue_download_decrypt_streaming, onnx_predictor::onnx_predictor_load, onnx_predictor::onnx_predictor_loaded, onnx_predictor::onnx_predictor_unload, onnx_predictor::onnx_predictor_score, onnx_predictor::onnx_predictor_meta, prestage_seal::p2p_seal_file, prestage_seal::p2p_unseal_assemble, agent_live::agent_session_start, agent_live::agent_session_steer, agent_live::agent_session_stop, agent_live::agent_session_log, bridge::bridge_respond, bridge::bridge_install_skill, bridge::bridge_install_plugin, taskbar_overlay::set_taskbar_overlay, term::term_host_start, term::term_host_write, term::term_mirror_start, term::term_mirror_push, term::term_set_typing, term::term_history, term::term_open_viewer, term::term_stop, show_incoming_file_toast_cmd])
        .setup(move |app| {
            // Local agent bridge: loopback HTTP door so the user's own
            // Claude (or any local tool) can trigger real VORP sends.
            bridge::start(app.handle().clone());
            #[cfg(target_os = "windows")]
            {
                register_context_menu();
                ensure_start_menu_shortcut();
                // Migration from v0.6.x cloud projection: deregister the
                // CfAPI sync root so Explorer stops treating ~/VORP/ as
                // a cloud drive. Idempotent; harmless on fresh installs.
                drive::unregister();
                // Then put back a PLAIN "VORP" shortcut in the Explorer
                // sidebar (no cloud projection — can't wedge), so the folder
                // is easy to reach while VORP is installed. (v0.7.3)
                drive::ensure_folder_shortcut();
            }

            // vorp:// URI scheme handling. The interactive Windows
            // toast in toast.rs fires action URLs like
            // `vorp://action/accept/<transferId>` when the user
            // clicks Accept/Decline. tauri-plugin-deep-link routes
            // those into this running instance (Windows handles via
            // the URI-scheme registration written at first run by the
            // plugin). We parse the action + transferId and emit a
            // single Tauri event the webview already listens for.
            #[cfg(target_os = "windows")]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                // Register the scheme at runtime — idempotent and
                // user-scoped (HKCU). Means dev builds get the same
                // behaviour as installed ones without an installer
                // change.
                let _ = app.deep_link().register("vorp");
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    use tauri::Emitter;
                    for url in event.urls() {
                        let s = url.to_string();
                        // Toast Accept / Decline buttons fire
                        // vorp://action/<verb>/<id> — preserve the
                        // structured event for the existing JS handler.
                        if let Some((verb, id)) = toast::parse_action_url(&s) {
                            // Any web page can fire vorp:// links, so only
                            // act on ones matching a toast VORP itself showed
                            // in the last few minutes. Accept/decline are
                            // one-shot.
                            if toast::honor_action(&verb, &id) {
                                let _ = handle.emit("toast-action", serde_json::json!({
                                    "verb": verb,
                                    "transferId": id,
                                }));
                            }
                            continue;
                        }
                        // Stray vorp://action/... links that didn't parse
                        // are dropped rather than forwarded raw.
                        if s.starts_with("vorp://action/") { continue; }
                        // Anything else (passkey callbacks, future
                        // deep-link routes) goes out as a raw URL the
                        // webview can parse itself.
                        let _ = handle.emit("deep-link", &s);
                    }
                });
            }

            // System-startup launch: the Run-registry entry includes
            // `--autostart` (see set_run_on_startup). Hide the main
            // window so the user comes back to their machine, signs in,
            // and finds VORP quietly in the tray — not a window in their
            // face. The tray icon + queue polling all still run; the
            // user can click the tray to bring the window up if they
            // want. Manual launches don't have this flag and behave
            // exactly as before.
            if is_autostart {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
            }
            // NOTE: explicitly setting AppUserModelID broke the taskbar icon
            // because the string has to match the NSIS shortcut's registered
            // AUMID exactly. For installed builds Windows auto-resolves AUMID
            // from the Start Menu shortcut, so notifications work without this
            // call. Dev-build notifications remain silent (acceptable).

            let show = MenuItem::with_id(app, "show", "Show VORP", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;

            TrayIconBuilder::with_id("main")
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .menu_on_left_click(false)  // left click opens VORP, only right click shows menu
                .tooltip("VORP")
                .on_menu_event(|app, event| {
                    match event.id.as_ref() {
                        "show" => {
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.show();
                                let _ = window.set_focus();
                            }
                        }
                        "quit" => {
                            app.exit(0);
                        }
                        _ => {}
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    use tauri::tray::{TrayIconEvent, MouseButton, MouseButtonState};
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        if let Some(window) = tray.app_handle().get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                        }
                    }
                })
                .build(app)?;

            // Tray-drop catcher is currently disabled. The Win11 shell
            // auto-activates apps on tray/taskbar hover, which fights
            // the overlay's drop target — DragEnter fires correctly,
            // but the main app window also surfaces, breaking the
            // "drag-continue to contact" UX. Code stays in tree
            // (`tray_drop.rs`) for the next attempt with a different
            // anchor (e.g. always-visible corner pill).
            //
            // #[cfg(target_os = "windows")]
            // {
            //     use windows::Win32::Foundation::HWND as WinHwnd;
            //     tray_drop::install_tray_drop_target(app.handle().clone(), WinHwnd::default(), 0, None);
            // }

            // Small screens: 1366x768 at 150% leaves ~480 logical px of work
            // area, less than the 500 px default height, which pushed the
            // bottom of the (non-resizable) window under the taskbar. Shrink
            // to fit (never below minHeight 440; the layout scrolls) and
            // re-center within the work area.
            if let Some(window) = app.get_webview_window("main") {
                fit_main_window(&window);
            }

            // Window effects (Mica) are configured in tauri.conf.json
            // via windowEffects. On Windows 10 or if Mica fails, fall back
            // to acrylic with a light tint so the backdrop still has depth.
            #[cfg(target_os = "windows")]
            if let Some(window) = app.get_webview_window("main") {
                use window_vibrancy::{apply_mica, apply_acrylic};
                // Try Mica first (Windows 11). If that fails (Win10), use acrylic.
                if apply_mica(&window, Some(true)).is_err() {
                    let _ = apply_acrylic(&window, Some((10, 10, 16, 180)));
                }
            }

            allow_cli_path(app.handle(), cli_path.as_deref());
            if let (Some(action), Some(path)) = (cli_action.clone(), cli_path.clone()) {
                let needs_window = action_needs_window(&action);
                // For silent actions (e.g. --generate-code) we hide the
                // window IMMEDIATELY at boot so the user doesn't see a
                // flash of the dashboard. The action handler in JS still
                // runs because the WebView mounts even when the window
                // is hidden.
                if !needs_window {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.hide();
                    }
                }
                // Persist the action to disk and let React pick it up on
                // mount via take_pending_action. Replaces the v0.6.x 5s
                // sleep that was guessing how long React would take —
                // now there's no race and no fixed wait. JS calls
                // take_pending_action() once its listeners are wired,
                // dispatches via the same code path as the live event.
                write_pending_action(&action, &path);
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Hide-to-tray only applies to the main app window. The
                // dedicated chat-send-* / chat-receive-* windows the
                // user spawns per-friend in v0.7.26 must actually close
                // when the X is clicked — otherwise they pile up
                // invisibly and the next show_*_chat_window for the
                // same label silently focuses the hidden one
                // (reported: "yep vorp hanged" 2026-05-23, blank window
                // user couldn't dismiss). Same for the send-popup which
                // we hide via its own hide_send_popup command anyway.
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
                // Any other window (chat-send-*, chat-receive-*, etc.):
                // let the close go through. Tauri default behaviour
                // is to destroy the window, which is exactly right.
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

// ─── Tests ──────────────────────────────────────────────────────────────────
//
// Exercises the streaming-receive disk plumbing (recv_files map +
// write_chunk_to_handle) without standing up a Tauri runtime. We can't
// invoke the #[tauri::command] entry points from a unit test because
// they take tauri::ipc::Request, but write_chunk_to_handle is the same
// code path minus IPC parsing — testing it covers the load-bearing
// streaming-write logic.
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn unsupported_desktop_operations_report_errors() {
        assert!(set_run_on_startup(true).is_err());
        assert!(set_run_on_startup(false).is_err());
        assert!(get_run_on_startup().is_err());
        assert!(keep_awake(true).is_err());
        assert!(keep_awake(false).is_err());
        assert!(term::term_open_viewer(String::new(), String::new(), 80, 24)
            .unwrap_err().contains("only available on Windows"));
        assert!(update_quick_send(Vec::new()).is_err());
        assert!(show_incoming_file_toast_cmd(String::new(), String::new(), String::new(), None).is_err());
    }

    #[test]
    fn streaming_write_assembles_correct_file_from_out_of_order_chunks() {
        const CHUNK: usize = 256 * 1024;
        const N_CHUNKS: usize = 32;             // 8 MB total
        const TOTAL: usize = CHUNK * N_CHUNKS;

        // Generate deterministic test pattern: each chunk starts with its
        // index byte so we can detect any seek/offset bug immediately.
        let mut expected = vec![0u8; TOTAL];
        for i in 0..N_CHUNKS {
            for j in 0..CHUNK {
                expected[i * CHUNK + j] = ((i + j) & 0xFF) as u8;
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let (handle_id, dest) = open_test_receive(&dir, "shuffle.bin", TOTAL as u64);

        // Shuffle chunk order with a deterministic-ish swap so the test
        // exercises seek-write rather than sequential append. Linear
        // congruential is good enough — we just want non-monotonic.
        let mut order: Vec<usize> = (0..N_CHUNKS).collect();
        let mut rng_state: u64 = 0x9E37_79B9_7F4A_7C15;
        for i in (1..order.len()).rev() {
            rng_state = rng_state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let j = (rng_state >> 32) as usize % (i + 1);
            order.swap(i, j);
        }

        for chunk_idx in order {
            let offset = (chunk_idx * CHUNK) as u64;
            let bytes = &expected[chunk_idx * CHUNK..(chunk_idx + 1) * CHUNK];
            write_chunk_to_handle(handle_id, offset, bytes).expect("write_chunk_to_handle");
        }

        recv_close(handle_id).unwrap();

        // Read back and verify byte-for-byte. If any seek went wrong, this
        // catches it — the per-chunk checksum-via-pattern is precise.
        let mut got = Vec::with_capacity(TOTAL);
        std::fs::File::open(&dest).unwrap().read_to_end(&mut got).unwrap();
        assert_eq!(got.len(), TOTAL, "file size mismatch");
        assert_eq!(got, expected, "byte content mismatch — seek/offset bug?");
    }

    /// Concurrent writes from multiple "channels" (the engine fans out
    /// across N RTCDataChannels). We serialize through the global mutex,
    /// so this checks that the lock is held correctly and chunks from
    /// different threads don't corrupt each other.
    #[test]
    fn streaming_write_handles_concurrent_chunks() {
        const CHUNK: usize = 64 * 1024;
        const N_CHUNKS: usize = 64;             // 4 MB total
        const TOTAL: usize = CHUNK * N_CHUNKS;
        const N_WORKERS: usize = 4;

        let mut expected = vec![0u8; TOTAL];
        for i in 0..N_CHUNKS {
            for j in 0..CHUNK {
                expected[i * CHUNK + j] = ((i * 7 + j * 3) & 0xFF) as u8;
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let (handle_id, dest) = open_test_receive(&dir, "concurrent.bin", TOTAL as u64);

        let expected_arc = std::sync::Arc::new(expected.clone());
        let mut handles = Vec::new();
        for w in 0..N_WORKERS {
            let exp = expected_arc.clone();
            handles.push(std::thread::spawn(move || {
                let mut i = w;
                while i < N_CHUNKS {
                    let offset = (i * CHUNK) as u64;
                    let bytes = &exp[i * CHUNK..(i + 1) * CHUNK];
                    write_chunk_to_handle(handle_id, offset, bytes).unwrap();
                    i += N_WORKERS;
                }
            }));
        }
        for h in handles { h.join().unwrap(); }

        recv_close(handle_id).unwrap();

        let mut got = Vec::with_capacity(TOTAL);
        std::fs::File::open(&dest).unwrap().read_to_end(&mut got).unwrap();
        assert_eq!(got, expected, "concurrent writes corrupted file");
    }

    /// Wire file names must not escape the receive folder on Windows
    /// (drive prefixes, ADS colons, device names, trailing dots).
    #[test]
    fn sanitize_segment_neutralizes_windows_escapes() {
        assert_eq!(sanitize_segment("C:"), "C_");
        assert_eq!(sanitize_segment("a:b.txt"), "a_b.txt");
        assert_eq!(sanitize_segment("CON"), "_CON");
        assert_eq!(sanitize_segment("nul.txt"), "_nul.txt");
        assert_eq!(sanitize_segment("COM1"), "_COM1");
        assert_eq!(sanitize_segment("COM0"), "COM0");
        assert_eq!(sanitize_segment("report."), "report");
        assert_eq!(sanitize_segment("..."), "_");
        assert_eq!(sanitize_segment("photo.jpg"), "photo.jpg");
        assert!(!is_reserved_device_name("console.txt"));
        // The joined result must be a plain relative path.
        let joined: Vec<String> = "C:/Windows/evil.exe".split('/').map(sanitize_segment).collect();
        let p = std::path::PathBuf::from(joined.join("/"));
        assert!(p.components().all(|c| matches!(c, std::path::Component::Normal(_))));
    }

    /// Superscript port numbers and the console handles are device names
    /// too, in any case, with or without an extension.
    #[test]
    fn reserved_names_cover_superscripts_and_console_handles() {
        for bad in [
            "COM¹", "com²", "Com³.txt", "LPT¹", "lpt².log", "LPT³",
            "CONIN$", "conin$.txt", "CONOUT$", "ConOut$.dat", "COM9", "lpt1.txt",
        ] {
            assert!(is_reserved_device_name(bad), "{bad}");
        }
        for ok in ["COM0", "COM10", "COM¹0", "COM⁴", "CONIN", "CONOUT", "CONIN$X", "LPT", "comic.txt"] {
            assert!(!is_reserved_device_name(ok), "{ok}");
        }
        assert_eq!(sanitize_segment("COM¹.txt"), "_COM¹.txt");
        assert_eq!(sanitize_segment("conout$"), "_conout$");
    }

    /// open_path must never launch code: only allowlisted plain media and
    /// documents open directly; everything else (unknown types, archives,
    /// no extension) is revealed instead.
    #[test]
    fn only_allowlisted_files_open_directly() {
        use std::path::Path;
        for reveal in [
            "a.exe", "A.EXE", "x.ps1", "evil.exe.", "evil.exe ", "s.appref-ms", "l.lnk", "j.js",
            "m.settingcontent-ms", "s.py", "s.pyw", "d.iso", "d.img", "d.vhd", "d.vhdx", "c.rdp",
            "p.msp", "p.mst", "w.ws", "w.wsc", "w.sct", "x.xbap", "j.jnlp", "a.appinstaller",
            "w.website", "m.mht", "m.mhtml", "c.cer", "a.accde", "a.mdb", "x.xlam", "t.theme",
            "t.themepack", "s.searchConnector-ms", "archive.zip", "a.7z", "a.rar", "page.html",
            "img.svg", "m.docm", "m.xlsm", "photo.jpg.exe", "photo.jpg:evil.exe", "exe", "README",
            "tool.app", "tool.command", "installer.pkg", "installer.dmg", "workflow.workflow",
        ] {
            assert!(!is_safe_to_open(Path::new(reveal)), "{reveal}");
        }
        for ok in [
            "photo.jpg", "PHOTO.JPEG", "report.pdf", "notes.txt", "clip.mp4", "song.mp3",
            "data.csv", "plan.docx", "sheet.xlsx", "deck.pptx", "notes.md", "photo.png.",
        ] {
            assert!(is_safe_to_open(Path::new(ok)), "{ok}");
        }
    }

    #[test]
    fn folder_reveal_matches_the_platform_open_policy() {
        assert_eq!(
            should_reveal_path(&std::env::temp_dir()),
            cfg!(target_os = "macos"),
        );
    }

    #[test]
    fn file_reveal_matches_safe_open_policy() {
        let dir = std::env::temp_dir();
        let safe = dir.join(format!("vorp-open-safe-{}.txt", std::process::id()));
        let unsafe_file = dir.join(format!("vorp-open-unsafe-{}.exe", std::process::id()));
        std::fs::write(&safe, b"x").unwrap();
        std::fs::write(&unsafe_file, b"x").unwrap();
        let result = (should_reveal_path(&safe), should_reveal_path(&unsafe_file));
        let _ = std::fs::remove_file(&safe);
        let _ = std::fs::remove_file(&unsafe_file);
        assert_eq!(result, (false, true));
    }

    /// Bytes past the size announced at open are refused.
    #[test]
    fn write_past_announced_size_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let (handle_id, dest) = open_test_receive(&dir, "overrun.bin", 10);
        write_chunk_to_handle(handle_id, 0, b"0123456789").expect("in range");
        assert!(write_chunk_to_handle(handle_id, 5, b"0123456789").is_err());
        assert!(write_chunk_to_handle(handle_id, u64::MAX, b"x").is_err());
        recv_close(handle_id).expect("close");
        assert_eq!(std::fs::metadata(&dest).unwrap().len(), 10);
    }

    /// recv_close behavior: writing after close must fail (handle removed
    /// from the map). Catches a class of bug where the close races with
    /// in-flight writes.
    #[test]
    fn write_after_close_fails_with_invalid_handle() {
        let dir = tempfile::tempdir().unwrap();
        let (handle_id, _) = open_test_receive(&dir, "closed.bin", 5);

        write_chunk_to_handle(handle_id, 0, b"hello").expect("first write ok");
        recv_close(handle_id).expect("close ok");
        let err = write_chunk_to_handle(handle_id, 5, b"world").unwrap_err();
        assert!(err.contains("invalid handle id"), "got: {}", err);
    }

    fn open_test_receive(
        dir: &tempfile::TempDir, name: &str, expected: u64,
    ) -> (u64, std::path::PathBuf) {
        open_receive_in_dir(&dir.path().canonicalize().unwrap(), name, expected).unwrap()
    }

    #[test]
    fn queue_download_checks_announced_size_even_with_valid_http_length() {
        use std::io::{Read, Write};
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/fixture", server.local_addr().unwrap());
        let responder = std::thread::spawn(move || {
            for _ in 0..3 {
                let (mut socket, _) = server.accept().unwrap();
                let mut request = [0; 4096];
                assert!(socket.read(&mut request).unwrap() > 0);
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nConnection: close\r\n\r\nx").unwrap();
            }
        });
        for expected in [1, 10, 0] {
            let result = tauri::async_runtime::block_on(stream_url_to_file(
                &url, tempfile::tempfile().unwrap(), Some(expected),
            ));
            assert_eq!(result.is_ok(), expected == 1, "{result:?}");
        }
        responder.join().unwrap();
    }

    #[test]
    fn receive_abort_cleans_partial_output() {
        let dir = tempfile::tempdir().unwrap();
        let (id, path) = open_test_receive(&dir, "incoming.bin", 10);
        let (other, other_path) = open_test_receive(&dir, "incoming.bin", 5);
        assert_eq!(other_path.file_name().unwrap(), "incoming (2).bin");
        write_chunk_to_handle(id, 0, b"first").unwrap();
        recv_abort(id).unwrap();
        assert!(!path.exists());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        assert!(write_chunk_to_handle(id, 5, b"later").is_err());
        recv_abort(id).unwrap();

        let (id, retry_path) = open_test_receive(&dir, "incoming.bin", 5);
        assert_eq!(retry_path, path);
        write_chunk_to_handle(other, 0, b"other").unwrap();
        write_chunk_to_handle(id, 0, b"retry").unwrap();
        recv_close(other).unwrap();
        recv_close(id).unwrap();
        #[cfg(target_os = "macos")]
        util::verify_downloaded(&path).unwrap();
        assert_eq!(std::fs::read(path).unwrap(), b"retry");
        assert_eq!(std::fs::read(other_path).unwrap(), b"other");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn incomplete_receive_cannot_close_successfully() {
        let dir = tempfile::tempdir().unwrap();
        for writes in [None, Some((0, &b"early"[..])), Some((5, &b"later"[..]))] {
            let (id, path) = open_test_receive(&dir, "incoming.bin", 10);
            if let Some((offset, bytes)) = writes {
                write_chunk_to_handle(id, offset, bytes).unwrap();
            }
            assert!(recv_close(id).is_err());
            assert!(!path.exists());
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        }

        let (id, path) = open_test_receive(&dir, "incoming.bin", 0);
        recv_close(id).unwrap();
        assert_eq!(std::fs::metadata(path).unwrap().len(), 0);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn receive_rejects_replaced_destination() {
        let dir = tempfile::tempdir().unwrap();
        let (id, path) = open_test_receive(&dir, "incoming.bin", 5);
        std::fs::write(&path, b"replacement").unwrap();
        assert!(write_chunk_to_handle(id, 0, b"hello").is_err());
        recv_abort(id).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"replacement");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);

        std::fs::remove_file(&path).unwrap();
        let (id, path) = open_test_receive(&dir, "incoming.bin", 5);
        write_chunk_to_handle(id, 0, b"hello").unwrap();
        std::fs::write(&path, b"replacement").unwrap();
        assert!(recv_close(id).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"replacement");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn receive_rejects_replaced_parent_directory() {
        let dir = tempfile::tempdir().unwrap();
        let (id, path) = open_test_receive(&dir, "selected/incoming.bin", 10);
        let parent = path.parent().unwrap();
        let original = dir.path().join("original");
        std::fs::rename(parent, &original).unwrap();
        std::fs::create_dir(parent).unwrap();
        std::fs::write(&path, b"replacement").unwrap();
        assert!(write_chunk_to_handle(id, 0, b"hello").is_err());
        recv_abort(id).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"replacement");
        assert_eq!(std::fs::read_dir(&original).unwrap().count(), 0);
    }
}
