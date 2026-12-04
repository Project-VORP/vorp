// VORP Drive — Windows CfAPI sync provider (DISABLED in v0.6.27).
// Kept compiled so we can revisit the cloud-projection flow later
// without fishing it back out of git history.
#![allow(dead_code)]
// VORP Drive — Windows CfAPI sync provider
//
// Projects the user's VORP vault (/api/storage) into a folder at
// C:\Users\<name>\VORP\ so files appear in Explorer as cloud placeholders.
//
// Flow:
//   1. register()  — CfRegisterSyncRoot creates a cloud-provider folder
//   2. connect()   — CfConnectSyncRoot attaches our FETCH_DATA callback
//   3. refresh()   — GET /api/storage, CfCreatePlaceholders for each file
//   4. (lazy)      — Explorer double-click → FETCH_DATA → /api/storage/:id/download

#![cfg(target_os = "windows")]

use std::collections::HashMap;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Deserialize;

use windows::core::{GUID, HRESULT, PCWSTR};
use windows::Win32::Foundation::STATUS_SUCCESS;
use windows::Win32::Storage::CloudFilters::*;
use windows::Win32::Storage::FileSystem::FILE_BASIC_INFO;
use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};

// Stable provider GUID — must be non-zero and unique per provider.
const VORP_PROVIDER_GUID: GUID = GUID::from_u128(0x5F2E9A3B_7C4D_4E5A_B8C1_9D3E4F5A6B7C);

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
struct FileRecord {
    file_id: String,
    // Seconds since epoch at last upload — used to detect user edits.
    mtime: u64,
    size: i64,
}

fn state_file_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join("AppData").join("Local").join("vorp").join("drive_state.json"))
}

/// Persist FILE_ID_MAP to disk so the next process launch knows what was
/// synced last session. Used to detect deletes the user made while VORP
/// wasn't running.
fn save_state() {
    let Some(path) = state_file_path() else { return };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let map = FILE_ID_MAP.lock().unwrap();
    if let Some(m) = map.as_ref() {
        if let Ok(json) = serde_json::to_string(m) {
            let _ = std::fs::write(&path, json);
        }
    }
}

fn load_state() -> Option<HashMap<String, FileRecord>> {
    let path = state_file_path()?;
    let data = std::fs::read_to_string(&path).ok()?;
    serde_json::from_str(&data).ok()
}

static AUTH_TOKEN: Mutex<Option<String>> = Mutex::new(None);
static CONNECTION_KEY: Mutex<Option<i64>> = Mutex::new(None);
// name (relative to sync root) -> FileRecord. Used by the watcher to
// resolve deletes/renames/modifications back to the vault.
static FILE_ID_MAP: Mutex<Option<HashMap<String, FileRecord>>> = Mutex::new(None);
// Set once so we don't spawn the watcher twice.
static WATCHER_STARTED: Mutex<bool> = Mutex::new(false);

pub fn log(msg: &str) {
    use std::io::Write;
    static LOG_LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOG_LOCK.lock().unwrap();

    let Some(home) = dirs::home_dir() else { return };
    let log_dir = home.join("AppData").join("Local").join("vorp");
    let _ = std::fs::create_dir_all(&log_dir);
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_dir.join("drive.log"))
    {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        // Format then single write_all to avoid interleaving across threads.
        let line = format!("[{ts}] {msg}\n");
        let _ = f.write_all(line.as_bytes());
    }
}

const PROVIDER_ID: &str = "VORP";
const PROVIDER_NAME: &str = "VORP Drive";
const PROVIDER_VERSION: &str = "1.0.0";
const API_BASE: &str = "https://vorp-app.netlify.app";

pub fn sync_root_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join("VORP"))
}

pub fn set_auth_token(token: String) {
    *AUTH_TOKEN.lock().unwrap() = Some(token);
}

fn get_auth_token() -> Option<String> {
    AUTH_TOKEN.lock().unwrap().clone()
}

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

// ---------- API shape ----------

#[derive(Deserialize, Debug, Clone)]
struct ApiFile {
    #[serde(rename = "fileId")]
    file_id: String,
    name: String,
    size: i64,
    #[serde(rename = "isFolder", default)]
    is_folder: bool,
    #[serde(rename = "createdAt")]
    created_at: String,
}

#[derive(Deserialize)]
struct ApiFileList {
    files: Vec<ApiFile>,
}

fn fetch_vault_files() -> Result<Vec<ApiFile>, String> {
    let token = get_auth_token().ok_or_else(|| "no auth token".to_string())?;
    let url = format!("{}/api/storage", API_BASE);
    let resp = reqwest::blocking::Client::new()
        .get(&url)
        .bearer_auth(&token)
        .send()
        .map_err(|e| format!("GET /api/storage: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("GET /api/storage: HTTP {}", resp.status()));
    }
    let list: ApiFileList = resp.json().map_err(|e| format!("parse storage: {e}"))?;
    Ok(list.files.into_iter().filter(|f| !f.is_folder).collect())
}

// ---------- FETCH_PLACEHOLDERS callback ----------
//
// Called by Windows whenever Explorer (or any app) enumerates a sync-root
// directory for the first time. We already create placeholders eagerly in
// refresh_placeholders, so this stub just tells the OS "there's nothing more
// to fetch" — otherwise directory listings time out.

unsafe extern "system" fn fetch_placeholders_callback(
    callback_info: *const CF_CALLBACK_INFO,
    _callback_params: *const CF_CALLBACK_PARAMETERS,
) {
    let info = &*callback_info;

    let mut op_info = CF_OPERATION_INFO::default();
    op_info.StructSize = std::mem::size_of::<CF_OPERATION_INFO>() as u32;
    op_info.Type = CF_OPERATION_TYPE_TRANSFER_PLACEHOLDERS;
    op_info.ConnectionKey = info.ConnectionKey;
    op_info.TransferKey = info.TransferKey;

    let mut op_params = CF_OPERATION_PARAMETERS::default();
    op_params.ParamSize = std::mem::size_of::<CF_OPERATION_PARAMETERS>() as u32;
    op_params.Anonymous.TransferPlaceholders = CF_OPERATION_PARAMETERS_0_7 {
        CompletionStatus: STATUS_SUCCESS,
        PlaceholderTotalCount: 0,
        PlaceholderArray: std::ptr::null_mut(),
        PlaceholderCount: 0,
        EntriesProcessed: 0,
        Flags: CF_OPERATION_TRANSFER_PLACEHOLDERS_FLAG_DISABLE_ON_DEMAND_POPULATION,
    };

    let _ = CfExecute(&op_info, &mut op_params);
}

// ---------- FETCH_DATA callback ----------

unsafe extern "system" fn fetch_data_callback(
    callback_info: *const CF_CALLBACK_INFO,
    callback_params: *const CF_CALLBACK_PARAMETERS,
) {
    let info = &*callback_info;
    let params = &*callback_params;
    let fd = params.Anonymous.FetchData;

    // Read the file identity we stored at placeholder-creation time (the fileId UUID).
    let id_len = info.FileIdentityLength as usize;
    let id_slice = std::slice::from_raw_parts(info.FileIdentity as *const u8, id_len);
    let file_id = match std::str::from_utf8(id_slice) {
        Ok(s) => s.trim_end_matches('\0').to_string(),
        Err(_) => return,
    };

    let token = match get_auth_token() {
        Some(t) => t,
        None => return,
    };

    // 1. Ask the API for a signed download URL.
    let url = format!("{}/api/storage/{}/download", API_BASE, file_id);
    let client = reqwest::blocking::Client::new();
    let download_url: String = match client.get(&url).bearer_auth(&token).send() {
        Ok(r) if r.status().is_success() => {
            #[derive(Deserialize)]
            struct D { #[serde(rename = "downloadUrl")] download_url: String }
            match r.json::<D>() { Ok(d) => d.download_url, Err(_) => return }
        }
        _ => return,
    };

    // 2. Fetch the bytes (blocking; we're on a Windows worker thread).
    let bytes = match client.get(&download_url).send().and_then(|r| r.bytes()) {
        Ok(b) => b.to_vec(),
        Err(_) => return,
    };

    // 3. Feed them back to CfAPI via CfExecute(TRANSFER_DATA).
    let mut op_info = CF_OPERATION_INFO::default();
    op_info.StructSize = std::mem::size_of::<CF_OPERATION_INFO>() as u32;
    op_info.Type = CF_OPERATION_TYPE_TRANSFER_DATA;
    op_info.ConnectionKey = info.ConnectionKey;
    op_info.TransferKey = info.TransferKey;

    let start = fd.RequiredFileOffset.max(0) as usize;
    let end = ((fd.RequiredFileOffset + fd.RequiredLength) as usize).min(bytes.len());
    let slice = if start < end { &bytes[start..end] } else { &[] };

    let mut op_params = CF_OPERATION_PARAMETERS::default();
    op_params.ParamSize = std::mem::size_of::<CF_OPERATION_PARAMETERS>() as u32;
    op_params.Anonymous.TransferData = CF_OPERATION_PARAMETERS_0_6 {
        CompletionStatus: STATUS_SUCCESS,
        Buffer: slice.as_ptr() as *const c_void,
        Offset: fd.RequiredFileOffset,
        Length: slice.len() as i64,
        Flags: CF_OPERATION_TRANSFER_DATA_FLAG_NONE,
    };

    let _ = CfExecute(&op_info, &mut op_params);
}

// ---------- Registration + connection ----------

/// Register cloud-provider registry entries so Explorer shows the VORP icon
/// overlay on placeholders, plus a shell namespace extension so "VORP" appears
/// in Explorer's left navigation pane at the same level as OneDrive.
fn write_sync_root_registry(root: &std::path::Path) {
    use winreg::enums::*;
    use winreg::RegKey;

    let exe_path = std::env::current_exe()
        .ok()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let icon_resource = format!("{},0", exe_path);
    let target_folder = root.to_string_lossy().to_string();

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);

    // 1. Sync root manager entry — tells Windows this is a cloud provider,
    //    drives the "Free up space" / "Always keep on this device" right-click
    //    menu and the cloud-overlay badge on placeholders.
    let sync_root_base =
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager\VORP";
    if let Ok((key, _)) = hkcu.create_subkey(sync_root_base) {
        let _ = key.set_value("DisplayNameResource", &"VORP Drive");
        let _ = key.set_value("IconResource", &icon_resource.as_str());
    }

    // 2. Shell namespace extension — makes "VORP" appear in the Explorer
    //    navigation pane as a top-level entry (sibling of OneDrive / This PC).
    //    Pure-registry approach used by Dropbox, Google Drive, iCloud etc.
    //    No COM DLL needed: we delegate to the built-in folder-shortcut CLSID
    //    and just point it at our sync root path via TargetFolderPath.
    let guid = "{5F2E9A3B-7C4D-4E5A-B8C1-9D3E4F5A6B7C}";
    let clsid_base = format!(r"Software\Classes\CLSID\{}", guid);

    if let Ok((key, _)) = hkcu.create_subkey(&clsid_base) {
        let _ = key.set_value("", &"VORP");
        let _ = key.set_value::<u32, _>("System.IsPinnedToNameSpaceTree", &1u32);
        let _ = key.set_value::<u32, _>("SortOrderIndex", &0x42u32);
    }
    if let Ok((key, _)) = hkcu.create_subkey(format!(r"{}\DefaultIcon", clsid_base)) {
        let _ = key.set_value("", &icon_resource.as_str());
    }
    if let Ok((key, _)) = hkcu.create_subkey(format!(r"{}\InProcServer32", clsid_base)) {
        let _ = key.set_value("", &r"%SystemRoot%\System32\shell32.dll");
    }
    if let Ok((key, _)) = hkcu.create_subkey(format!(r"{}\Instance", clsid_base)) {
        // 0E5AAE11-A475-4c5b-AB00-C66DE400274E == CLSID_ShellFSFolder
        let _ = key.set_value("CLSID", &"{0E5AAE11-A475-4c5b-AB00-C66DE400274E}");
    }
    if let Ok((key, _)) =
        hkcu.create_subkey(format!(r"{}\Instance\InitPropertyBag", clsid_base))
    {
        let _ = key.set_value::<u32, _>("Attributes", &0x11u32);
        let _ = key.set_value("TargetFolderPath", &target_folder.as_str());
    }
    if let Ok((key, _)) = hkcu.create_subkey(format!(r"{}\ShellFolder", clsid_base)) {
        // Match the attribute set Dropbox / OneDrive use for their sidebar
        // entries — strongly flags this CLSID as a filesystem folder so
        // Explorer renders contents instead of falling back to "open with".
        // 0xF0400027 = SFGAO_FILESYSTEM | SFGAO_FOLDER | SFGAO_HASSUBFOLDER
        //              | SFGAO_BROWSABLE | SFGAO_CANRENAME | SFGAO_CANCOPY
        //              | SFGAO_CANMOVE
        let _ = key.set_value::<u32, _>("FolderValueFlags", &0x28u32);
        let _ = key.set_value::<u32, _>("Attributes", &0xF0400027u32);
    }

    // 3. Pin the CLSID into the Desktop namespace so Explorer actually renders
    //    it in the left nav tree. Without this step the CLSID is registered
    //    but invisible.
    let namespace_key = format!(
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\Desktop\NameSpace\{}",
        guid
    );
    if let Ok((key, _)) = hkcu.create_subkey(&namespace_key) {
        let _ = key.set_value("", &"VORP");
    }

    // 4. Hide the same entry from the actual Desktop folder — we only want it
    //    in the sidebar, not as a literal desktop icon the user has to keep
    //    dragging to the trash.
    if let Ok((key, _)) = hkcu.create_subkey(
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\HideDesktopIcons\NewStartPanel",
    ) {
        let _ = key.set_value::<u32, _>(guid, &1u32);
    }
    if let Ok((key, _)) = hkcu.create_subkey(
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\HideDesktopIcons\ClassicStartMenu",
    ) {
        let _ = key.set_value::<u32, _>(guid, &1u32);
    }
}

pub fn register() -> Result<PathBuf, String> {
    log("register() start");
    let root = sync_root_path().ok_or_else(|| "cannot resolve home dir".to_string())?;
    std::fs::create_dir_all(&root).map_err(|e| format!("create_dir_all: {e}"))?;
    log(&format!("root path = {}", root.display()));
    write_sync_root_registry(&root);

    let path_wide = to_wide_null(&root.to_string_lossy());
    let provider_name_wide = to_wide_null(PROVIDER_NAME);
    let provider_version_wide = to_wide_null(PROVIDER_VERSION);
    let sync_root_identity_wide = to_wide_null(PROVIDER_ID);

    let registration = CF_SYNC_REGISTRATION {
        StructSize: std::mem::size_of::<CF_SYNC_REGISTRATION>() as u32,
        ProviderName: PCWSTR(provider_name_wide.as_ptr()),
        ProviderVersion: PCWSTR(provider_version_wide.as_ptr()),
        SyncRootIdentity: sync_root_identity_wide.as_ptr() as *const _,
        SyncRootIdentityLength: (sync_root_identity_wide.len() * 2) as u32,
        FileIdentity: std::ptr::null(),
        FileIdentityLength: 0,
        ProviderId: VORP_PROVIDER_GUID,
    };

    let policies = CF_SYNC_POLICIES {
        StructSize: std::mem::size_of::<CF_SYNC_POLICIES>() as u32,
        HardLink: CF_HARDLINK_POLICY_NONE,
        Hydration: CF_HYDRATION_POLICY {
            Primary: CF_HYDRATION_POLICY_PARTIAL,
            Modifier: CF_HYDRATION_POLICY_MODIFIER_NONE,
        },
        Population: CF_POPULATION_POLICY {
            Primary: CF_POPULATION_POLICY_FULL,
            Modifier: CF_POPULATION_POLICY_MODIFIER_NONE,
        },
        InSync: CF_INSYNC_POLICY_NONE,
        PlaceholderManagement: CF_PLACEHOLDER_MANAGEMENT_POLICY_DEFAULT,
    };

    unsafe {
        CfRegisterSyncRoot(
            PCWSTR(path_wide.as_ptr()),
            &registration,
            &policies,
            CF_REGISTER_FLAG_UPDATE,
        )
        .map_err(|e| format!("CfRegisterSyncRoot: {e}"))?;
    }
    log("CfRegisterSyncRoot ok");

    connect(&root)?;
    log("CfConnectSyncRoot ok");

    start_watcher(&root);

    Ok(root)
}

fn connect(root: &std::path::Path) -> Result<(), String> {
    // Already connected? Leave it alone.
    if CONNECTION_KEY.lock().unwrap().is_some() {
        return Ok(());
    }

    let path_wide = to_wide_null(&root.to_string_lossy());

    let callbacks: [CF_CALLBACK_REGISTRATION; 3] = [
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_FETCH_DATA,
            Callback: Some(fetch_data_callback),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_FETCH_PLACEHOLDERS,
            Callback: Some(fetch_placeholders_callback),
        },
        // Null terminator
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_NONE,
            Callback: None,
        },
    ];

    let key = unsafe {
        CfConnectSyncRoot(
            PCWSTR(path_wide.as_ptr()),
            callbacks.as_ptr(),
            None,
            CF_CONNECT_FLAG_REQUIRE_PROCESS_INFO | CF_CONNECT_FLAG_REQUIRE_FULL_FILE_PATH,
        )
        .map_err(|e| format!("CfConnectSyncRoot: {e}"))?
    };

    *CONNECTION_KEY.lock().unwrap() = Some(key.0);
    Ok(())
}

/// Pull the latest vault listing and create placeholders for each file.
/// Called from init_drive and can be called again later to refresh.
pub fn refresh_placeholders() -> Result<u32, String> {
    log("refresh_placeholders() start");

    // CfCreatePlaceholders requires COM on the calling thread.
    // Safe to call multiple times; returns S_FALSE if already initialized.
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    }

    let root = sync_root_path().ok_or_else(|| "cannot resolve home dir".to_string())?;

    // Load previous session state (if any) before we do anything else.
    // This seeds FILE_ID_MAP so in-session lookups work, AND lets us detect
    // files the user deleted in Explorer while VORP wasn't running.
    let prior_state = load_state();
    if let Some(ref state) = prior_state {
        if FILE_ID_MAP.lock().unwrap().is_none() {
            *FILE_ID_MAP.lock().unwrap() = Some(state.clone());
            log(&format!("loaded {} entries from drive_state.json", state.len()));
        }
    }

    let files = fetch_vault_files().map_err(|e| {
        log(&format!("fetch_vault_files error: {e}"));
        e
    })?;
    log(&format!("fetched {} files from /api/storage", files.len()));

    // Delete-while-closed detection: anything that was in the PRIOR state,
    // is STILL in the vault, but is NOT on disk anymore, was deleted by the
    // user while VORP wasn't running. Propagate to the vault now.
    if let Some(ref state) = prior_state {
        let vault_names: std::collections::HashSet<String> =
            files.iter().map(|f| sanitize_name(&f.name)).collect();
        for (name, rec) in state {
            if !vault_names.contains(name) {
                continue; // already gone from vault — nothing to do
            }
            let path = root.join(name);
            if path.exists() {
                continue; // still on disk — user hasn't deleted it
            }
            // In prior state + in vault + not on disk = user deleted while closed.
            log(&format!("propagating offline delete: {name} -> {}", rec.file_id));
            let token = get_auth_token();
            if let Some(t) = token {
                let _ = reqwest::blocking::Client::new()
                    .delete(format!("{}/api/storage/{}", API_BASE, rec.file_id))
                    .bearer_auth(&t)
                    .send();
            }
        }
        // Re-fetch vault so the upcoming "files to create" diff is accurate
        // after any offline-deletes we just propagated.
    }

    // Re-fetch to capture the effect of offline-delete propagation.
    let files = if prior_state.is_some() {
        fetch_vault_files().unwrap_or(files)
    } else {
        files
    };

    // 1. Remove stale placeholders — files that were in our map but no longer
    //    exist in the vault. Only delete placeholders we created (still
    //    offline/reparse-pointed) so we don't nuke a user-added file the
    //    watcher hasn't uploaded yet.
    let new_names: std::collections::HashSet<String> =
        files.iter().map(|f| sanitize_name(&f.name)).collect();
    let stale: Vec<String> = {
        let guard = FILE_ID_MAP.lock().unwrap();
        guard
            .as_ref()
            .map(|m| {
                m.keys()
                    .filter(|k| !new_names.contains(k.as_str()))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    };
    for name in &stale {
        let path = root.join(name);
        if path.exists() && is_placeholder(&path) {
            if let Err(e) = std::fs::remove_file(&path) {
                log(&format!("remove stale {name}: {e}"));
            } else {
                log(&format!("removed stale placeholder {name}"));
            }
        }
    }

    // 2. Skip placeholders that already exist (CfCreatePlaceholders fails
    //    with ERROR_ALREADY_EXISTS otherwise).
    let to_create: Vec<ApiFile> = files
        .iter()
        .filter(|f| {
            let name = sanitize_name(&f.name);
            !root.join(&name).exists()
        })
        .cloned()
        .collect();

    // Always update the name -> record map to the latest state, even if
    // there's nothing new to create (so deletes resolve correctly).
    {
        let mut map = HashMap::new();
        for f in &files {
            map.insert(
                sanitize_name(&f.name),
                FileRecord {
                    file_id: f.file_id.clone(),
                    mtime: 0, // mtime is only used for user-edited files
                    size: f.size,
                },
            );
        }
        *FILE_ID_MAP.lock().unwrap() = Some(map);
    }

    // Persist state immediately so the offline-delete detection works on next
    // launch even if no new placeholders get created this pass.
    save_state();

    if to_create.is_empty() {
        log("no new placeholders to create");
        return Ok(0);
    }
    let files = to_create;

    // Keep all string buffers alive for the duration of the call.
    let mut name_bufs: Vec<Vec<u16>> = Vec::with_capacity(files.len());
    let mut id_bufs: Vec<Vec<u8>> = Vec::with_capacity(files.len());
    let mut placeholders: Vec<CF_PLACEHOLDER_CREATE_INFO> = Vec::with_capacity(files.len());

    for f in &files {
        let name_wide = to_wide_null(&sanitize_name(&f.name));
        let id_bytes = f.file_id.as_bytes().to_vec();

        let basic = FILE_BASIC_INFO {
            CreationTime: 0,
            LastAccessTime: 0,
            LastWriteTime: 0,
            ChangeTime: 0,
            FileAttributes: 0x80, // FILE_ATTRIBUTE_NORMAL
        };
        let metadata = CF_FS_METADATA {
            BasicInfo: basic,
            FileSize: f.size,
        };

        let ph = CF_PLACEHOLDER_CREATE_INFO {
            RelativeFileName: PCWSTR(name_wide.as_ptr()),
            FsMetadata: metadata,
            FileIdentity: id_bytes.as_ptr() as *const c_void,
            FileIdentityLength: id_bytes.len() as u32,
            Flags: CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC,
            Result: HRESULT(0),
            CreateUsn: 0,
        };

        name_bufs.push(name_wide);
        id_bufs.push(id_bytes);
        placeholders.push(ph);
    }

    let root_wide = to_wide_null(&root.to_string_lossy());
    let mut entries_processed: u32 = 0;
    unsafe {
        CfCreatePlaceholders(
            PCWSTR(root_wide.as_ptr()),
            &mut placeholders,
            CF_CREATE_FLAG_NONE,
            Some(&mut entries_processed),
        )
        .map_err(|e| {
            log(&format!("CfCreatePlaceholders error: {e}"));
            format!("CfCreatePlaceholders: {e}")
        })?;
    }
    log(&format!("CfCreatePlaceholders processed {entries_processed} entries"));

    // Keep the buffers alive until after the syscall.
    drop(name_bufs);
    drop(id_bufs);

    save_state();
    Ok(entries_processed)
}

fn sanitize_name(name: &str) -> String {
    name.chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            _ => c,
        })
        .collect()
}

// ---------- File watcher (drag-in upload + delete propagation) ----------

#[derive(Deserialize)]
struct UploadResponse {
    #[serde(rename = "fileId")]
    file_id: String,
    #[serde(rename = "uploadUrl")]
    upload_url: String,
}

/// True if `path` is one of our cloud placeholders (still offline / unsynced).
/// We only want to upload files the user *brought in*, not our own hydrations.
fn is_placeholder(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_OFFLINE: u32 = 0x1000;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x400000;
    match std::fs::metadata(path) {
        Ok(m) => {
            let attrs = m.file_attributes();
            attrs & (FILE_ATTRIBUTE_OFFLINE
                | FILE_ATTRIBUTE_REPARSE_POINT
                | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)
                != 0
        }
        Err(_) => false,
    }
}

fn file_mtime_secs(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn upload_file(path: &Path) -> Result<String, String> {
    let token = get_auth_token().ok_or_else(|| "no auth token".to_string())?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "bad filename".to_string())?
        .to_string();

    let meta = std::fs::metadata(path).map_err(|e| format!("stat: {e}"))?;
    let size = meta.len() as i64;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|e| format!("client: {e}"))?;

    // 1. Request signed upload URL from /api/storage/upload.
    #[derive(serde::Serialize)]
    struct Req<'a> {
        #[serde(rename = "fileName")]
        file_name: &'a str,
        #[serde(rename = "fileSize")]
        file_size: i64,
        #[serde(rename = "mimeType")]
        mime_type: &'a str,
    }
    let resp = client
        .post(format!("{}/api/storage/upload", API_BASE))
        .bearer_auth(&token)
        .json(&Req {
            file_name: &file_name,
            file_size: size,
            mime_type: "application/octet-stream",
        })
        .send()
        .map_err(|e| format!("POST /api/storage/upload: {e}"))?;

    if !resp.status().is_success() {
        let code = resp.status();
        let body = resp.text().unwrap_or_default();
        return Err(format!("upload request rejected {code}: {body}"));
    }
    let u: UploadResponse = resp.json().map_err(|e| format!("parse upload: {e}"))?;

    // 2. Stream the bytes directly from disk to S3 — no buffering.
    let file = std::fs::File::open(path).map_err(|e| format!("open: {e}"))?;
    let body = reqwest::blocking::Body::sized(file, size as u64);
    let put = client
        .put(&u.upload_url)
        .header("content-type", "application/octet-stream")
        .body(body)
        .send()
        .map_err(|e| format!("PUT presigned: {e}"))?;
    if !put.status().is_success() {
        return Err(format!("S3 PUT failed: HTTP {}", put.status()));
    }

    // 3. Remember the name -> record so deletes + modify-detection work.
    if let Some(map) = FILE_ID_MAP.lock().unwrap().as_mut() {
        map.insert(
            file_name,
            FileRecord {
                file_id: u.file_id.clone(),
                mtime,
                size,
            },
        );
    }
    save_state();

    Ok(u.file_id)
}

fn delete_file(name: &str) -> Result<(), String> {
    let file_id = FILE_ID_MAP
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|m| m.get(name).map(|r| r.file_id.clone()))
        .ok_or_else(|| format!("no fileId for '{name}'"))?;

    let token = get_auth_token().ok_or_else(|| "no auth token".to_string())?;
    let resp = reqwest::blocking::Client::new()
        .delete(format!("{}/api/storage/{}", API_BASE, file_id))
        .bearer_auth(&token)
        .send()
        .map_err(|e| format!("DELETE: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("DELETE rejected: HTTP {}", resp.status()));
    }
    if let Some(map) = FILE_ID_MAP.lock().unwrap().as_mut() {
        map.remove(name);
    }
    save_state();
    Ok(())
}

fn rename_file(old_name: &str, new_name: &str) -> Result<(), String> {
    let file_id = FILE_ID_MAP
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|m| m.get(old_name).map(|r| r.file_id.clone()))
        .ok_or_else(|| format!("no fileId for '{old_name}'"))?;

    let token = get_auth_token().ok_or_else(|| "no auth token".to_string())?;
    #[derive(serde::Serialize)]
    struct Req<'a> {
        name: &'a str,
    }
    let resp = reqwest::blocking::Client::new()
        .patch(format!("{}/api/storage/{}", API_BASE, file_id))
        .bearer_auth(&token)
        .json(&Req { name: new_name })
        .send()
        .map_err(|e| format!("PATCH: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("PATCH rejected: HTTP {}", resp.status()));
    }
    if let Some(map) = FILE_ID_MAP.lock().unwrap().as_mut() {
        if let Some(rec) = map.remove(old_name) {
            map.insert(new_name.to_string(), rec);
        }
    }
    save_state();
    Ok(())
}

// One entry per pending filesystem change, keyed by path so rapid-fire
// duplicate events collapse to the most recent.
struct Pending {
    kind: notify::EventKind,
    // For rename-both events, notify delivers the old path in event.paths[0]
    // and the new in [1]. We stash them here so the drain loop can resolve.
    rename_from: Option<PathBuf>,
    last_seen: Instant,
}

fn start_watcher(root: &Path) {
    let mut started = WATCHER_STARTED.lock().unwrap();
    if *started {
        return;
    }
    *started = true;

    let root = root.to_path_buf();
    std::thread::spawn(move || {
        use notify::event::{ModifyKind, RenameMode};
        use notify::{EventKind, RecursiveMode, Watcher};

        log("watcher thread started");

        let pending: std::sync::Arc<Mutex<HashMap<PathBuf, Pending>>> =
            std::sync::Arc::new(Mutex::new(HashMap::new()));
        let pending_for_cb = pending.clone();
        let root_for_cb = root.clone();

        let mut watcher = match notify::recommended_watcher(
            move |res: notify::Result<notify::Event>| {
                let Ok(event) = res else { return };
                // Rename-both events arrive as a single event with [from, to].
                let is_rename_both = matches!(
                    event.kind,
                    EventKind::Modify(ModifyKind::Name(RenameMode::Both))
                );
                if is_rename_both && event.paths.len() >= 2 {
                    let from = event.paths[0].clone();
                    let to = event.paths[1].clone();
                    if !to.starts_with(&root_for_cb) || to == root_for_cb {
                        return;
                    }
                    pending_for_cb.lock().unwrap().insert(
                        to,
                        Pending {
                            kind: event.kind,
                            rename_from: Some(from),
                            last_seen: Instant::now(),
                        },
                    );
                    return;
                }
                for path in &event.paths {
                    if !path.starts_with(&root_for_cb) || path == &root_for_cb {
                        continue;
                    }
                    pending_for_cb.lock().unwrap().insert(
                        path.clone(),
                        Pending {
                            kind: event.kind,
                            rename_from: None,
                            last_seen: Instant::now(),
                        },
                    );
                }
            },
        ) {
            Ok(w) => w,
            Err(e) => {
                log(&format!("watcher build error: {e}"));
                return;
            }
        };

        if let Err(e) = watcher.watch(&root, RecursiveMode::NonRecursive) {
            log(&format!("watcher.watch error: {e}"));
            return;
        }

        // Drain pending events every 250ms; only process entries that have
        // been quiet for >= 200ms (= copy finished).
        loop {
            std::thread::sleep(Duration::from_millis(250));
            let now = Instant::now();
            let ready: Vec<(PathBuf, Pending)> = {
                let mut p = pending.lock().unwrap();
                let keys: Vec<PathBuf> = p
                    .iter()
                    .filter(|(_, v)| now.duration_since(v.last_seen) >= Duration::from_millis(200))
                    .map(|(k, _)| k.clone())
                    .collect();
                keys.into_iter()
                    .map(|k| {
                        let v = p.remove(&k).unwrap();
                        (k, v)
                    })
                    .collect()
            };

            for (path, event) in ready {
                let name = match path.file_name().and_then(|n| n.to_str()) {
                    Some(s) => s.to_string(),
                    None => continue,
                };
                handle_event(&path, &name, event);
            }
        }
    });
}

// When notify sees a rename, Windows' ReadDirectoryChangesW emits Remove(old)
// + Create(new) — NOT Modify(Name(Both)) — because each event is a separate
// directory-change record. We have to correlate them by content fingerprint.
//
// Strategy: when a Remove event fires for a known file, we stash its
// (fileId, size) into PENDING_RENAME_FROM for 1500 ms. When a subsequent
// Create/Modify fires for a new name and the file has the same size + is
// not already known, we treat it as the "to" half of a rename and call
// PATCH /api/storage/:id. Otherwise it's a real create → upload.
#[derive(Clone)]
struct PendingRename {
    file_id: String,
    size: i64,
    at: Instant,
}
static PENDING_RENAME_FROM: Mutex<Option<(String, PendingRename)>> = Mutex::new(None);
const RENAME_WINDOW: Duration = Duration::from_millis(1500);

fn take_pending_rename(matching_size: i64) -> Option<(String, PendingRename)> {
    let mut slot = PENDING_RENAME_FROM.lock().unwrap();
    let Some((name, pr)) = slot.clone() else { return None };
    if pr.at.elapsed() > RENAME_WINDOW || pr.size != matching_size {
        return None;
    }
    *slot = None;
    Some((name, pr))
}

fn handle_event(path: &Path, name: &str, event: Pending) {
    use notify::event::{ModifyKind, RenameMode};
    use notify::EventKind;

    // --- Rename (both paths in one event): the ideal case ---
    if matches!(
        event.kind,
        EventKind::Modify(ModifyKind::Name(RenameMode::Both))
    ) {
        if let Some(from) = event.rename_from {
            let old_name = match from.file_name().and_then(|n| n.to_str()) {
                Some(s) => s.to_string(),
                None => return,
            };
            log(&format!("rename {old_name} -> {name}"));
            match rename_file(&old_name, name) {
                Ok(()) => log(&format!("renamed {old_name} -> {name}")),
                Err(e) => log(&format!("rename error: {e}")),
            }
        }
        return;
    }

    // --- Remove (or Modify(Name(From))): DELETE, but stash for rename correlation ---
    let is_removal = matches!(event.kind, EventKind::Remove(_))
        || matches!(
            event.kind,
            EventKind::Modify(ModifyKind::Name(RenameMode::From))
        );
    if is_removal {
        let known = FILE_ID_MAP
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|m| m.get(name).cloned());
        let Some(rec) = known else { return };
        // Stash for up to RENAME_WINDOW — if a matching Create comes in,
        // we'll convert this into a rename instead of deleting.
        *PENDING_RENAME_FROM.lock().unwrap() = Some((
            name.to_string(),
            PendingRename {
                file_id: rec.file_id.clone(),
                size: rec.size,
                at: Instant::now(),
            },
        ));
        // Spawn a delayed worker: if nobody claims it within the window, commit delete.
        let name_owned = name.to_string();
        std::thread::spawn(move || {
            std::thread::sleep(RENAME_WINDOW);
            let still_pending = {
                let slot = PENDING_RENAME_FROM.lock().unwrap();
                slot.as_ref().map(|(n, _)| n == &name_owned).unwrap_or(false)
            };
            if still_pending {
                *PENDING_RENAME_FROM.lock().unwrap() = None;
                log(&format!("deleting from vault: {name_owned}"));
                match delete_file(&name_owned) {
                    Ok(()) => log(&format!("deleted {name_owned}")),
                    Err(e) => log(&format!("delete error for {name_owned}: {e}")),
                }
            }
        });
        return;
    }

    // --- Create / Modify: upload, re-upload, or claim a pending rename ---
    if !matches!(event.kind, EventKind::Create(_) | EventKind::Modify(_)) {
        return;
    }
    if !path.exists() || is_placeholder(path) {
        return;
    }

    let current_mtime = file_mtime_secs(path);
    let current_size = std::fs::metadata(path).map(|m| m.len() as i64).unwrap_or(0);

    // Try to claim a pending rename. If there's one with a matching size and
    // no existing record for the new name, it's the "to" half of a rename.
    let already_known = FILE_ID_MAP
        .lock()
        .unwrap()
        .as_ref()
        .map(|m| m.contains_key(name))
        .unwrap_or(false);
    if !already_known {
        if let Some((old_name, pr)) = take_pending_rename(current_size) {
            log(&format!("rename (correlated) {old_name} -> {name}"));
            let name_owned = name.to_string();
            let fid = pr.file_id.clone();
            std::thread::spawn(move || match rename_file(&old_name, &name_owned) {
                Ok(()) => log(&format!("renamed {old_name} -> {name_owned}")),
                Err(e) => {
                    log(&format!("rename error, falling back to delete+upload: {e}"));
                    // Best-effort rollback: delete stale vault entry by id, then
                    // let normal upload handle the new file on next event.
                    if let Some(t) = get_auth_token() {
                        let _ = reqwest::blocking::Client::new()
                            .delete(format!("{}/api/storage/{}", API_BASE, fid))
                            .bearer_auth(&t)
                            .send();
                    }
                }
            });
            return;
        }
    }

    // Look up prior record (size + mtime) to decide whether to act.
    let prior = FILE_ID_MAP
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|m| m.get(name).cloned());

    match prior {
        None => spawn_upload(path.to_path_buf(), name.to_string()),
        Some(rec) => {
            if rec.mtime == current_mtime && rec.size == current_size {
                return;
            }
            log(&format!(
                "re-uploading {name} (mtime {} -> {}, size {} -> {})",
                rec.mtime, current_mtime, rec.size, current_size
            ));
            let old_id = rec.file_id.clone();
            spawn_reupload(path.to_path_buf(), name.to_string(), old_id);
        }
    }
}

fn spawn_upload(path: PathBuf, name: String) {
    std::thread::spawn(move || {
        log(&format!("uploading new file: {}", path.display()));
        match upload_file(&path) {
            Ok(id) => log(&format!("uploaded {name} -> {id}")),
            Err(e) => log(&format!("upload error for {name}: {e}")),
        }
    });
}

fn spawn_reupload(path: PathBuf, name: String, old_id: String) {
    std::thread::spawn(move || {
        // Fire-and-forget delete of the stale entry. If it fails, the new
        // upload still succeeds — user just has an orphaned vault file.
        let token = get_auth_token().unwrap_or_default();
        if !token.is_empty() {
            let _ = reqwest::blocking::Client::new()
                .delete(format!("{}/api/storage/{}", API_BASE, old_id))
                .bearer_auth(&token)
                .send();
        }
        match upload_file(&path) {
            Ok(id) => log(&format!("re-uploaded {name} -> {id}")),
            Err(e) => log(&format!("re-upload error for {name}: {e}")),
        }
    });
}

#[allow(dead_code)]
pub fn unregister() {
    use winreg::enums::*;
    use winreg::RegKey;

    // 1. Tear down the registry entries the old (≤v0.6.26) CfAPI projection
    //    created. This MUST happen — leaving the SyncRootManager\VORP key
    //    behind makes Explorer keep treating ~/VORP as a live cloud provider
    //    whose service is gone, surfacing "The cloud file provider exited
    //    unexpectedly" and a folder the user can't open. CfUnregisterSyncRoot
    //    alone (below) does NOT remove these. Idempotent on fresh installs.
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let guid = "{5F2E9A3B-7C4D-4E5A-B8C1-9D3E4F5A6B7C}";
    let _ = hkcu.delete_subkey_all(r"Software\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager\VORP");
    let _ = hkcu.delete_subkey_all(format!(r"Software\Classes\CLSID\{guid}"));
    let _ = hkcu.delete_subkey_all(format!(r"Software\Microsoft\Windows\CurrentVersion\Explorer\Desktop\NameSpace\{guid}"));
    for hide in ["NewStartPanel", "ClassicStartMenu"] {
        if let Ok(key) = hkcu.open_subkey_with_flags(
            format!(r"Software\Microsoft\Windows\CurrentVersion\Explorer\HideDesktopIcons\{hide}"),
            KEY_SET_VALUE,
        ) {
            let _ = key.delete_value(guid);
        }
    }

    // 2. Clear the CfAPI sync-root state on the directory itself so it
    //    reverts to a plain folder (this is what un-wedges access).
    let Some(root) = sync_root_path() else { return };
    let path_wide = to_wide_null(&root.to_string_lossy());
    unsafe {
        let _ = CfUnregisterSyncRoot(PCWSTR(path_wide.as_ptr()));
    }
}

/// Put a **plain** "VORP" shortcut in Explorer's left nav pane pointing at
/// `~/VORP` — a normal filesystem-folder namespace entry (CLSID_ShellFSFolder),
/// NOT a cloud sync root. This is the safe half of the old projection: it gives
/// the convenient sidebar entry back (v0.7.3) without any CfAPI, so it can never
/// throw "cloud file provider exited unexpectedly". Call AFTER unregister() on
/// startup. Idempotent.
#[cfg(target_os = "windows")]
pub fn ensure_folder_shortcut() {
    use winreg::enums::*;
    use winreg::RegKey;

    let Some(root) = sync_root_path() else { return };
    // Don't advertise a shortcut to a folder that doesn't exist yet.
    if std::fs::create_dir_all(&root).is_err() {
        return;
    }
    let exe_path = std::env::current_exe()
        .ok()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let icon_resource = format!("{},0", exe_path);
    let target_folder = root.to_string_lossy().to_string();

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let guid = "{5F2E9A3B-7C4D-4E5A-B8C1-9D3E4F5A6B7C}";
    let clsid_base = format!(r"Software\Classes\CLSID\{guid}");

    if let Ok((key, _)) = hkcu.create_subkey(&clsid_base) {
        let _ = key.set_value("", &"VORP");
        let _ = key.set_value::<u32, _>("System.IsPinnedToNameSpaceTree", &1u32);
        let _ = key.set_value::<u32, _>("SortOrderIndex", &0x42u32);
    }
    if let Ok((key, _)) = hkcu.create_subkey(format!(r"{clsid_base}\DefaultIcon")) {
        let _ = key.set_value("", &icon_resource.as_str());
    }
    if let Ok((key, _)) = hkcu.create_subkey(format!(r"{clsid_base}\InProcServer32")) {
        let _ = key.set_value("", &r"%SystemRoot%\System32\shell32.dll");
    }
    if let Ok((key, _)) = hkcu.create_subkey(format!(r"{clsid_base}\Instance")) {
        // CLSID_ShellFSFolder — render as a normal filesystem folder.
        let _ = key.set_value("CLSID", &"{0E5AAE11-A475-4c5b-AB00-C66DE400274E}");
    }
    if let Ok((key, _)) = hkcu.create_subkey(format!(r"{clsid_base}\Instance\InitPropertyBag")) {
        let _ = key.set_value::<u32, _>("Attributes", &0x11u32);
        let _ = key.set_value("TargetFolderPath", &target_folder.as_str());
    }
    if let Ok((key, _)) = hkcu.create_subkey(format!(r"{clsid_base}\ShellFolder")) {
        let _ = key.set_value::<u32, _>("FolderValueFlags", &0x28u32);
        // SFGAO_FILESYSTEM | FOLDER | HASSUBFOLDER | BROWSABLE | CANRENAME/COPY/MOVE
        let _ = key.set_value::<u32, _>("Attributes", &0xF0400027u32);
    }
    // Pin into the Desktop namespace so it actually renders in the nav tree.
    if let Ok((key, _)) = hkcu.create_subkey(format!(
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\Desktop\NameSpace\{guid}"
    )) {
        let _ = key.set_value("", &"VORP");
    }
    // Keep it out of the literal Desktop folder — sidebar only.
    for hide in ["NewStartPanel", "ClassicStartMenu"] {
        if let Ok((key, _)) = hkcu.create_subkey(format!(
            r"Software\Microsoft\Windows\CurrentVersion\Explorer\HideDesktopIcons\{hide}"
        )) {
            let _ = key.set_value::<u32, _>(guid, &1u32);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registers_sync_root() {
        let result = register();
        println!("register() -> {:?}", result);
        result.expect("CfRegisterSyncRoot should succeed on Windows 10 1709+");
    }
}
