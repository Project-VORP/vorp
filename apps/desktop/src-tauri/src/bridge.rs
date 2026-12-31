//! bridge.rs — the local door that lets YOUR OWN agents use VORP.
//!
//! A loopback-only HTTP listener (127.0.0.1, ephemeral port, bearer token)
//! so a Claude Code session (or any local tool) can say "send this file to
//! this friend" and VORP's real transfer machinery does it. Discovery is a
//! JSON file at ~/.vorp-bridge.json: { port, token }. The token is minted
//! fresh each launch; nothing here is reachable off-machine.
//!
//! Flow per request: parse minimal HTTP -> check bearer token -> emit a
//! "bridge-request" Tauri event carrying {id, kind, payload} -> the
//! frontend (which owns friends + the send path) does the work -> calls
//! bridge_respond(id, body) -> the parked HTTP response completes. Sends
//! of large files take minutes, so the park timeout is generous.
//!
//! Endpoints:
//!   GET  /peers            -> {ok, peers:[{friendId, username}]}
//!   POST /send {to, path}  -> {ok, result} | {ok:false, error}

use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc;
use std::sync::Mutex;
use tauri::Emitter;

static PENDING: Mutex<Option<HashMap<u64, mpsc::Sender<String>>>> = Mutex::new(None);
static NEXT_ID: Mutex<u64> = Mutex::new(1);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BridgeRequest {
    id: u64,
    kind: String,
    payload: String,
}

/// Most bridge connections handled at once. Each parks a thread for up to
/// 10 minutes (a big send), so an unbounded flood from any local process
/// would exhaust threads.
const MAX_CONNECTIONS: usize = 16;
static ACTIVE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

struct ActiveGuard;
impl Drop for ActiveGuard {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

fn route_kind(request_line: &str) -> Option<&'static str> {
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?;
    let path = parts.next()?.split('?').next()?;
    match (method, path) {
        ("GET", "/peers") => Some("peers"),
        ("GET", "/inbox") => Some("inbox"),
        ("POST", "/send") => Some("send"),
        ("POST", "/session-share") => Some("session-share"),
        _ => None,
    }
}

fn token_new() -> String {
    // 256 bits straight from the OS CSPRNG. (It used to be a hash of pid +
    // clock — guessable by any local process that knows roughly when VORP
    // started.)
    use rand::RngCore;
    let mut b = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Compare without bailing at the first differing byte, so response timing
/// doesn't leak how much of a guessed token was right.
fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Write the discovery file readable by this user only. On Windows the
/// file inherits the user-profile ACL (owner + SYSTEM + Administrators).
fn write_private(path: &std::path::Path, body: &str) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        // mode() only applies on create; tighten an older file too.
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        f.write_all(body.as_bytes())
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, body)
    }
}

fn discovery_path() -> Option<std::path::PathBuf> {
    dirs::home_dir().map(|h| h.join(".vorp-bridge.json"))
}

/// Start the bridge. Called once from setup(); failures are logged, never
/// fatal — the app must run fine without the bridge.
pub fn start(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let listener = match TcpListener::bind("127.0.0.1:0") {
            Ok(l) => l,
            Err(e) => {
                eprintln!("[bridge] bind failed: {e}");
                return;
            }
        };
        let port = match listener.local_addr() {
            Ok(a) => a.port(),
            Err(_) => return,
        };
        let token = token_new();
        if let Some(p) = discovery_path() {
            let body = format!("{{\n  \"port\": {port},\n  \"token\": \"{token}\"\n}}\n");
            if write_private(&p, &body).is_err() {
                eprintln!("[bridge] could not write discovery file");
            }
        }
        println!("[bridge] listening on 127.0.0.1:{port}");

        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            use std::sync::atomic::Ordering;
            if ACTIVE.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
                ACTIVE.fetch_sub(1, Ordering::SeqCst);
                let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(2)));
                respond(&mut stream, "503 Service Unavailable", r#"{"ok":false,"error":"too many requests at once"}"#);
                continue;
            }
            let app = app.clone();
            let token = token.clone();
            std::thread::spawn(move || {
                let _guard = ActiveGuard;
                let _ = handle_conn(stream, &app, &token);
            });
        }
    });
}

fn respond(stream: &mut TcpStream, status: &str, body: &str) {
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

fn handle_conn(mut stream: TcpStream, app: &tauri::AppHandle, token: &str) -> std::io::Result<()> {
    stream.set_read_timeout(Some(std::time::Duration::from_secs(10)))?;
    // Read headers.
    let mut buf = Vec::new();
    let mut tmp = [0u8; 2048];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = stream.read(&mut tmp)?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.len() > 64 * 1024 {
            respond(&mut stream, "431 Request Header Fields Too Large", r#"{"ok":false,"error":"headers too large"}"#);
            return Ok(());
        }
    }
    let head_end = buf.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.lines();
    let request_line = lines.next().unwrap_or("");
    let mut auth_ok = false;
    let mut content_len = 0usize;
    let expected = format!("bearer {token}").to_ascii_lowercase();
    for l in lines {
        let ll = l.to_ascii_lowercase();
        if let Some(v) = ll.strip_prefix("authorization:") {
            auth_ok = ct_eq(v.trim().as_bytes(), expected.as_bytes());
        }
        if let Some(v) = ll.strip_prefix("content-length:") {
            content_len = v.trim().parse().unwrap_or(0);
        }
    }
    if !auth_ok {
        respond(&mut stream, "401 Unauthorized", r#"{"ok":false,"error":"bad or missing bearer token"}"#);
        return Ok(());
    }
    if content_len > 1024 * 1024 {
        respond(&mut stream, "413 Payload Too Large", r#"{"ok":false,"error":"body too large"}"#);
        return Ok(());
    }
    let mut body = buf[head_end..].to_vec();
    while body.len() < content_len {
        let n = stream.read(&mut tmp)?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    let body = String::from_utf8_lossy(&body[..content_len.min(body.len())]).to_string();

    let Some(kind) = route_kind(request_line) else {
        respond(&mut stream, "404 Not Found", r#"{"ok":false,"error":"unknown endpoint; use GET /peers, GET /inbox, POST /send, or POST /session-share"}"#);
        return Ok(());
    };

    // Park the request on a channel; the frontend answers via bridge_respond.
    let (tx, rx) = mpsc::channel::<String>();
    let id = {
        let mut g = NEXT_ID.lock().unwrap();
        let id = *g;
        *g += 1;
        id
    };
    PENDING.lock().unwrap().get_or_insert_with(HashMap::new).insert(id, tx);
    let _ = app.emit("bridge-request", BridgeRequest { id, kind: kind.into(), payload: body });

    // Sends can legitimately take minutes on big files.
    match rx.recv_timeout(std::time::Duration::from_secs(600)) {
        Ok(resp) => respond(&mut stream, "200 OK", &resp),
        Err(_) => {
            PENDING.lock().unwrap().as_mut().map(|m| m.remove(&id));
            respond(&mut stream, "504 Gateway Timeout", r#"{"ok":false,"error":"app did not answer in time"}"#);
        }
    }
    Ok(())
}

/// Install the /vorp skill for Claude Code (user-level, works in every
/// session on this machine). One click in Settings; also how a friend's
/// machine self-serves the skill. Returns the installed path.
#[tauri::command]
pub fn bridge_install_skill() -> Result<String, String> {
    let home = dirs::home_dir().ok_or("no home dir")?;
    let dir = home.join(".claude").join("skills").join("vorp");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let skill = r#"---
name: vorp
description: Send files to your VORP friends over real P2P transfer. Use when the user asks to send, share, or deliver a file to a person (e.g. "send the report to ahzam", "share this with maya over vorp"). VORP must be running.
---

# VORP: send files to friends

VORP is a P2P file transfer app running on this machine. It exposes a
loopback bridge you can call.

## Setup (each call)
1. Read the discovery file `~/.vorp-bridge.json` (Windows:
   `C:\Users\<name>\.vorp-bridge.json`). It contains `port` and `token`.
   If it is missing, VORP is not running: tell the user to launch VORP.

## List the user's friends
```
curl -s http://127.0.0.1:PORT/peers -H "Authorization: Bearer TOKEN"
```
Returns `{"ok":true,"peers":[{"friendId":"...","username":"..."}]}`.

## Send a file
```
curl -s -X POST http://127.0.0.1:PORT/send \
  -H "Authorization: Bearer TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"to\":\"USERNAME\",\"path\":\"C:\\absolute\\path\\to\\file\"}"
```
- `to`: the friend's username (check /peers first if unsure).
- `path`: absolute path of an existing local file, max 100 MB.
- The call can take a while for big files: the transfer runs inside it.
- `{"ok":true,"result":"sent"}` means delivered P2P.
- `{"ok":true,"result":"queued: ..."}` means the friend is offline and
  VORP holds it until they return: that still counts as success, say so.
- On `ok:false`, report the error plainly. Do not retry more than once.

Re-sending a file after edits is cheap: VORP moves only the changed
parts. Mention that when the user edits and re-sends.

## Share a file into a live session
If the user is currently in a VORP live agent session (hosting or
watching), a file can be dropped into the room for the session's agent:
```
curl -s -X POST http://127.0.0.1:PORT/session-share \
  -H "Authorization: Bearer TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"path\":\"C:\\absolute\\path\\to\\file\"}"
```
The file reaches the session host and the agent is told about it. Fails
cleanly with "not in a live session" otherwise.
"#;
    let path = dir.join("SKILL.md");
    std::fs::write(&path, skill).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

/// Install the VORP plugin for Claude Code from the app itself (the
/// plugin repo is private, so the app is the distribution channel).
/// Writes a complete local plugin marketplace under ~/.vorp/claude-plugin;
/// the user then runs `/plugin marketplace add <path>` +
/// `/plugin install vorp@vorp` in Claude Code. Returns the installed path.
#[tauri::command]
pub fn bridge_install_plugin() -> Result<String, String> {
    let home = dirs::home_dir().ok_or("no home dir")?;
    let dir = home.join(".vorp").join("claude-plugin");
    let manifest_dir = dir.join(".claude-plugin");
    let mcp_dir = dir.join("mcp");
    std::fs::create_dir_all(&manifest_dir).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&mcp_dir).map_err(|e| e.to_string())?;

    let plugin_json = r#"{
  "name": "vorp",
  "description": "Send files to your VORP friends from Claude. Real P2P encrypted transfer, offline queueing, delta re-sends. Requires the VORP desktop app running.",
  "version": "1.0.0",
  "author": { "name": "VORP" },
  "homepage": "https://projectvorp.com"
}
"#;
    let marketplace_json = r#"{
  "name": "vorp",
  "owner": { "name": "VORP", "url": "https://projectvorp.com" },
  "plugins": [
    {
      "name": "vorp",
      "source": "./",
      "description": "Send files to your VORP friends from Claude. Real P2P encrypted transfer, offline queueing, delta re-sends. Requires the VORP desktop app running.",
      "version": "1.0.0"
    }
  ]
}
"#;
    let mcp_json = r#"{
  "mcpServers": {
    "vorp": {
      "command": "node",
      "args": ["${CLAUDE_PLUGIN_ROOT}/mcp/vorp-mcp.mjs"]
    }
  }
}
"#;
    std::fs::write(manifest_dir.join("plugin.json"), plugin_json).map_err(|e| e.to_string())?;
    std::fs::write(manifest_dir.join("marketplace.json"), marketplace_json).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(".mcp.json"), mcp_json).map_err(|e| e.to_string())?;
    std::fs::write(
        mcp_dir.join("vorp-mcp.mjs"),
        include_str!("../assets/vorp-mcp.mjs"),
    )
    .map_err(|e| e.to_string())?;
    Ok(dir.to_string_lossy().to_string())
}

/// Frontend answers a parked bridge request.
#[tauri::command]
pub fn bridge_respond(id: u64, body: String) -> Result<(), String> {
    let tx = PENDING
        .lock()
        .map_err(|e| e.to_string())?
        .as_mut()
        .and_then(|m| m.remove(&id));
    match tx {
        Some(tx) => tx.send(body).map_err(|e| e.to_string()),
        None => Err("no pending request with that id".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_long_and_unique() {
        let a = token_new();
        let b = token_new();
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn constant_time_compare() {
        assert!(ct_eq(b"abc", b"abc"));
        assert!(!ct_eq(b"abc", b"abd"));
        assert!(!ct_eq(b"abc", b"abcd"));
    }

    #[test]
    fn route_matching_is_exact() {
        assert_eq!(route_kind("GET /peers HTTP/1.1"), Some("peers"));
        assert_eq!(route_kind("GET /inbox?x=1 HTTP/1.1"), Some("inbox"));
        assert_eq!(route_kind("POST /send HTTP/1.1"), Some("send"));
        assert_eq!(route_kind("POST /session-share HTTP/1.1"), Some("session-share"));
        assert_eq!(route_kind("POST /sendfoo HTTP/1.1"), None);
        assert_eq!(route_kind("GET /send HTTP/1.1"), None);
    }
}
