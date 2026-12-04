//! Per-friend send + receive chat windows.
//!
//! User wanted a separate, focused window that pops up for each transfer
//! instead of (or alongside) the main app window. One window per
//! (mode × friend): label scheme is
//!   - `chat-send-<friendId>`     — outgoing send
//!   - `chat-receive-<senderId>`  — incoming transfer
//!
//! If a window with the target label already exists we focus + raise it
//! instead of spawning a duplicate (matches the "One per friend" choice
//! from the v0.7.26 spec).
//!
//! The window itself is the `chat-window.html` Vite entry, rendered by
//! `src/chat-window.ts`. Initial state arrives via URL query params;
//! subsequent live updates flow via the `send-chat:state` /
//! `receive-chat:state` Tauri events that the main window emits.

use tauri::{AppHandle, Emitter, Manager, WebviewUrl};

const WIN_LOGICAL_W: f64 = 460.0;
const WIN_LOGICAL_H: f64 = 640.0;

/// JSON-escape a string for embedding inside a JS string literal. Only
/// the chars that matter for `"..."` JS strings — backslash, quote,
/// control chars. Keeps the init script compact.
fn js_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn build_init_script(mode: &str, params: &[(&str, &str)]) -> String {
    // window.__VORP_CHAT_INIT__ is read by chat-window.ts on boot.
    // Init scripts run before any page script, so by the time
    // chat-window.ts executes, the object is already populated.
    let mut entries = format!("mode:\"{}\"", js_escape(mode));
    for (k, v) in params {
        entries.push(',');
        entries.push_str(k);
        entries.push_str(":\"");
        entries.push_str(&js_escape(v));
        entries.push('"');
    }
    format!("window.__VORP_CHAT_INIT__ = {{{}}};", entries)
}

fn focus_or_create(
    app: &AppHandle,
    label: &str,
    init_script: &str,
    title: &str,
    extra_emit: Option<(&str, serde_json::Value)>,
) -> Result<(), String> {
    use tauri::webview::WebviewWindowBuilder;
    if let Some(existing) = app.get_webview_window(label) {
        // Already open — bring it forward AND re-push the latest params
        // via the chat:reinit event. The window listens for this and
        // re-renders with the new payload (e.g. a second file arriving
        // from the same sender reuses the existing receive window).
        let _ = existing.show();
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        if let Some((event_name, payload)) = extra_emit {
            let _ = existing.emit(event_name, payload);
        }
        return Ok(());
    }
    // Use a static URL with no query string — WebviewUrl::App treats
    // its argument as a PathBuf, so a `?query` part gets baked into
    // the filename lookup and produces a 404 (the v0.7.26 blank-window
    // incident: WebView2 fell back to its default empty page and the
    // user couldn't even see the dark background). Init params travel
    // through an initialization_script instead.
    let _w = WebviewWindowBuilder::new(app, label, WebviewUrl::App("chat-window.html".into()))
        .title(title)
        .inner_size(WIN_LOGICAL_W, WIN_LOGICAL_H)
        .min_inner_size(380.0, 480.0)
        .resizable(true)
        .maximizable(false)
        .minimizable(true)
        .decorations(true)
        .transparent(false)
        .always_on_top(false)
        .skip_taskbar(false)
        .focused(true)
        .visible(true)
        .initialization_script(init_script)
        .build()
        .map_err(|e| format!("chat-window build failed ({label}): {e}"))?;
    Ok(())
}

/// Open (or focus) the send-chat window for one friend.
#[tauri::command]
pub async fn show_send_chat_window(
    app: AppHandle,
    friend_id: String,
    name: String,
    email: String,
    online: bool,
) -> Result<(), String> {
    let label = format!("chat-send-{}", sanitize_label(&friend_id));
    let script = build_init_script("send", &[
        ("friendId", &friend_id),
        ("name",     &name),
        ("email",    &email),
        ("online",   if online { "true" } else { "false" }),
    ]);
    let reinit_payload = serde_json::json!({
        "mode": "send",
        "friendId": friend_id,
        "name": name,
        "email": email,
        "online": online,
    });
    focus_or_create(
        &app, &label, &script,
        &format!("VORP — Sending to {}", name),
        Some(("chat:reinit", reinit_payload)),
    )
}

/// Open (or focus) the receive-chat window for one sender. `transfer_id`
/// is forwarded so the JS side can correlate live updates with a
/// specific in-flight transfer, but the WINDOW label is sender-scoped
/// — multiple incoming files from the same person reuse the same card.
#[tauri::command]
pub async fn show_receive_chat_window(
    app: AppHandle,
    sender_id: String,
    sender_name: String,
    sender_email: String,
    online: bool,
    file_name: String,
    file_size: u64,
    transfer_id: String,
) -> Result<(), String> {
    let label = format!("chat-receive-{}", sanitize_label(&sender_id));
    let size_str = file_size.to_string();
    let script = build_init_script("receive", &[
        ("senderId",   &sender_id),
        ("transferId", &transfer_id),
        ("name",       &sender_name),
        ("email",      &sender_email),
        ("online",     if online { "true" } else { "false" }),
        ("fileName",   &file_name),
        ("fileSize",   &size_str),
    ]);
    let reinit_payload = serde_json::json!({
        "mode": "receive",
        "senderId": sender_id,
        "transferId": transfer_id,
        "name": sender_name,
        "email": sender_email,
        "online": online,
        "fileName": file_name,
        "fileSize": file_size,
    });
    focus_or_create(
        &app, &label, &script,
        &format!("VORP — Receiving from {}", sender_name),
        Some(("chat:reinit", reinit_payload)),
    )
}

/// Trim a friend/sender id down to a Tauri-safe window label. Tauri
/// labels must be ASCII alphanumeric / dash / underscore.
fn sanitize_label(id: &str) -> String {
    let mut out = String::with_capacity(id.len());
    for c in id.chars() {
        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
            out.push(c);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        out.push_str("unknown");
    }
    out
}
