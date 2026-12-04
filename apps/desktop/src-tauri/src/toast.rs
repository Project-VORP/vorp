// Interactive Windows toast notifications with Accept / Decline action
// buttons for incoming file transfers.
//
// Flow:
//   1. JS calls show_incoming_file_toast when an incoming flow-request
//      arrives.
//   2. We build a Windows toast XML with a `<actions>` block whose
//      action buttons set `activationType="protocol"` and
//      `arguments="vorp://action/accept/<transferId>"` (and decline).
//   3. Windows dispatches the click to the registered URI scheme
//      handler — that's vorp-desktop.exe via tauri-plugin-deep-link.
//   4. tauri-plugin-single-instance routes the URL into the running
//      VORP, which parses the action and emits a Tauri event.
//   5. App.tsx listens for that event and fires the existing Accept
//      or Decline handler.
//
// AppUserModelID:
//   Windows uses the AUMID to associate a toast with the source app
//   (icon, sound, settings). Tauri's NSIS installer registers a Start
//   Menu shortcut with AUMID = the `identifier` from tauri.conf.json
//   ("com.vorp.app"). We hardcode the same string here so we don't
//   depend on runtime AUMID resolution. Dev builds (no Start Menu
//   shortcut) won't show toasts because Windows doesn't trust an
//   un-anchored AUMID — acceptable, matches the existing notification
//   plugin behaviour.
//
// Failure modes are non-fatal: if the WinRT call fails (wrong AUMID,
// missing image URL, malformed XML, no toast service), we log and
// return Err — the caller falls back to the in-app modal which is
// always visible anyway. The interactive toast is a UX upgrade, not
// the primary surface.

use windows::core::HSTRING;
use windows::Data::Xml::Dom::XmlDocument;
use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};

const AUMID: &str = "com.vorp.app";

/// XML-escape just enough to make a string safe inside a toast `<text>`
/// or attribute. Toast XML is parsed as XML, so a `&` or a `"` in a
/// filename would break the document and the toast silently fails to
/// render.
fn esc(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// Build the toast XML. Layout:
///   ┌──────────────────────────────────┐
///   │ (avatar)  sender wants to send   │
///   │           filename               │
///   ├──────────────────────────────────┤
///   │       [ Accept ]  [ Decline ]    │
///   └──────────────────────────────────┘
/// activationType="protocol" makes Windows hand the click to the
/// registered vorp:// scheme handler — our running app picks it up
/// via tauri-plugin-deep-link.
fn build_toast_xml(
    sender_name: &str,
    file_name: &str,
    transfer_id: &str,
    avatar_url: &str,
) -> String {
    let sender = esc(sender_name);
    let file = esc(file_name);
    let id = esc(transfer_id);
    let avatar = esc(avatar_url);
    format!(
        r#"<toast launch="vorp://action/open/{id}" activationType="protocol" duration="long" scenario="incomingCall">
  <visual>
    <binding template="ToastGeneric">
      <image placement="appLogoOverride" hint-crop="circle" src="{avatar}"/>
      <text>{sender} wants to send you a file</text>
      <text>{file}</text>
    </binding>
  </visual>
  <actions>
    <action content="Accept" arguments="vorp://action/accept/{id}" activationType="protocol"/>
    <action content="Decline" arguments="vorp://action/decline/{id}" activationType="protocol"/>
  </actions>
</toast>"#,
        sender = sender,
        file = file,
        id = id,
        avatar = avatar,
    )
}

fn send_toast_inner(xml: &str) -> Result<(), Box<dyn std::error::Error>> {
    let doc = XmlDocument::new()?;
    doc.LoadXml(&HSTRING::from(xml))?;
    let toast = ToastNotification::CreateToastNotification(&doc)?;
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(AUMID))?;
    notifier.Show(&toast)?;
    Ok(())
}

pub fn show_incoming_file_toast(
    sender_name: String,
    file_name: String,
    transfer_id: String,
    avatar_url: Option<String>,
) -> Result<(), String> {
    let avatar = avatar_url.unwrap_or_else(|| "https://projectvorp.com/logo-mark.png".to_string());
    // Remember the id BEFORE showing, so a click can never race ahead of it.
    issue(&transfer_id);
    let xml = build_toast_xml(&sender_name, &file_name, &transfer_id, &avatar);
    send_toast_inner(&xml).map_err(|e| format!("toast failed: {e}"))
}

/// How long a toast's buttons stay honored. Toasts linger in Action Center,
/// but a stale Accept for a transfer the sender gave up on is useless anyway.
const ISSUED_TTL: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// Transfer ids VORP showed a toast for, with when. vorp:// links are
/// reachable from any web page (a link or `location = "vorp://..."`), so an
/// action link is only honored if it matches a toast we issued ourselves.
fn issued() -> &'static std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>> {
    static M: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>> =
        std::sync::OnceLock::new();
    M.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

fn issue(transfer_id: &str) {
    if let Ok(mut m) = issued().lock() {
        m.retain(|_, at| at.elapsed() < ISSUED_TTL);
        // Bounded: a flood of incoming requests can't grow this forever.
        if m.len() >= 256 {
            if let Some(oldest) = m.iter().min_by_key(|(_, at)| **at).map(|(k, _)| k.clone()) {
                m.remove(&oldest);
            }
        }
        m.insert(transfer_id.to_string(), std::time::Instant::now());
    }
}

/// Should a parsed vorp://action/<verb>/<id> link be acted on? Only for a
/// toast we showed in the last ISSUED_TTL. Accept/decline consume the entry
/// (one click, one action); "open" (clicking the toast body) doesn't.
pub fn honor_action(verb: &str, transfer_id: &str) -> bool {
    let Ok(mut m) = issued().lock() else { return false };
    m.retain(|_, at| at.elapsed() < ISSUED_TTL);
    match verb {
        "accept" | "decline" => m.remove(transfer_id).is_some(),
        "open" => m.contains_key(transfer_id),
        _ => false,
    }
}

/// Parse a vorp://action/<verb>/<id> URL into (verb, id). Returns None
/// if the scheme doesn't match or the path is wrong shape — caller
/// should ignore (could be a stale URL from another app).
pub fn parse_action_url(url: &str) -> Option<(String, String)> {
    let rest = url.strip_prefix("vorp://action/")?;
    let mut parts = rest.splitn(2, '/');
    let verb = parts.next()?.to_string();
    let id = parts.next()?.to_string();
    // Trim a trailing slash or query string if the deep-link plugin
    // happens to append one.
    let id = id.trim_end_matches('/').split('?').next().unwrap_or("").to_string();
    if verb.is_empty() || id.is_empty() { return None; }
    Some((verb, id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_accept() {
        assert_eq!(parse_action_url("vorp://action/accept/abc-123"), Some(("accept".to_string(), "abc-123".to_string())));
    }

    #[test]
    fn parses_decline() {
        assert_eq!(parse_action_url("vorp://action/decline/xyz"), Some(("decline".to_string(), "xyz".to_string())));
    }

    #[test]
    fn rejects_wrong_scheme() {
        assert_eq!(parse_action_url("https://example.com/x"), None);
    }

    #[test]
    fn only_issued_actions_are_honored_once() {
        assert!(!honor_action("accept", "never-shown"));
        issue("t-1");
        assert!(honor_action("open", "t-1"));
        assert!(honor_action("accept", "t-1"));
        // One-shot: a replayed link does nothing.
        assert!(!honor_action("accept", "t-1"));
        assert!(!honor_action("decline", "t-1"));
        issue("t-2");
        assert!(!honor_action("delete-everything", "t-2"));
        assert!(honor_action("decline", "t-2"));
    }

    #[test]
    fn rejects_short_path() {
        assert_eq!(parse_action_url("vorp://action/accept"), None);
    }
}
