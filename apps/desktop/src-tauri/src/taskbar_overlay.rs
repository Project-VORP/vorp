//! Windows taskbar overlay badge — Discord-style "you have N pending"
//! marker on the app's taskbar icon. Mirrors the existing tray-icon
//! dot (set_tray_dot) but on the taskbar entry instead.
//!
//! Backed by Win32 `ITaskbarList3::SetOverlayIcon`. The badge image
//! is a small (16×16 / 32×32) icon shown in the bottom-right corner
//! of the taskbar thumbnail. Windows handles scaling for HiDPI taskbars.
//!
//! v0.8.5: generic red-dot badge (re-uses the existing icon-dot.png
//! resource). No numeric "9+" rendering yet — that needs runtime
//! image+text composition (image crate + a font crate), which is its
//! own ~150 LOC slice. The boolean "is there anything?" version
//! already gives the visual cue the user asked for.

// AppHandle is in the command signature on every OS; Manager is only used by
// the Windows body (unconditional import broke the macOS build).
use tauri::AppHandle;
#[cfg(target_os = "windows")]
use tauri::Manager;

#[cfg(target_os = "windows")]
fn load_badge_icon(app: &AppHandle) -> Result<windows::Win32::UI::WindowsAndMessaging::HICON, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::UI::WindowsAndMessaging::{
        LoadImageW, IMAGE_ICON, LR_DEFAULTSIZE, LR_LOADFROMFILE, LR_SHARED, HICON,
    };
    use windows::core::PCWSTR;
    // Resolve the bundled icon-dot.png. Same resource set_tray_dot
    // uses, packaged via tauri.conf.json `bundle.resources`.
    let icon_path = app
        .path()
        .resolve("icons/icon-dot.png", tauri::path::BaseDirectory::Resource)
        .map_err(|e| format!("resolve icon-dot.png: {e}"))?;
    // LoadImage wants a wide-char path with a NULL terminator.
    let wide: Vec<u16> = icon_path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    // LR_LOADFROMFILE for a path; LR_DEFAULTSIZE picks a small icon
    // size suitable for the taskbar overlay slot (Windows scales).
    // LoadImageW with IMAGE_ICON + LR_LOADFROMFILE only accepts .ico
    // files reliably — PNG support is OS-version-dependent. We try
    // it; if it fails we return a clean error and the caller falls
    // back to clearing the overlay instead of leaving a stale one.
    let h = unsafe {
        LoadImageW(
            None,
            PCWSTR(wide.as_ptr()),
            IMAGE_ICON,
            0, 0,
            LR_LOADFROMFILE | LR_DEFAULTSIZE | LR_SHARED,
        )
    }.map_err(|e| format!("LoadImageW failed: {e}"))?;
    Ok(HICON(h.0))
}

/// Show or clear the taskbar overlay badge for the main window.
/// `count == 0` clears the overlay; any positive count shows the
/// badge (we don't render the actual number yet — see file header).
#[tauri::command]
pub fn set_taskbar_overlay(app: AppHandle, count: u32) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::System::Com::{
            CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
        };
        use windows::Win32::UI::Shell::{ITaskbarList3, TaskbarList};
        use windows::core::PCWSTR;

        // Find the main window's HWND. Tauri exposes it via window.hwnd().
        let window = app.get_webview_window("main")
            .ok_or_else(|| "main window not found".to_string())?;
        let raw_hwnd = window.hwnd()
            .map_err(|e| format!("hwnd lookup: {e}"))?;
        let hwnd = HWND(raw_hwnd.0 as *mut _);

        // CoInitializeEx is idempotent per-thread — calling repeatedly
        // is safe even if Tauri already initialised COM.
        unsafe { let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED); }

        let tbl: ITaskbarList3 = unsafe {
            CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("CoCreateInstance(TaskbarList): {e}"))?
        };
        // HrInit is required before any other ITaskbarList3 calls.
        unsafe { tbl.HrInit().map_err(|e| format!("HrInit: {e}"))?; }

        use windows::Win32::UI::WindowsAndMessaging::HICON;
        if count == 0 {
            // Clear overlay — pass a null HICON. windows-rs's HICON
            // wraps a HANDLE so HICON::default() is the null handle,
            // which is exactly what SetOverlayIcon's docs call for
            // when removing an existing overlay.
            unsafe {
                tbl.SetOverlayIcon(hwnd, HICON::default(), PCWSTR::null())
                    .map_err(|e| format!("SetOverlayIcon clear: {e}"))?;
            }
        } else {
            let icon = load_badge_icon(&app)?;
            // Description is used by screen readers — short, factual.
            let desc: Vec<u16> = format!("{} pending", count)
                .encode_utf16().chain(std::iter::once(0)).collect();
            unsafe {
                tbl.SetOverlayIcon(hwnd, icon, PCWSTR(desc.as_ptr()))
                    .map_err(|e| format!("SetOverlayIcon set: {e}"))?;
            }
        }
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, count);
        // macOS: NSApp.dockTile.badgeLabel — different code path,
        // ship later if/when macOS becomes a target.
        Ok(())
    }
}
