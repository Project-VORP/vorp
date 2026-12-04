import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ReceivePopup } from "./components/ReceivePopup";
import { initAnalytics, track } from "./analytics";
import "./styles.css";
import "./fluent.css";

// Desktop only: suppress the WebView2 right-click menu (Print / Save as /
// Inspect Element) and the swipe-navigation/overscroll rubber-band. Text
// fields keep their menu so paste still works; the app's own custom context
// menus (e.g. on contacts) call preventDefault themselves and are unaffected.
// Not applied in a browser so dev tooling stays available there.
if ("__TAURI_INTERNALS__" in window) {
  window.addEventListener("contextmenu", (e) => {
    const t = e.target as HTMLElement | null;
    const tag = t?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || t?.isContentEditable) return;
    e.preventDefault();
  });
  document.documentElement.style.overscrollBehavior = "none";
}

// Dedicated Tauri popup for incoming transfers — rendered in its own window.
const isPopupReceive = window.location.pathname === "/popup-receive";

// Analytics — skip for the popup sub-window (it's not a user session)
if (!isPopupReceive) {
  initAnalytics();
  track("app_launched", { path: window.location.pathname });
}

// The boot splash in app.html is only relevant to the main app.
if (isPopupReceive) {
  const boot = document.getElementById("vorp-boot");
  if (boot) boot.remove();
  document.body.style.background = "transparent";
}

// Root error boundary. Before this, any render crash — including React's
// "Maximum update depth exceeded" thrown on a runaway state loop — took the
// whole window to a white freeze with no error and no way out. Now the user
// gets a recoverable screen, and the exact error + component stack are shown,
// so a hard-to-reproduce freeze (e.g. on opening a specific screen) can be
// captured instead of guessed at.
class RootErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null; stack: string }
> {
  state = { error: null as Error | null, stack: "" };
  static getDerivedStateFromError(error: Error) { return { error, stack: "" }; }
  componentDidCatch(error: Error, info: React.ErrorInfo) {
    this.setState({ stack: info.componentStack || "" });
    console.error("[vorp] render crash:", error, info.componentStack);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div style={{
        position: "fixed", inset: 0, background: "#161618", color: "#eee",
        display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
        gap: 14, padding: 32, textAlign: "center",
        fontFamily: "'Segoe UI Variable', 'Segoe UI', system-ui, sans-serif",
      }}>
        <div style={{ fontSize: 18, fontWeight: 700 }}>VORP hit a snag on that screen.</div>
        <div style={{ fontSize: 13, color: "rgba(255,255,255,0.6)", maxWidth: 520, lineHeight: 1.5 }}>
          Your files are safe. Reload to get back in — and if this keeps happening, copy the details below and send them over.
        </div>
        <button
          onClick={() => window.location.reload()}
          style={{ background: "#fff", color: "#000", border: "none", borderRadius: 8, padding: "10px 22px", fontWeight: 700, cursor: "pointer" }}
        >Reload VORP</button>
        <pre style={{
          maxWidth: 620, maxHeight: 200, overflow: "auto", textAlign: "left", whiteSpace: "pre-wrap",
          fontSize: 11, color: "rgba(255,255,255,0.5)", background: "rgba(255,255,255,0.03)",
          border: "1px solid rgba(255,255,255,0.08)", borderRadius: 8, padding: 12, margin: 0,
        }}>{String(this.state.error?.message || this.state.error)}{this.state.stack ? "\n" + this.state.stack : ""}</pre>
      </div>
    );
  }
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <RootErrorBoundary>
      {isPopupReceive ? <ReceivePopup /> : <App />}
    </RootErrorBoundary>
  </React.StrictMode>
);
