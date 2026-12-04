import { useEffect, useState } from "react";

type Phase = "connecting" | "transferring" | "done" | "error";

const IS_TAURI = typeof window !== "undefined" && !!(window as any).__TAURI_INTERNALS__;

function formatSize(bytes: number): string {
  if (!bytes) return "";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(i === 0 ? 0 : 1)} ${sizes[i]}`;
}

export function ReceivePopup() {
  const params = new URLSearchParams(window.location.search);
  const initSender = params.get("sender") || "Someone";
  const initFile = params.get("name") || "";
  const initSize = Number(params.get("size") || 0);

  const [sender, setSender] = useState(initSender);
  const [fileName, setFileName] = useState(initFile);
  const [fileSize, setFileSize] = useState(initSize);
  const [phase, setPhase] = useState<Phase>("connecting");
  const [progress, setProgress] = useState(0);

  useEffect(() => {
    if (!IS_TAURI) return;
    let unlisteners: Array<() => void> = [];
    import("@tauri-apps/api/event").then(({ listen }) => {
      listen<{ sender?: string; fileName?: string; fileSize?: number }>("popup:meta", (e) => {
        if (e.payload.sender) setSender(e.payload.sender);
        if (e.payload.fileName) setFileName(e.payload.fileName);
        if (typeof e.payload.fileSize === "number") setFileSize(e.payload.fileSize);
      }).then(u => unlisteners.push(u));

      listen<{ phase: Phase; progress?: number }>("popup:progress", (e) => {
        setPhase(e.payload.phase);
        if (typeof e.payload.progress === "number") setProgress(e.payload.progress);
      }).then(u => unlisteners.push(u));

      listen("popup:close", () => {
        import("@tauri-apps/api/webviewWindow").then(({ getCurrentWebviewWindow }) => {
          getCurrentWebviewWindow().close().catch(() => {});
        });
      }).then(u => unlisteners.push(u));
    });
    return () => { unlisteners.forEach(u => u()); };
  }, []);

  // Auto-close 5s after done
  useEffect(() => {
    if (phase !== "done") return;
    const t = setTimeout(() => {
      if (!IS_TAURI) return;
      import("@tauri-apps/api/webviewWindow").then(({ getCurrentWebviewWindow }) => {
        getCurrentWebviewWindow().close().catch(() => {});
      });
    }, 5000);
    return () => clearTimeout(t);
  }, [phase]);

  const handleClick = () => {
    if (!IS_TAURI) return;
    import("@tauri-apps/api/event").then(({ emit }) => {
      emit("popup:focus-main");
    });
  };

  const handleDismiss = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!IS_TAURI) return;
    import("@tauri-apps/api/webviewWindow").then(({ getCurrentWebviewWindow }) => {
      getCurrentWebviewWindow().close().catch(() => {});
    });
  };

  const statusText =
    phase === "connecting" ? "Connecting…" :
    phase === "transferring" ? `${progress}%` :
    phase === "done" ? "Complete" :
    "Failed";

  const initial = sender.charAt(0).toUpperCase();

  return (
    <div
      onClick={handleClick}
      style={{
        position: "fixed",
        inset: 0,
        background: "#0a0a0a",
        border: "1px solid rgba(255,255,255,0.08)",
        borderRadius: 12,
        overflow: "hidden",
        color: "#fff",
        fontFamily: "'Segoe UI Variable', 'Segoe UI', -apple-system, sans-serif",
        padding: "14px 16px",
        display: "flex",
        flexDirection: "column",
        gap: 10,
        cursor: "pointer",
        userSelect: "none",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <div
          style={{
            width: 36, height: 36, borderRadius: "50%",
            background: "rgba(255,255,255,0.06)",
            display: "flex", alignItems: "center", justifyContent: "center",
            fontSize: 14, fontWeight: 600,
            flexShrink: 0,
            boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.04)",
          }}
        >{initial}</div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {sender}
          </div>
          <div style={{ fontSize: 11, color: "rgba(255,255,255,0.5)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {fileName}{fileSize ? ` · ${formatSize(fileSize)}` : ""}
          </div>
        </div>
        <button
          onClick={handleDismiss}
          style={{
            background: "transparent", border: "none", cursor: "pointer",
            color: "rgba(255,255,255,0.55)", padding: 4, display: "flex",
            alignItems: "center", justifyContent: "center", borderRadius: 4,
          }}
          aria-label="Dismiss"
          title="Dismiss"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
            <path d="M18 6L6 18M6 6L18 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
          </svg>
        </button>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <div style={{ flex: 1, height: 4, background: "rgba(255,255,255,0.06)", borderRadius: 2, overflow: "hidden" }}>
          <div
            style={{
              height: "100%",
              width: phase === "done" ? "100%" : `${progress}%`,
              background: phase === "error" ? "#ff6b6b" : "#fff",
              transition: "width 0.2s",
            }}
          />
        </div>
        <div style={{ fontSize: 11, color: "rgba(255,255,255,0.7)", minWidth: 56, textAlign: "right" }}>
          {statusText}
        </div>
      </div>
    </div>
  );
}

export default ReceivePopup;
