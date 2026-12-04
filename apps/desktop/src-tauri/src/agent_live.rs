//! agent_live.rs — live agent sessions inside VORP.
//!
//! Spawns a real Claude Code session (`claude -p`, stream-json on both ends)
//! as a child of the app and relays every event line to the frontend as a
//! Tauri event. The frontend streams those steps to invited friends over the
//! same WebRTC data channels file transfers use, and pipes their corrections
//! back here into the agent's stdin as genuine user turns. No API key: the
//! child rides the user's existing Claude login. The task prompt travels via
//! stdin JSON (never argv), so shell quoting can't bite.
//!
//! Event: "agent-live" { sessionId, stream: "out"|"err"|"exit", line }.
//! JS owns parsing/normalizing the stream-json lines; Rust just moves bytes,
//! mirroring how the rest of the backend stays orchestration-free.

use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use tauri::Emitter;

struct LiveSession {
    child: Child,
    stdin: ChildStdin,
}

static SESSIONS: Mutex<Option<HashMap<String, LiveSession>>> = Mutex::new(None);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentLiveEvent {
    session_id: String,
    stream: &'static str,
    line: String,
}

fn emit(app: &tauri::AppHandle, session_id: &str, stream: &'static str, line: String) {
    let _ = app.emit(
        "agent-live",
        AgentLiveEvent { session_id: session_id.to_string(), stream, line },
    );
}

fn user_turn_json(text: &str) -> String {
    serde_json::json!({
        "type": "user",
        "message": { "role": "user", "content": [{ "type": "text", "text": text }] }
    })
    .to_string()
}

/// Start a live Claude session. Returns once the child is spawned; all
/// output arrives via "agent-live" events. Async so resolving `claude`
/// (which may ask the login shell on macOS) never blocks the window.
#[tauri::command(async)]
pub fn agent_session_start(
    app: tauri::AppHandle,
    session_id: String,
    task: String,
) -> Result<(), String> {
    let workdir = std::env::temp_dir().join("vorp-live");
    std::fs::create_dir_all(&workdir).map_err(|e| e.to_string())?;

    // Resolve the real `claude` (stale GUI PATH, npm shim, native installer;
    // see term::resolve_claude) and spawn it directly. For npm's claude.cmd,
    // std::process runs it through cmd.exe with its own batch-safe quoting
    // (and refuses arguments it can't quote safely), so install paths with
    // spaces or `&` work. Flags only — the task goes via stdin JSON below.
    let launch = crate::term::resolve_claude()
        .ok_or_else(|| "spawn claude: Claude Code wasn't found on this computer".to_string())?;
    let mut cmd = Command::new(&launch.program);
    if let Some(p) = &launch.path_env {
        cmd.env("PATH", p);
    }

    cmd.args([
        "-p",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--max-turns", "50",
    ]);
    // Give the agent read access to the user dirs sessions actually talk
    // about ("send the newest file in my Downloads"). Without these, every
    // out-of-cwd read dies on a permission wall the headless run can't
    // answer, and the session stalls doing nothing (v0.9.14 field report).
    // Known-folder APIs, not home\Downloads: OneDrive Known Folder Move puts
    // Desktop/Documents under OneDrive.
    for p in agent_dirs() {
        cmd.arg("--add-dir").arg(p);
    }
    cmd.current_dir(&workdir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let mut child = cmd.spawn().map_err(|e| format!("spawn claude: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;

    stdin
        .write_all((user_turn_json(&task) + "\n").as_bytes())
        .map_err(|e| format!("write task: {e}"))?;

    // Reader threads: forward each line as an event, then announce exit.
    let (app_out, sid_out) = (app.clone(), session_id.clone());
    std::thread::spawn(move || {
        for line in std::io::BufReader::new(stdout).lines().map_while(Result::ok) {
            if !line.trim().is_empty() {
                emit(&app_out, &sid_out, "out", line);
            }
        }
        emit(&app_out, &sid_out, "exit", String::new());
        if let Ok(mut guard) = SESSIONS.lock() {
            if let Some(map) = guard.as_mut() {
                map.remove(&sid_out);
            }
        }
    });
    let (app_err, sid_err) = (app.clone(), session_id.clone());
    std::thread::spawn(move || {
        for line in std::io::BufReader::new(stderr).lines().map_while(Result::ok) {
            if !line.trim().is_empty() {
                emit(&app_err, &sid_err, "err", line);
            }
        }
    });

    let mut guard = SESSIONS.lock().map_err(|e| e.to_string())?;
    guard
        .get_or_insert_with(HashMap::new)
        .insert(session_id, LiveSession { child, stdin });
    Ok(())
}

/// Folders the agent may read: Downloads, Documents, Desktop (wherever the
/// OS really keeps them) and the VORP receive folder.
fn agent_dirs() -> Vec<std::path::PathBuf> {
    let mut out: Vec<std::path::PathBuf> = Vec::new();
    let cands = [dirs::download_dir(), dirs::document_dir(), dirs::desktop_dir(), crate::vorp_save_dir().ok()];
    for p in cands.into_iter().flatten() {
        if p.is_dir() && !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

/// Inject a user turn (a watcher's correction, or the driver's follow-up)
/// into the running session.
#[tauri::command]
pub fn agent_session_steer(session_id: String, text: String) -> Result<(), String> {
    let mut guard = SESSIONS.lock().map_err(|e| e.to_string())?;
    let map = guard.as_mut().ok_or("no sessions")?;
    let s = map.get_mut(&session_id).ok_or("session not running")?;
    s.stdin
        .write_all((user_turn_json(&text) + "\n").as_bytes())
        .map_err(|e| format!("write steer: {e}"))
}

/// Append one line to the session's audit log: ~/VORP/session-logs/
/// "<title> [<id8>].log". The JS side sends pre-formatted lines (local
/// timestamp + actor + what happened) so this stays a dumb appender.
/// Answers "who did what" after the fact.
#[tauri::command]
pub fn agent_session_log(session_id: String, title: String, line: String) -> Result<(), String> {
    let dir = crate::vorp_save_dir()?.join("session-logs");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let safe: String = title
        .chars()
        .filter(|c| c.is_alphanumeric() || *c == ' ' || *c == '-' || *c == '_')
        .take(40)
        .collect();
    let id8: String = session_id.chars().take(8).collect();
    let path = dir.join(format!("{} [{}].log", safe.trim(), id8));
    use std::io::Write;
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    writeln!(f, "{line}").map_err(|e| e.to_string())
}

/// End a session: closing stdin lets the CLI finish cleanly; kill as backstop.
#[tauri::command]
pub fn agent_session_stop(session_id: String) -> Result<(), String> {
    let mut guard = SESSIONS.lock().map_err(|e| e.to_string())?;
    let map = guard.as_mut().ok_or("no sessions")?;
    if let Some(mut s) = map.remove(&session_id) {
        drop(s.stdin); // EOF → graceful end of the -p loop
        let _ = s.child.kill();
        let _ = s.child.wait();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The stdin protocol is the contract with the CLI — pin its shape.
    #[test]
    fn user_turn_json_shape() {
        let j: serde_json::Value = serde_json::from_str(&user_turn_json("hi \"there\"")).unwrap();
        assert_eq!(j["type"], "user");
        assert_eq!(j["message"]["role"], "user");
        assert_eq!(j["message"]["content"][0]["type"], "text");
        assert_eq!(j["message"]["content"][0]["text"], "hi \"there\"");
    }
}
