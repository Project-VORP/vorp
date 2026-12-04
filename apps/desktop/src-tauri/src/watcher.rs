//! Filesystem watcher feeding the JS predictor.
//!
//! Wraps the `notify` crate to watch a small set of directories (the
//! defaults are the Downloads, Desktop and Documents known folders; JS can extend this
//! with the top-N folders derived from the user's send history). On a
//! Create or Data-Modify event for a file under any watched dir, we
//! emit a `prestage:candidate` Tauri event with the path + size.
//!
//! No debouncing here — a single file copy fires many Modify events and
//! the JS predictor batches by a quiet-window. Keeping the Rust side
//! signal-only also keeps the predictor heuristic easy to iterate on
//! in TS without recompiling.
//!
//! The watcher handle is held in a `Mutex<Option<...>>`; replacing it
//! (via `watcher_set_dirs`) drops the prior one, which stops its
//! events — that's how the JS side updates the watch list when a
//! history refresh surfaces new top folders.

use notify::{
    event::ModifyKind, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher,
};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter};

static ACTIVE: Mutex<Option<RecommendedWatcher>> = Mutex::new(None);

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct CandidatePayload {
    path: String,
    size: u64,
}

fn install(app: AppHandle, dirs: Vec<PathBuf>) -> Result<usize, String> {
    let app_for_handler = app.clone();
    let mut watcher: RecommendedWatcher =
        notify::recommended_watcher(move |res: notify::Result<Event>| {
            let event = match res {
                Ok(e) => e,
                Err(_) => return,
            };
            // Only signal "the file landed and has content" events. Metadata
            // changes (timestamps, permissions) don't justify a prestage.
            let signal = matches!(
                event.kind,
                EventKind::Create(_) | EventKind::Modify(ModifyKind::Data(_))
            );
            if !signal {
                return;
            }
            for path in event.paths {
                if !path.is_file() {
                    continue;
                }
                let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                let payload = CandidatePayload {
                    path: path.to_string_lossy().to_string(),
                    size,
                };
                let _ = app_for_handler.emit("prestage:candidate", payload);
            }
        })
        .map_err(|e| format!("watcher init failed: {e}"))?;

    let mut watched = 0;
    for dir in dirs {
        if dir.is_dir() {
            if watcher
                .watch(&dir, RecursiveMode::Recursive)
                .is_ok()
            {
                watched += 1;
            }
        }
    }

    *ACTIVE.lock().unwrap() = Some(watcher);
    Ok(watched)
}

/// Start (or restart) the watcher over `dirs`. Calling this with a
/// different list swaps the active watcher — the previous one drops
/// and its events stop. Returns how many of the requested dirs were
/// actually attached (a missing or unreadable dir is silently skipped).
#[tauri::command]
pub fn watcher_set_dirs(app: AppHandle, dirs: Vec<String>) -> Result<usize, String> {
    install(app, dirs.into_iter().map(PathBuf::from).collect())
}

/// Convenience: the baseline set of watched dirs. JS predictor merges
/// any send-history-derived project folders on top.
///
/// Includes:
///   - The OS-standard user dirs (Downloads, Desktop, Documents)
///   - Common creative-app render-output dirs (Premiere, After Effects,
///     Blender). These are the folders where "the render finished →
///     about to be sent" event fires; catching them feeds the predictor
///     a high-confidence signal at the moment the file appears, not
///     when the user later drags it from Downloads.
///
/// Missing dirs are silently filtered out — having the Premiere
/// output folder listed but no Premiere installed is harmless.
#[tauri::command]
pub fn watcher_default_dirs() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |p: std::path::PathBuf| {
        if p.is_dir() {
            let s = p.to_string_lossy().to_string();
            if !out.contains(&s) {
                out.push(s);
            }
        }
    };
    // OS-standard user dirs, resolved through the shell's known-folder API
    // so OneDrive Known Folder Move (Desktop/Documents redirected into
    // OneDrive) and relocated Downloads are honored.
    let documents = dirs::document_dir();
    for p in [dirs::download_dir(), dirs::desktop_dir(), documents.clone()].into_iter().flatten() {
        push(p);
    }
    // v0.8.4: render-output dirs (creative-app workflows). Path
    // patterns by app:
    //   Adobe Premiere Pro → <Documents>/Adobe Premiere Pro/<ver>/Output
    //   Adobe After Effects → <Documents>/Adobe/After Effects/<ver>/Output
    //   Blender → user picks; we cover common defaults under ~/Renders
    //             and <Documents>/Blender Renders
    //   DaVinci Resolve → ~/Movies/DaVinci Resolve (Mac) / Documents (Win)
    // Folders that don't exist are dropped here and again on attach.
    if let Some(docs) = documents {
        for sub in ["Adobe Premiere Pro", "Adobe", "Blender Renders"] {
            push(docs.join(sub));
        }
    }
    if let Some(home) = dirs::home_dir() {
        push(home.join("Renders"));
        push(home.join("Movies").join("DaVinci Resolve"));
    }
    // OBS / game captures
    if let Some(pics) = dirs::picture_dir() {
        push(pics.join("Captures"));
    }
    out
}
