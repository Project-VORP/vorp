//! Shared terminal: the host runs the real `claude` (Claude Code) inside a
//! pseudo terminal, and everyone in the session watches it in a real
//! terminal window on their own desktop.
//!
//! Pieces:
//! - Host session: `claude` runs in a ConPTY. Its output is kept in a
//!   history buffer, written to local viewer windows, and emitted to the
//!   frontend ("term-out") so it can go to friends over the P2P channel.
//! - Mirror session (a friend's machine): output pushed in from the P2P
//!   channel is written to the local viewer window the same way.
//! - Viewer window: this same exe started with `--term-view` (see
//!   `term_view_main`). It opens a console window and talks to the app over
//!   a localhost socket: bytes in are drawn, keys typed are sent back.
//!   Keys only reach Claude when that person is allowed to type.

use base64::Engine;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const HISTORY_CAP: usize = 4 * 1024 * 1024;
/// Trim only once history is this far over the cap, so we don't shift 4 MB
/// on every read.
const HISTORY_SLACK: usize = 512 * 1024;
/// Chunks queued for one viewer window before we give up on it.
const VIEWER_QUEUE: usize = 1024;
/// How long a viewer token stays valid if the window never connects.
const TOKEN_TTL: Duration = Duration::from_secs(60);

type Chunk = Arc<[u8]>;

struct Viewer {
    id: u64,
    /// Output goes through a per-viewer writer thread, so a slow or paused
    /// window (e.g. someone selecting text) never blocks the session lock.
    tx: SyncSender<Chunk>,
    stream: TcpStream,
}

type SharedWriter = Arc<Mutex<Box<dyn Write + Send>>>;

struct HostPty {
    writer: SharedWriter,
    killer: Box<dyn ChildKiller + Send + Sync>,
    _master: Box<dyn MasterPty + Send>,
}

struct Session {
    history: Vec<u8>,
    /// Total bytes ever fed; history covers `total - history.len() .. total`.
    total: u64,
    viewers: Vec<Viewer>,
    host: Option<HostPty>,
    /// Whether keys typed in this machine's viewer windows may be sent on.
    can_type: bool,
    /// Mirror sessions only: strips escape sequences a remote host could use
    /// against this machine's console (clipboard writes, hyperlinks, device
    /// control strings). Host output from our own pty is trusted as-is.
    filter: Option<EscFilter>,
}

/// Terminal size coming from the frontend or the command line. Keeps the
/// console APIs (i16 coordinates) and ConPTY away from silly values.
fn clamp_dim(v: u16) -> u16 { v.clamp(20, 500) }

// ─── Escape-sequence filter for mirrored output ────────────────────────────
//
// A friend's machine draws bytes that came over the network from the host.
// A malicious or compromised host could send:
//   - OSC 52  → write (or query) the watcher's clipboard
//   - OSC 8   → hyperlinks disguised as harmless text
//   - other OSCs (palette, cwd, notifications, …)
//   - DCS / SOS / PM / APC strings (sixel, tmux passthrough, DECRQSS replies
//     that echo back into the input stream, …)
// We keep OSC 0/1/2 (window title) with the title reduced to printable text,
// pass CSI and everything else through, and drop the rest. The parser is a
// small state machine so sequences split across network chunks are handled;
// an unterminated sequence is buffered at most OSC_MAX bytes, then discarded
// until its terminator.

const OSC_MAX: usize = 4096;
const TITLE_MAX_CHARS: usize = 256;

#[derive(Clone, Copy, PartialEq, Debug)]
enum EscState {
    Ground,
    /// Saw ESC.
    Esc,
    /// Inside OSC, collecting into `osc`.
    Osc,
    /// Saw ESC inside OSC (maybe the ST terminator).
    OscEsc,
    /// Inside an OSC that is too long or not allowed: discard to terminator.
    OscDrop,
    OscDropEsc,
    /// Inside DCS / SOS / PM / APC: discard to ST.
    Str,
    StrEsc,
}

pub(crate) struct EscFilter {
    state: EscState,
    osc: Vec<u8>,
}

impl Default for EscFilter {
    fn default() -> Self { EscFilter { state: EscState::Ground, osc: Vec::new() } }
}

impl EscFilter {
    pub(crate) fn filter(&mut self, input: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(input.len());
        for &b in input { self.step(b, &mut out); }
        out
    }

    fn step(&mut self, b: u8, out: &mut Vec<u8>) {
        use EscState::*;
        match self.state {
            Ground => {
                if b == 0x1b { self.state = Esc; } else { out.push(b); }
            }
            Esc => match b {
                b']' => { self.osc.clear(); self.state = Osc; }
                b'P' | b'X' | b'^' | b'_' => self.state = Str,
                0x1b => out.push(0x1b), // lone ESC; stay in Esc for the new one
                _ => { out.push(0x1b); out.push(b); self.state = Ground; }
            },
            Osc => match b {
                0x07 => { self.finish_osc(out); self.state = Ground; }
                0x1b => self.state = OscEsc,
                0x18 | 0x1a => { self.osc.clear(); self.state = Ground; } // CAN/SUB abort
                _ => {
                    if self.osc.len() >= OSC_MAX { self.osc.clear(); self.state = OscDrop; }
                    else { self.osc.push(b); }
                }
            },
            OscEsc => {
                if b == b'\\' {
                    self.finish_osc(out);
                    self.state = Ground;
                } else {
                    // An ESC that isn't ST aborts the OSC and starts a new
                    // escape sequence.
                    self.osc.clear();
                    self.state = Esc;
                    self.step(b, out);
                }
            }
            OscDrop => match b {
                0x07 | 0x18 | 0x1a => self.state = Ground,
                0x1b => self.state = OscDropEsc,
                _ => {}
            },
            Str => match b {
                0x18 | 0x1a => self.state = Ground,
                0x1b => self.state = StrEsc,
                _ => {}
            },
            OscDropEsc | StrEsc => {
                if b == b'\\' { self.state = Ground; } else { self.state = Esc; self.step(b, out); }
            }
        }
    }

    fn finish_osc(&mut self, out: &mut Vec<u8>) {
        let body = std::mem::take(&mut self.osc);
        let (ps, pt) = match body.iter().position(|&c| c == b';') {
            Some(i) => (&body[..i], &body[i + 1..]),
            None => (&body[..], &b""[..]),
        };
        if !matches!(ps, b"0" | b"1" | b"2") { return; }
        let title: String = String::from_utf8_lossy(pt)
            .chars()
            .filter(|c| !c.is_control())
            .take(TITLE_MAX_CHARS)
            .collect();
        out.extend_from_slice(b"\x1b]");
        out.extend_from_slice(ps);
        out.push(b';');
        out.extend_from_slice(title.as_bytes());
        out.push(0x07);
    }
}

fn sessions() -> &'static Mutex<HashMap<String, Session>> {
    static S: OnceLock<Mutex<HashMap<String, Session>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}
/// One-time tokens a viewer window presents when it connects.
fn pending() -> &'static Mutex<HashMap<String, (String, Instant)>> {
    static P: OnceLock<Mutex<HashMap<String, (String, Instant)>>> = OnceLock::new();
    P.get_or_init(|| Mutex::new(HashMap::new()))
}
static APP: OnceLock<AppHandle> = OnceLock::new();
static PORT: OnceLock<u16> = OnceLock::new();
static NEXT_VIEWER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn b64() -> base64::engine::GeneralPurpose { base64::engine::general_purpose::STANDARD }

#[derive(Clone, serde::Serialize)]
struct OutEvent {
    #[serde(rename = "sessionId")]
    session_id: String,
    data: String,
    /// Host output: stream offset of the first byte.
    #[serde(skip_serializing_if = "Option::is_none")]
    seq: Option<u64>,
}
#[derive(Clone, serde::Serialize)]
struct ExitEvent { #[serde(rename = "sessionId")] session_id: String }
#[derive(Clone, serde::Serialize)]
pub struct HistoryOut { data: String, end: u64 }

/// Where to cut old history so a late joiner doesn't start in the middle of
/// a character or an escape sequence: just after a newline if there's one
/// close by, else at a character boundary.
fn safe_cut(h: &[u8], min: usize) -> usize {
    let window = &h[min..h.len().min(min + 64 * 1024)];
    if let Some(i) = window.iter().position(|&b| b == b'\n') { return min + i + 1; }
    let mut cut = min;
    while cut < h.len() && (h[cut] & 0xC0) == 0x80 { cut += 1; }
    cut
}

/// Append output to a session and queue it for every local viewer.
/// Returns the stream offset of the first byte.
fn feed(session_id: &str, bytes: &[u8]) -> Option<u64> {
    let mut map = sessions().lock().unwrap();
    let s = map.get_mut(session_id)?;
    Some(feed_locked(s, bytes))
}

fn feed_locked(s: &mut Session, bytes: &[u8]) -> u64 {
    let start = s.total;
    s.total += bytes.len() as u64;
    s.history.extend_from_slice(bytes);
    if s.history.len() > HISTORY_CAP + HISTORY_SLACK {
        let cut = safe_cut(&s.history, s.history.len() - HISTORY_CAP);
        s.history.drain(..cut);
    }
    let chunk: Chunk = Arc::from(bytes);
    s.viewers.retain(|v| match v.tx.try_send(chunk.clone()) {
        Ok(()) => true,
        Err(_) => { let _ = v.stream.shutdown(Shutdown::Both); false }
    });
    start
}

fn spawn_viewer_writer(mut stream: TcpStream, rx: Receiver<Chunk>) {
    std::thread::spawn(move || {
        let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
        for chunk in rx {
            if stream.write_all(&chunk).is_err() { break; }
        }
        // Queue closed (viewer removed / session ended) or the write failed.
        let _ = stream.shutdown(Shutdown::Both);
    });
}

/// Keys typed in a local viewer window.
fn on_viewer_input(session_id: &str, bytes: &[u8]) {
    let writer = {
        let map = sessions().lock().unwrap();
        let Some(s) = map.get(session_id) else { return };
        if !s.can_type { return; }
        s.host.as_ref().map(|h| h.writer.clone())
    };
    if let Some(w) = writer {
        let mut w = w.lock().unwrap();
        let _ = w.write_all(bytes);
        let _ = w.flush();
    } else if let Some(app) = APP.get() {
        // Friend's machine: the frontend forwards it to the host.
        let _ = app.emit("term-input", OutEvent { session_id: session_id.to_string(), data: b64().encode(bytes), seq: None });
    }
}

fn ensure_listener() -> Result<u16, String> {
    static INIT: Mutex<()> = Mutex::new(());
    let _g = INIT.lock().unwrap();
    if let Some(p) = PORT.get() { return Ok(*p); }
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(stream) = conn else { continue };
            std::thread::spawn(move || handle_viewer(stream));
        }
    });
    let _ = PORT.set(port);
    Ok(port)
}

fn handle_viewer(mut stream: TcpStream) {
    let _ = stream.set_nodelay(true);
    // First line: the one-time token. Don't let a silent connection park
    // this thread forever.
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut token = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        if token.len() >= 128 { return; }
        match stream.read(&mut byte) {
            Ok(1) if byte[0] == b'\n' => break,
            Ok(1) => token.push(byte[0]),
            _ => return,
        }
    }
    let _ = stream.set_read_timeout(None);
    let token = String::from_utf8_lossy(&token).to_string();
    let session_id = {
        let mut p = pending().lock().unwrap();
        p.retain(|_, (_, at)| at.elapsed() < TOKEN_TTL);
        match p.remove(&token) { Some((sid, _)) => sid, None => return }
    };
    let id = NEXT_VIEWER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let (Ok(writer), Ok(handle)) = (stream.try_clone(), stream.try_clone()) else { return };
    let (tx, rx) = sync_channel::<Chunk>(VIEWER_QUEUE);
    {
        // Catch-up and registration under one lock, so nothing fed in
        // between is lost or doubled.
        let mut map = sessions().lock().unwrap();
        let Some(s) = map.get_mut(&session_id) else { return };
        if !s.history.is_empty() { let _ = tx.try_send(Arc::from(&s.history[..])); }
        s.viewers.push(Viewer { id, tx, stream: handle });
    }
    spawn_viewer_writer(writer, rx);
    let mut buf = [0u8; 4096];
    loop {
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => on_viewer_input(&session_id, &buf[..n]),
        }
    }
    if let Some(s) = sessions().lock().unwrap().get_mut(&session_id) {
        s.viewers.retain(|v| v.id != id);
    }
}

// ─── Finding Claude Code ───────────────────────────────────────────────────
//
// A GUI app's PATH is the one Explorer had when it started, so a fresh
// `npm i -g @anthropic-ai/claude-code` (or the native installer) isn't on it
// until the user signs out. Look where the installers actually put `claude`
// and spawn that file directly (no shell lookup, no quoting surprises).

/// How to launch Claude Code: the resolved program plus a PATH for the child
/// (fresher than ours, so the npm shim can find node).
#[derive(Debug, Clone)]
pub(crate) struct ClaudeLaunch {
    pub program: std::path::PathBuf,
    pub path_env: Option<std::ffi::OsString>,
}

impl ClaudeLaunch {
    /// npm's `claude.cmd` shim (needs cmd.exe) rather than a real executable.
    #[allow(dead_code)]
    pub fn is_batch(&self) -> bool {
        self.program
            .extension()
            .map(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"))
            .unwrap_or(false)
    }
}

/// Split a PATH-style value into absolute directories. Relative entries are
/// dropped: they'd resolve against whatever folder the session runs in.
fn path_dirs(v: &std::ffi::OsStr) -> Vec<std::path::PathBuf> {
    std::env::split_paths(v)
        .map(|p| {
            let s = p.to_string_lossy();
            std::path::PathBuf::from(s.trim().trim_matches('"'))
        })
        .filter(|p| p.is_absolute())
        .collect()
}

fn push_unique(dirs: &mut Vec<std::path::PathBuf>, more: Vec<std::path::PathBuf>) {
    for d in more {
        let ds = d.to_string_lossy().to_string();
        if !dirs.iter().any(|x| x.to_string_lossy().eq_ignore_ascii_case(&ds)) {
            dirs.push(d);
        }
    }
}

/// Expand `%NAME%` references (registry PATH values are REG_EXPAND_SZ).
#[cfg_attr(not(windows), allow(dead_code))]
fn expand_env_vars(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('%') {
        out.push_str(&rest[..i]);
        let after = &rest[i + 1..];
        match after.find('%') {
            Some(j) if j > 0 => {
                let name = &after[..j];
                match std::env::var(name) {
                    Ok(v) => out.push_str(&v),
                    Err(_) => { out.push('%'); out.push_str(name); out.push('%'); }
                }
                rest = &after[j + 1..];
            }
            _ => { out.push('%'); rest = after; }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(windows)]
fn registry_path(user: bool) -> Option<String> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;
    let (root, sub) = if user {
        (RegKey::predef(HKEY_CURRENT_USER), "Environment")
    } else {
        (RegKey::predef(HKEY_LOCAL_MACHINE), r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment")
    };
    let v: String = root.open_subkey(sub).ok()?.get_value("Path").ok()?;
    Some(expand_env_vars(&v))
}

#[cfg(windows)]
pub(crate) fn resolve_claude() -> Option<ClaudeLaunch> {
    let mut dirs: Vec<std::path::PathBuf> = Vec::new();
    if let Some(p) = std::env::var_os("PATH") { push_unique(&mut dirs, path_dirs(&p)); }
    // The live user/system PATH from the registry: newer than ours if
    // something was installed after VORP started.
    for user in [true, false] {
        if let Some(p) = registry_path(user) { push_unique(&mut dirs, path_dirs(std::ffi::OsStr::new(&p))); }
    }
    let mut found = None;
    'outer: for d in &dirs {
        for name in ["claude.exe", "claude.cmd", "claude.bat"] {
            let p = d.join(name);
            if p.is_file() { found = Some(p); break 'outer; }
        }
    }
    if found.is_none() {
        let mut fixed = Vec::new();
        // Native installer, then npm global.
        if let Some(h) = dirs::home_dir() { fixed.push(h.join(".local").join("bin").join("claude.exe")); }
        let appdata = std::env::var_os("APPDATA").map(std::path::PathBuf::from).or_else(dirs::config_dir);
        if let Some(a) = appdata { fixed.push(a.join("npm").join("claude.cmd")); }
        found = fixed.into_iter().find(|p| p.is_file());
    }
    let program = found?;
    if let Some(parent) = program.parent() { push_unique(&mut dirs, vec![parent.to_path_buf()]); }
    let path_env = std::env::join_paths(&dirs).ok();
    Some(ClaudeLaunch { program, path_env })
}

/// macOS / Linux: ask the user's login shell (it sources the profile that
/// puts Homebrew / npm / ~/.local/bin on PATH), then fall back to the usual
/// install spots. The login PATH also goes to the child, so the `node` that
/// npm's `claude` script needs is found too.
#[cfg(not(windows))]
pub(crate) fn resolve_claude() -> Option<ClaudeLaunch> {
    use std::io::Read as _;
    let mut login_path: Option<String> = None;
    let mut from_shell: Option<std::path::PathBuf> = None;
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| std::path::Path::new(s).is_absolute())
        .unwrap_or_else(|| if std::path::Path::new("/bin/zsh").exists() { "/bin/zsh".into() } else { "/bin/sh".into() });
    let script = "command -v claude 2>/dev/null; printf '\\n%s\\n' \"$PATH\"";
    if let Ok(mut child) = std::process::Command::new(&shell)
        .args(["-l", "-c", script])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
    {
        if let Some(mut out) = child.stdout.take() {
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let mut s = String::new();
                let _ = out.read_to_string(&mut s);
                let _ = tx.send(s);
            });
            // A profile that prompts or hangs must not hang the app.
            if let Ok(s) = rx.recv_timeout(Duration::from_secs(5)) {
                let lines: Vec<&str> = s.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
                if let Some(first) = lines.first() {
                    let p = std::path::PathBuf::from(first);
                    if p.is_absolute() && p.is_file() { from_shell = Some(p); }
                }
                if let Some(last) = lines.last() {
                    if last.starts_with('/') { login_path = Some(last.to_string()); }
                }
            }
        }
        let _ = child.kill();
        let _ = child.wait();
    }

    let mut dirs: Vec<std::path::PathBuf> = Vec::new();
    if let Some(lp) = &login_path { push_unique(&mut dirs, path_dirs(std::ffi::OsStr::new(lp))); }
    if let Some(h) = dirs::home_dir() {
        push_unique(&mut dirs, vec![h.join(".local/bin"), h.join(".claude/local"), h.join(".npm-global/bin")]);
    }
    push_unique(&mut dirs, vec!["/opt/homebrew/bin".into(), "/usr/local/bin".into()]);
    if let Some(p) = std::env::var_os("PATH") { push_unique(&mut dirs, path_dirs(&p)); }

    let program = from_shell.or_else(|| dirs.iter().map(|d| d.join("claude")).find(|p| p.is_file()))?;
    if let Some(parent) = program.parent() { push_unique(&mut dirs, vec![parent.to_path_buf()]); }
    let path_env = std::env::join_paths(&dirs).ok();
    Some(ClaudeLaunch { program, path_env })
}

#[cfg(windows)]
fn system32() -> std::path::PathBuf {
    std::env::var_os("SystemRoot")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows"))
        .join("System32")
}

/// Build the pty command for Claude. Real executables run directly. npm's
/// `claude.cmd` needs cmd.exe, and portable-pty always argv-quotes arguments
/// (`"` becomes `\"`), which cmd.exe doesn't understand, so a shim path with
/// spaces or `&` can't be passed safely on the command line. Instead the
/// shim's folder goes first on the child's PATH and cmd runs the bare name
/// (`cmd /d /c claude.cmd`), with NoDefaultCurrentDirectoryInExePath so cmd
/// never picks up a `claude.cmd` planted in the session's working folder.
fn pty_command(l: &ClaudeLaunch) -> CommandBuilder {
    #[cfg(windows)]
    if l.is_batch() {
        let name = l.program.file_name().map(|n| n.to_os_string()).unwrap_or_else(|| "claude.cmd".into());
        let mut dirs: Vec<std::path::PathBuf> = l.program.parent().map(|p| vec![p.to_path_buf()]).unwrap_or_default();
        if let Some(p) = &l.path_env { dirs.extend(std::env::split_paths(p)); }
        let mut c = CommandBuilder::new(system32().join("cmd.exe"));
        c.arg("/d");
        c.arg("/c");
        c.arg(name);
        if let Ok(p) = std::env::join_paths(dirs) { c.env("PATH", p); }
        c.env("NoDefaultCurrentDirectoryInExePath", "1");
        return c;
    }
    let mut c = CommandBuilder::new(&l.program);
    if let Some(p) = &l.path_env { c.env("PATH", p); }
    c
}

/// Does this Windows have ConPTY (Windows 10 1809+)? portable-pty `expect`s
/// it and would panic otherwise.
#[cfg(windows)]
fn conpty_available() -> bool {
    use windows::core::{s, w};
    use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    unsafe {
        match GetModuleHandleW(w!("kernel32.dll")) {
            Ok(h) => GetProcAddress(h, s!("CreatePseudoConsole")).is_some(),
            Err(_) => false,
        }
    }
}
#[cfg(not(windows))]
fn conpty_available() -> bool { true }

#[cfg_attr(not(windows), allow(dead_code))]
const NEED_CONPTY: &str = "Shared terminal needs Windows 10 version 1809 or newer";

/// Start `claude` in a pseudo terminal on this computer (the host).
/// Async: resolving Claude and opening the pty can take a moment and must
/// not freeze the window.
#[tauri::command(async)]
pub fn term_host_start(app: AppHandle, session_id: String, cwd: String, cols: u16, rows: u16) -> Result<(), String> {
    let _ = APP.set(app.clone());
    if !conpty_available() {
        return Err(NEED_CONPTY.into());
    }
    let launch = resolve_claude().ok_or_else(|| "it wasn't found on this computer".to_string())?;
    let (cols, rows) = (clamp_dim(cols), clamp_dim(rows));
    let mut cmd = pty_command(&launch);
    if !cwd.is_empty() { cmd.cwd(&cwd); }
    // portable-pty panics (instead of erroring) on some failures, e.g. a
    // missing ConPTY export; never let that take the app down.
    let started = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        let pair = native_pty_system()
            .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
            .map_err(|e| e.to_string())?;
        let child = pair.slave.spawn_command(cmd).map_err(|e| format!("couldn't start Claude Code: {e}"))?;
        Ok::<_, String>((pair.master, pair.slave, child))
    }));
    let (master, slave, mut child) = match started {
        Ok(r) => r?,
        Err(_) => return Err(if cfg!(windows) { NEED_CONPTY.into() } else { "couldn't open a terminal".into() }),
    };
    drop(slave);
    let mut killer = child.clone_killer();
    let io = master.try_clone_reader().and_then(|r| Ok((r, master.take_writer()?)));
    let (mut reader, writer) = match io {
        Ok(x) => x,
        Err(e) => { let _ = killer.kill(); return Err(e.to_string()); }
    };

    sessions().lock().unwrap().insert(session_id.clone(), Session {
        history: Vec::new(),
        total: 0,
        viewers: Vec::new(),
        host: Some(HostPty { writer: Arc::new(Mutex::new(writer)), killer, _master: master }),
        can_type: true,
        filter: None,
    });

    let sid = session_id.clone();
    let app_out = app.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 16384];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let Some(seq) = feed(&sid, &buf[..n]) else { continue };
                    let _ = app_out.emit("term-out", OutEvent { session_id: sid.clone(), data: b64().encode(&buf[..n]), seq: Some(seq) });
                }
            }
        }
    });
    let sid = session_id;
    std::thread::spawn(move || {
        let _ = child.wait();
        // Closing the pty ends the reader thread above. Take it out and drop
        // it outside the lock: closing a ConPTY can wait for the reader to
        // drain, and the reader needs the lock.
        let host = sessions().lock().unwrap().get_mut(&sid).and_then(|s| s.host.take());
        drop(host);
        let _ = app.emit("term-exit", ExitEvent { session_id: sid });
    });
    Ok(())
}

/// Keys from a friend who is allowed to type (the frontend checks first).
#[tauri::command]
pub fn term_host_write(session_id: String, data: String) -> Result<(), String> {
    let bytes = b64().decode(data).map_err(|e| e.to_string())?;
    let writer = {
        let map = sessions().lock().unwrap();
        map.get(&session_id).and_then(|s| s.host.as_ref()).map(|h| h.writer.clone()).ok_or("session not running")?
    };
    let mut w = writer.lock().unwrap();
    w.write_all(&bytes).map_err(|e| e.to_string())?;
    w.flush().map_err(|e| e.to_string())
}

/// A friend's machine: start mirroring a host's terminal.
#[tauri::command]
pub fn term_mirror_start(app: AppHandle, session_id: String) -> Result<(), String> {
    let _ = APP.set(app);
    sessions().lock().unwrap().entry(session_id).or_insert(Session {
        history: Vec::new(), total: 0, viewers: Vec::new(), host: None, can_type: false,
        filter: Some(EscFilter::default()),
    });
    Ok(())
}

/// Host output arriving over the network. Filtered before it is stored or
/// drawn, so history replayed to a late viewer window is clean too.
#[tauri::command]
pub fn term_mirror_push(session_id: String, data: String) -> Result<(), String> {
    let bytes = b64().decode(data).map_err(|e| e.to_string())?;
    let mut map = sessions().lock().unwrap();
    let Some(s) = map.get_mut(&session_id) else { return Ok(()) };
    let clean = match s.filter.as_mut() {
        Some(f) => f.filter(&bytes),
        None => bytes,
    };
    if !clean.is_empty() { feed_locked(s, &clean); }
    Ok(())
}

#[tauri::command]
pub fn term_set_typing(session_id: String, can_type: bool) -> Result<(), String> {
    if let Some(s) = sessions().lock().unwrap().get_mut(&session_id) { s.can_type = can_type; }
    Ok(())
}

/// Everything shown so far, so a friend who joins late sees the same screen.
/// `end` is the stream offset just past the last byte, so the caller can
/// line up live output that raced with this call.
#[tauri::command]
pub fn term_history(session_id: String) -> Result<HistoryOut, String> {
    let map = sessions().lock().unwrap();
    Ok(map
        .get(&session_id)
        .map(|s| HistoryOut { data: b64().encode(&s.history), end: s.total })
        .unwrap_or(HistoryOut { data: String::new(), end: 0 }))
}

/// Window title text: printable characters only, bounded.
fn clean_title(t: &str) -> String {
    let s: String = t.chars().filter(|c| !c.is_control()).take(TITLE_MAX_CHARS).collect();
    if s.trim().is_empty() { "VORP shared terminal".into() } else { s }
}

/// Start the viewer process.
///
/// Windows Terminal ignores console resize requests, so the viewer can't
/// match the host's size when its console opens there (AllocConsole can land
/// in Terminal on Windows 11 when it's the default terminal). Launching
/// `conhost.exe` explicitly always gives a classic console window, which
/// honours SetConsoleScreenBufferSize / SetConsoleWindowInfo.
///
/// But conhost can't host our exe directly: the release build is a GUI
/// subsystem program, so it gets no console at startup, and
/// AttachConsole(ATTACH_PARENT_PROCESS) fails because conhost is the console
/// *server*, not a client of it (tested on Win11: `conhost.exe gui.exe` → no
/// console, AttachConsole error 6). So conhost runs `cmd.exe /c <viewer>`:
/// cmd is a console client of that classic window, it waits for the viewer
/// to exit (cmd /c waits on GUI children too, so no race), and the viewer
/// joins cmd's console with AttachConsole(ATTACH_PARENT_PROCESS) (tested:
/// succeeds, window class ConsoleWindowClass).
///
/// Quoting: conhost re-tokenises and re-joins its command line, which breaks
/// quoted paths containing spaces or `&` (tested). So the viewer's command
/// line travels in an environment variable that cmd expands
/// (`cmd /d /v:off /c @%VORP_TERM_CMD%`): percent expansion happens before
/// cmd parses quotes and operators, so the quoted exe path inside it is safe
/// (tested with a folder named `a b & c!`). The leading `@` keeps cmd's /c
/// quote-stripping rule off our quotes. Only the exe path and digits / hex go
/// through cmd; the user-chosen title travels in VORP_TERM_TITLE and never
/// touches a command line.
///
/// If conhost/cmd are missing or fail to start, spawn the viewer directly; it
/// then AllocConsole()s (old behaviour: works, but the size may be ignored
/// under Windows Terminal).
fn spawn_viewer(exe: &std::path::Path, port: u16, token: &str, cols: u16, rows: u16, title: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let sys = system32();
        let (conhost, cmd) = (sys.join("conhost.exe"), sys.join("cmd.exe"));
        let exe_s = exe.to_string_lossy();
        if conhost.is_file() && cmd.is_file() && !exe_s.contains('"') && !exe_s.contains('%') {
            let inner = format!("\"{exe_s}\" --term-view {port} {token} {cols} {rows}");
            let spawned = std::process::Command::new(&conhost)
                .raw_arg(format!("\"{}\" /d /v:off /c @%VORP_TERM_CMD%", cmd.display()))
                .env("VORP_TERM_CMD", inner)
                .env("VORP_TERM_TITLE", title)
                .spawn();
            if spawned.is_ok() { return Ok(()); }
        }
    }
    std::process::Command::new(exe)
        .args(["--term-view", &port.to_string(), token, &cols.to_string(), &rows.to_string(), title])
        .env("VORP_TERM_TITLE", title)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Open a terminal window on this desktop showing the session.
#[tauri::command]
pub fn term_open_viewer(session_id: String, title: String, cols: u16, rows: u16) -> Result<(), String> {
    if !cfg!(windows) {
        return Err("The shared terminal viewer is only available on Windows".into());
    }
    if !sessions().lock().unwrap().contains_key(&session_id) { return Err("no such session".into()); }
    let port = ensure_listener()?;
    let token = format!("{:032x}", rand::random::<u128>());
    pending().lock().unwrap().insert(token.clone(), (session_id, Instant::now()));
    let title = clean_title(&title);
    let spawned = std::env::current_exe()
        .map_err(|e| e.to_string())
        .and_then(|exe| spawn_viewer(&exe, port, &token, clamp_dim(cols), clamp_dim(rows), &title));
    if let Err(e) = spawned {
        pending().lock().unwrap().remove(&token);
        return Err(e);
    }
    Ok(())
}

/// End the session here: stop Claude (host) and tell viewer windows.
#[tauri::command]
pub fn term_stop(session_id: String) -> Result<(), String> {
    let s = sessions().lock().unwrap().remove(&session_id);
    if let Some(mut s) = s {
        if let Some(mut h) = s.host.take() { let _ = h.killer.kill(); }
        let bye: Chunk = Arc::from(&b"\r\n\x1b[0m\x1b[2m[The shared session has ended. You can close this window.]\x1b[0m\r\n"[..]);
        for v in s.viewers.drain(..) {
            // Queued behind any output still on its way; the writer thread
            // closes the socket once its queue is empty.
            if v.tx.try_send(bye.clone()).is_err() { let _ = v.stream.shutdown(Shutdown::Both); }
        }
    }
    pending().lock().unwrap().retain(|_, (sid, _)| *sid != session_id);
    Ok(())
}

// ─── Viewer window (this exe started with --term-view) ─────────────────────

/// Length of the longest prefix of `b` that doesn't end mid-way through a
/// UTF-8 character (the rest is held for the next write).
fn utf8_complete_len(b: &[u8]) -> usize {
    let n = b.len();
    for back in 1..=3.min(n) {
        let c = b[n - back];
        if c & 0xC0 == 0x80 { continue; } // continuation byte, keep looking
        let need = if c >= 0xF0 { 4 } else if c >= 0xE0 { 3 } else if c >= 0xC0 { 2 } else { 1 };
        return if need > back { n - back } else { n };
    }
    n
}

/// Runs instead of the app when started with
/// `--term-view <port> <token> <cols> <rows> <title>`.
pub fn term_view_main(args: &[String]) {
    let port: u16 = args.first().and_then(|s| s.parse().ok()).unwrap_or(0);
    let token = args.get(1).cloned().unwrap_or_default();
    let cols: u16 = clamp_dim(args.get(2).and_then(|s| s.parse().ok()).unwrap_or(120));
    let rows: u16 = clamp_dim(args.get(3).and_then(|s| s.parse().ok()).unwrap_or(34));
    // The title comes from the environment when started through conhost/cmd
    // (see spawn_viewer), else from argv.
    let title = clean_title(
        &std::env::var("VORP_TERM_TITLE").ok().or_else(|| args.get(4).cloned()).unwrap_or_default(),
    );

    #[cfg(windows)]
    let (mut out, mut inp) = match win_console::open(&title, cols, rows) {
        Some(x) => x,
        None => return,
    };
    #[cfg(not(windows))]
    let (mut out, mut inp): (Box<dyn Write>, Box<dyn Read + Send>) = {
        let _ = (&title, cols, rows);
        (Box::new(std::io::stdout()), Box::new(std::io::stdin()))
    };

    let mut got_any = false;
    if let Ok(mut sock) = TcpStream::connect(("127.0.0.1", port)) {
        let _ = sock.set_nodelay(true);
        if sock.write_all(format!("{token}\n").as_bytes()).is_ok() {
            // Keys → app.
            if let Ok(mut up) = sock.try_clone() {
                std::thread::spawn(move || {
                    let mut buf = [0u8; 1024];
                    loop {
                        match inp.read(&mut buf) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => { if up.write_all(&buf[..n]).is_err() { break; } }
                        }
                    }
                });
            }
            // App → screen. Don't hand the console half a character.
            let mut buf = [0u8; 16384];
            let mut carry: Vec<u8> = Vec::new();
            loop {
                match sock.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        got_any = true;
                        carry.extend_from_slice(&buf[..n]);
                        let k = utf8_complete_len(&carry);
                        let _ = out.write_all(&carry[..k]);
                        let _ = out.flush();
                        carry.drain(..k);
                    }
                }
            }
            if !carry.is_empty() { let _ = out.write_all(&carry); }
        }
    }
    if !got_any {
        let _ = out.write_all(b"\r\n\x1b[2m[This shared session isn't available anymore. You can close this window.]\x1b[0m\r\n");
        let _ = out.flush();
    }
    // Leave the last screen up until the person closes the window.
    loop { std::thread::sleep(Duration::from_secs(3600)); }
}

#[cfg(windows)]
mod win_console {
    use std::fs::{File, OpenOptions};
    use std::io::{Read, Write};
    use std::os::windows::io::AsRawHandle;
    use windows::core::HSTRING;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Console::*;

    /// Console keyboard input as UTF-8. Reads UTF-16 with ReadConsoleW:
    /// byte reads of the console under code page 65001 drop non-ASCII keys
    /// (and can return 0, which would end typing for good).
    struct ConIn {
        f: File,
        high: Option<u16>,
        out: Vec<u8>,
    }
    impl Read for ConIn {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if buf.is_empty() { return Ok(0); }
            while self.out.is_empty() {
                let mut w = [0u16; 512];
                let mut n = 0u32;
                unsafe {
                    ReadConsoleW(HANDLE(self.f.as_raw_handle() as _), w.as_mut_ptr() as *mut _, w.len() as u32, &mut n, None)
                }
                .map_err(|e| std::io::Error::other(e.to_string()))?;
                let mut units: Vec<u16> = Vec::with_capacity(n as usize + 1);
                if let Some(h) = self.high.take() { units.push(h); }
                units.extend_from_slice(&w[..n as usize]);
                if let Some(&last) = units.last() {
                    if (0xD800..0xDC00).contains(&last) { self.high = units.pop(); }
                }
                self.out.extend_from_slice(String::from_utf16_lossy(&units).as_bytes());
            }
            let k = buf.len().min(self.out.len());
            buf[..k].copy_from_slice(&self.out[..k]);
            self.out.drain(..k);
            Ok(k)
        }
    }

    pub fn open(title: &str, cols: u16, rows: u16) -> Option<(Box<dyn Write>, Box<dyn Read + Send>)> {
        unsafe {
            // Started via conhost → cmd (spawn_viewer): join cmd's classic
            // console window. Started directly: there's no parent console,
            // so this fails and we make our own.
            if AttachConsole(ATTACH_PARENT_PROCESS).is_err() {
                let _ = AllocConsole();
            }
            let _ = SetConsoleTitleW(&HSTRING::from(title));
            let _ = SetConsoleOutputCP(65001);
            let _ = SetConsoleCP(65001);
        }
        let out: File = OpenOptions::new().read(true).write(true).open("CONOUT$").ok()?;
        let inp: File = OpenOptions::new().read(true).write(true).open("CONIN$").ok()?;
        let oh = HANDLE(out.as_raw_handle() as _);
        let ih = HANDLE(inp.as_raw_handle() as _);
        unsafe {
            // Wrap at the right edge like a normal terminal; without it long
            // lines pile up in the last column.
            let _ = SetConsoleMode(
                oh,
                ENABLE_PROCESSED_OUTPUT | ENABLE_WRAP_AT_EOL_OUTPUT | ENABLE_VIRTUAL_TERMINAL_PROCESSING | DISABLE_NEWLINE_AUTO_RETURN,
            );
            // Raw keys as terminal sequences, no echo, no line editing,
            // and Ctrl+C goes to Claude instead of closing the window.
            let _ = SetConsoleMode(ih, ENABLE_VIRTUAL_TERMINAL_INPUT);
            // Match the host's size so the screen lines up (classic console).
            let size = COORD { X: cols as i16, Y: rows as i16 };
            let rect = SMALL_RECT { Left: 0, Top: 0, Right: cols as i16 - 1, Bottom: rows as i16 - 1 };
            let _ = SetConsoleScreenBufferSize(oh, size);
            let _ = SetConsoleWindowInfo(oh, true, &rect);
            let _ = SetConsoleScreenBufferSize(oh, size);
        }
        let mut out = out;
        // Same request for terminals that understand it.
        let _ = write!(out, "\x1b[8;{rows};{cols}t");
        Some((Box::new(out), Box::new(ConIn { f: inp, high: None, out: Vec::new() })))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(chunks: &[&[u8]]) -> Vec<u8> {
        let mut f = EscFilter::default();
        let mut out = Vec::new();
        for c in chunks { out.extend(f.filter(c)); }
        out
    }

    #[test]
    fn plain_text_and_csi_pass_through() {
        let s = b"hello \x1b[31mred\x1b[0m\r\n\x1b[2J\x1b[?25l";
        assert_eq!(run(&[s]), s.to_vec());
    }

    #[test]
    fn clipboard_and_hyperlinks_are_stripped() {
        assert_eq!(run(&[b"a\x1b]52;c;ZXZpbA==\x07b"]), b"ab");
        assert_eq!(run(&[b"a\x1b]52;c;ZXZpbA==\x1b\\b"]), b"ab");
        assert_eq!(run(&[b"\x1b]8;;https://evil\x1b\\click\x1b]8;;\x1b\\"]), b"click");
        assert_eq!(run(&[b"x\x1b]4;1;rgb:ff/00/00\x07y"]), b"xy");
    }

    #[test]
    fn device_strings_are_dropped() {
        assert_eq!(run(&[b"a\x1bPq#0;2;0;0;0\x1b\\b"]), b"ab"); // DCS (sixel)
        assert_eq!(run(&[b"a\x1b_payload\x1b\\b"]), b"ab"); // APC
        assert_eq!(run(&[b"a\x1b^pm\x1b\\b\x1bXsos\x1b\\c"]), b"abc"); // PM, SOS
        // BEL does not end a DCS.
        assert_eq!(run(&[b"a\x1bPx\x07y\x1b\\b"]), b"ab");
    }

    #[test]
    fn titles_are_kept_but_sanitized() {
        assert_eq!(run(&[b"\x1b]0;my title\x07"]), b"\x1b]0;my title\x07");
        assert_eq!(run(&[b"\x1b]2;a\x01b\x1b\\"]), b"\x1b]2;ab\x07");
        let long = [b"\x1b]0;".to_vec(), vec![b'x'; 1000], b"\x07".to_vec()].concat();
        let out = run(&[&long]);
        assert_eq!(out.len(), 4 + TITLE_MAX_CHARS + 1); // ESC ] 0 ; title BEL
    }

    #[test]
    fn sequences_split_across_chunks() {
        // Split at every possible point.
        let s: &[u8] = b"A\x1b]52;c;ZXZpbA==\x1b\\B\x1b]0;t\x07C\x1bPdcs\x1b\\D\x1b[1mE";
        let want = b"AB\x1b]0;t\x07CD\x1b[1mE".to_vec();
        for i in 0..=s.len() {
            assert_eq!(run(&[&s[..i], &s[i..]]), want, "split at {i}");
        }
        // Byte at a time.
        let bytes: Vec<&[u8]> = s.chunks(1).collect();
        assert_eq!(run(&bytes), want);
    }

    #[test]
    fn unterminated_sequence_is_bounded_and_recovers() {
        let mut f = EscFilter::default();
        let mut out = f.filter(b"ok\x1b]52;c;");
        out.extend(f.filter(&vec![b'A'; 100_000]));
        assert!(f.osc.len() <= OSC_MAX);
        out.extend(f.filter(b"\x07after"));
        assert_eq!(out, b"okafter");
        // A new ESC sequence aborts a pending OSC.
        assert_eq!(run(&[b"\x1b]52;c;xx\x1b[31mred"]), b"\x1b[31mred");
    }

    #[test]
    fn dims_are_clamped() {
        assert_eq!(clamp_dim(0), 20);
        assert_eq!(clamp_dim(65535), 500);
        assert_eq!(clamp_dim(120), 120);
    }

    #[test]
    fn env_vars_expand() {
        std::env::set_var("VORP_TEST_EXPAND", "X");
        assert_eq!(expand_env_vars("%VORP_TEST_EXPAND%\\bin;%NOPE_NOT_SET%;50%"), "X\\bin;%NOPE_NOT_SET%;50%");
    }

    /// npm's claude.cmd living in a folder with spaces and `&` must start, via
    /// both the pty path (term.rs) and std::process (agent_live.rs).
    #[cfg(windows)]
    #[test]
    fn batch_shim_in_awkward_folder_starts() {
        let dir = std::env::temp_dir().join(format!("vorp claude & test {}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shim = dir.join("claude.cmd");
        std::fs::write(&shim, "@echo off\r\necho ran %*> \"%~dp0marker.txt\"\r\n").unwrap();
        let marker = dir.join("marker.txt");
        let l = ClaudeLaunch { program: shim.clone(), path_env: std::env::var_os("PATH") };

        // pty
        let pair = native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).unwrap();
        let mut cmd = pty_command(&l);
        cmd.cwd(std::env::temp_dir());
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        let mut reader = pair.master.try_clone_reader().unwrap();
        std::thread::spawn(move || { let mut b = [0u8; 4096]; while matches!(reader.read(&mut b), Ok(n) if n > 0) {} });
        let _ = child.wait();
        drop(pair);
        assert!(std::fs::read_to_string(&marker).unwrap_or_default().contains("ran"), "pty launch");
        let _ = std::fs::remove_file(&marker);

        // std::process (std quotes .cmd invocations safely itself)
        let st = std::process::Command::new(&l.program).arg("--flag").arg(r"C:\a b & c\x").status().unwrap();
        assert!(st.success());
        let got = std::fs::read_to_string(&marker).unwrap_or_default();
        assert!(got.contains("--flag"), "std launch: {got}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
