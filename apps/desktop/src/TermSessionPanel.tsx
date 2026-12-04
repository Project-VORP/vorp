// Controls for shared terminal sessions. The terminal itself is a real
// terminal window on each desktop; this is only the small control card:
// start, invite, who can type, end. Plus the popup when someone invites you.

import { useEffect, useState, useSyncExternalStore } from "react";
import {
  subscribeTerm, getTerm, startTermSession, inviteToTerm, joinTermSession, endTermSession,
  setCanType, reopenTermWindow, reopenWatcherWindow, pendingInvites,
  type TermDeps, type TermInvite,
} from "./terminalSession";

let openStartCb: (() => void) | null = null;
/** Open the "start a shared terminal" dialog from anywhere in the app. */
export function openTermStart() { openStartCb?.(); }

interface Props {
  deps: TermDeps;
  friends: { friendId: string; username: string }[];
  invite: TermInvite | null;
  onClearInvite(): void;
}

export function TermSessionPanel({ deps, friends, invite, onClearInvite }: Props) {
  const term = useSyncExternalStore(subscribeTerm, getTerm);
  const [starting, setStarting] = useState(false);
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [inviting, setInviting] = useState(false);
  // Letting a friend type is a big deal (Claude can run commands), so it
  // always goes through this confirm first. Taking it back is instant.
  const [confirmType, setConfirmType] = useState<{ id: string; name: string } | null>(null);
  const [, force] = useState(0);

  useEffect(() => { openStartCb = () => setStarting(true); return () => { openStartCb = null; }; }, []);
  // Pending invites live outside the store; refresh the card now and then.
  useEffect(() => {
    if (!term) return;
    const t = setInterval(() => force(n => n + 1), 2000);
    return () => clearInterval(t);
  }, [term]);

  const pickFolder = async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({ directory: true, multiple: false });
    if (typeof picked === "string") setFolder(picked);
  };

  const declineInvite = () => {
    if (invite) deps.ws()?.send(JSON.stringify({ type: "flow-decline", toUserId: invite.senderId, roomId: invite.roomId }));
    onClearInvite();
  };

  const isHost = term?.role === "host";
  const inRoom = new Set(term?.people.map(p => p.id) || []);
  const invitable = friends.filter(f => !inRoom.has(f.friendId));
  const waiting = term ? pendingInvites() : [];

  return (
    <>
      <style>{CSS}</style>

      {starting && (
        <div className="tsp-modal" onClick={() => !busy && setStarting(false)}>
          <div className="tsp-dialog" onClick={e => e.stopPropagation()}>
            <div className="tsp-title">Shared terminal</div>
            <p className="tsp-dim">
              Claude Code runs on this computer, in a normal terminal window. Friends you invite get the same terminal
              on their screen, live. They can watch, and you choose who can type.
            </p>
            <div className="tsp-label">Project folder</div>
            <div className="tsp-row">
              <div className="tsp-path">{folder || "No folder chosen"}</div>
              <button className="tsp-btn" onClick={pickFolder}>Choose…</button>
            </div>
            <p className="tsp-dim tsp-small">Needs Claude Code installed and signed in on this computer. Friends only need VORP.</p>
            <div className="tsp-actions">
              <button className="tsp-btn tsp-quiet" disabled={busy} onClick={() => setStarting(false)}>Cancel</button>
              <button className="tsp-btn tsp-primary" disabled={!folder || busy} onClick={async () => {
                setBusy(true);
                try { await startTermSession(deps, folder); } catch {}
                setBusy(false);
                setStarting(false);
              }}>{busy ? "Starting…" : "Start"}</button>
            </div>
          </div>
        </div>
      )}

      {confirmType && isHost && term?.people.some(p => p.id === confirmType.id) && (
        <div className="tsp-modal" onClick={() => setConfirmType(null)}>
          <div className="tsp-dialog" onClick={e => e.stopPropagation()}>
            <div className="tsp-title">Let {confirmType.name} type?</div>
            <p className="tsp-dim">
              {confirmType.name} will be able to run commands on your PC through Claude. They could open, change or
              delete your files, just like you can.
            </p>
            <p className="tsp-dim tsp-small">Only say yes for someone you trust. You can turn it off any time.</p>
            <div className="tsp-actions">
              <button className="tsp-btn tsp-quiet" autoFocus onClick={() => setConfirmType(null)}>Cancel</button>
              <button className="tsp-btn tsp-primary" onClick={() => {
                setCanType(confirmType.id, true);
                setConfirmType(null);
              }}>Let them type</button>
            </div>
          </div>
        </div>
      )}

      {invite && (term?.id !== invite.roomId) && (
        // Above the session card if one is open, so a new invite is never hidden.
        <div className="tsp-toast" style={term ? { bottom: 290 } : undefined}>
          <div className="tsp-title tsp-small-title">{invite.senderName} invited you to their terminal</div>
          <div className="tsp-dim tsp-small">{invite.title}. It opens in a terminal window on your screen.</div>
          <div className="tsp-actions">
            <button className="tsp-btn tsp-quiet" onClick={declineInvite}>Decline</button>
            <button className="tsp-btn tsp-primary" onClick={() => {
              const inv = invite; onClearInvite();
              joinTermSession(deps, inv).catch(() => {});
            }}>{term ? "Leave this one and join" : "Join"}</button>
          </div>
        </div>
      )}

      {term && (
        <div className="tsp-card">
          <div className="tsp-card-head">
            <div style={{ minWidth: 0 }}>
              <div className="tsp-title tsp-small-title tsp-ellipsis">{term.title}</div>
              <div className="tsp-dim tsp-small">
                {term.status === "connecting" && (isHost ? "Starting…" : "Connecting…")}
                {term.status === "running" && (isHost ? "Running on this computer" : term.canType ? "You can type" : "Watching")}
                {term.status === "ended" && "Session ended"}
                {term.status === "error" && (term.error || "Something went wrong")}
              </div>
            </div>
          </div>

          <div className="tsp-people">
            {term.people.map(p => (
              <div key={p.id} className="tsp-person">
                <span className="tsp-ellipsis">{p.name}{p.host ? " (host)" : ""}</span>
                {isHost && !p.host ? (
                  <label className="tsp-toggle" title="Let them type into Claude">
                    <input type="checkbox" checked={!!p.canType} onChange={e => {
                      if (e.target.checked) setConfirmType({ id: p.id, name: p.name });
                      else setCanType(p.id, false);
                    }} />
                    <span>Can type</span>
                  </label>
                ) : (
                  <span className="tsp-dim tsp-small">{p.host || p.canType ? "can type" : "watching"}</span>
                )}
              </div>
            ))}
            {waiting.map(n => (
              <div key={n} className="tsp-person"><span className="tsp-ellipsis tsp-dim">{n}</span><span className="tsp-dim tsp-small">invited</span></div>
            ))}
          </div>

          {isHost && term.notice && (
            <p className="tsp-dim tsp-small tsp-note">{term.notice}</p>
          )}

          {isHost && term.status === "running" && (
            <p className="tsp-dim tsp-small tsp-note">Anyone who can type can make Claude run commands on this computer.</p>
          )}

          <div className="tsp-actions" style={{ position: "relative" }}>
            {term.status === "running" && (
              <button className="tsp-btn" onClick={() => (isHost ? reopenTermWindow() : reopenWatcherWindow())}>Show window</button>
            )}
            {isHost && term.status === "running" && (
              <button className="tsp-btn" onClick={() => setInviting(v => !v)}>Invite</button>
            )}
            <button className="tsp-btn tsp-quiet" onClick={() => endTermSession()}>
              {term.status === "ended" || term.status === "error" ? "Close" : isHost ? "End" : "Leave"}
            </button>
            {inviting && (
              <div className="tsp-pop">
                {invitable.length === 0 && <div className="tsp-dim tsp-small">Everyone's already here.</div>}
                {invitable.map(f => (
                  <button key={f.friendId} className="tsp-pop-item" onClick={() => { inviteToTerm(deps, f.friendId, f.username); setInviting(false); }}>
                    {f.username}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}

const CSS = `
.tsp-modal { position: fixed; inset: 0; z-index: 1000; background: var(--overlay-60); display: flex; align-items: center; justify-content: center; }
.tsp-dialog { width: min(460px, 92vw); display: flex; flex-direction: column; gap: 12px; padding: 24px; background: #141416; border: 1px solid var(--glass-border); border-radius: 12px; color: var(--text); font-size: 13px; }
.tsp-title { font-size: 14px; font-weight: 600; }
.tsp-small-title { font-size: 13px; }
.tsp-dim { color: var(--text-dim); margin: 0; line-height: 1.55; }
.tsp-small { font-size: 11.5px; }
.tsp-label { font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--text-dim); margin-top: 4px; }
.tsp-row { display: flex; gap: 8px; align-items: center; }
.tsp-path { flex: 1; min-width: 0; padding: 7px 10px; border-radius: 7px; background: var(--input-bg); border: 1px solid var(--glass-border); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tsp-actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 4px; }
.tsp-btn { padding: 6px 12px; font-size: 12px; font-weight: 500; border-radius: 7px; cursor: pointer; background: var(--surface-06); color: var(--text); border: 1px solid var(--glass-border); font-family: inherit; white-space: nowrap; }
.tsp-btn:hover:not(:disabled) { background: var(--surface-10); }
.tsp-btn:disabled { opacity: .45; cursor: default; }
.tsp-primary { background: #f0f0f0; color: #111; border-color: transparent; }
.tsp-primary:hover:not(:disabled) { background: #fff; }
.tsp-quiet { background: transparent; }
.tsp-ellipsis { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tsp-toast, .tsp-card { position: fixed; right: 16px; bottom: 16px; z-index: 1000; width: 320px; padding: 18px; background: #141416; border: 1px solid var(--glass-border); border-radius: 12px; box-shadow: var(--shadow-lg); color: var(--text); font-size: 13px; display: flex; flex-direction: column; gap: 12px; }
.tsp-card-head { display: flex; justify-content: space-between; gap: 8px; }
.tsp-people { display: flex; flex-direction: column; gap: 2px; border-top: 1px solid var(--surface-06); padding-top: 8px; }
.tsp-person { display: flex; justify-content: space-between; align-items: center; gap: 10px; font-size: 12.5px; padding: 6px 0; }
.tsp-toggle { display: flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--text-muted); cursor: pointer; flex: none; }
.tsp-note { border-top: 1px solid var(--surface-06); padding-top: 8px; }
.tsp-pop { position: absolute; bottom: 36px; right: 0; width: 200px; max-height: 220px; overflow-y: auto; padding: 6px; background: #1a1a1d; border: 1px solid var(--glass-border); border-radius: 9px; display: flex; flex-direction: column; gap: 2px; }
.tsp-pop-item { text-align: left; padding: 6px 8px; border-radius: 6px; background: none; border: none; color: var(--text); cursor: pointer; font: inherit; font-size: 12.5px; }
.tsp-pop-item:hover { background: var(--surface-06); }
`;
