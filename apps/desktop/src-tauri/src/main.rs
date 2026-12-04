#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // DLL planting: by default LoadLibrary("x.dll") also searches the current
    // directory and every PATH entry, so a DLL dropped next to a file the user
    // double-clicked (or in a writable PATH dir) could load into VORP.
    // Restrict runtime loads to System32 + the install folder. Nothing we load
    // needs more: WebView2Loader is linked statically (webview2-com's
    // WebView2LoaderStatic.lib; no WebView2Loader.dll ships beside the exe),
    // the WebView2 runtime is loaded by absolute path, ONNX is pure Rust
    // (tract), and portable-pty's optional sideloaded conpty.dll is looked up
    // in the app dir, which stays allowed. Import-table DLLs (vcruntime) are
    // resolved before main and aren't affected.
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::LibraryLoader::{
            SetDefaultDllDirectories, LOAD_LIBRARY_SEARCH_APPLICATION_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
        };
        let _ = SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32 | LOAD_LIBRARY_SEARCH_APPLICATION_DIR);
    }

    // Shared-terminal viewer window: runs before the app (and before the
    // single-instance check), so it never touches the running VORP.
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(|a| a == "--term-view").unwrap_or(false) {
        vorp_desktop_lib::term_view_main(&args[2..]);
        return;
    }
    vorp_desktop_lib::run()
}
