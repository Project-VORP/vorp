// Workspaces: a few friends, a shared set of files, and one AI thread that
// everyone sees. The AI (VORP AI) reads the files added here.
//
// Files still move peer to peer: adding a file sends it to every member over
// the normal VORP transfer. The server keeps the file list and the thread.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

type ApiFn = (path: string, opts?: RequestInit) => Promise<Response>;

export interface WsFile {
  fileId: string; name: string; size: number; mime: string;
  fromId: string; fromName: string; at: number; aiReadable: boolean;
  /** Why the AI can't read it, when the server knows. */
  aiNote?: string;
}
export interface Workspace {
  workspaceId: string; name: string; ownerId: string;
  members: { userId: string; username: string }[];
  files: WsFile[]; createdAt: number; updatedAt: number;
  answering: { byName: string; since: number } | null;
  memberCount?: number;
  /** null when the server doesn't know it yet (older workspaces, list view). */
  fileCount?: number | null;
  /** True for a list summary whose files haven't been loaded yet. */
  partial?: boolean;
}
interface WsMessage {
  id: string; role: "user" | "ai" | "event"; authorId: string; authorName: string;
  text: string; at: number; sources?: string[]; created?: string[];
  pending?: boolean; failed?: boolean;
}
interface Usage { left: number; pct: number; resets: number; available: boolean }

export interface WorkspaceActions {
  pickFile(): Promise<string | null>;
  fileSize(path: string): Promise<number>;
  readBytes(path: string): Promise<Uint8Array>;
  saveText(name: string, content: string): Promise<string>;
  openPath(path: string): Promise<void>;
  /** Sends a local file to a friend over VORP. Resolves to a short status. */
  sendPath(friendId: string, path: string): Promise<string>;
  receiveFolder(): Promise<string>;
}

interface Props {
  open: boolean;
  onClose(): void;
  api: ApiFn;
  me: { userId: string; username: string };
  friends: { friendId: string; username: string }[];
  actions: WorkspaceActions;
}

// Same limits as the server (MAX_AI_FILE_BYTES / AI_LIMITS in
// apps/api/src/routes/workspaces.ts). Bigger files are still added and sent
// to everyone; we just don't upload a copy for the AI.
const AI_MAX_BYTES = 10 * 1024 * 1024;
const TEXT_EXT = new Set("txt md markdown csv tsv json xml html htm css js jsx ts tsx py java c h cpp hpp cs go rs rb php swift kt sql yaml yml toml ini cfg log env srt vtt tex rtf".split(" "));
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
/** Largest AI copy for this file name, or 0 when the AI can't read the type. */
const aiLimit = (name: string) => {
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (ext === "pdf") return AI_MAX_BYTES;
  if (IMAGE_EXT.has(ext)) return 5 * 1024 * 1024;
  if (TEXT_EXT.has(ext)) return 500 * 1024;
  return 0;
};
const fmtLimit = (n: number) => (n >= 1024 * 1024 ? `${Math.round(n / (1024 * 1024))} MB` : `${Math.round(n / 1024)} KB`);

const PATHS_KEY = "vorp.ws.paths";
function loadPaths(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem(PATHS_KEY) || "{}"); } catch { return {}; }
}
function rememberPath(fileId: string, path: string) {
  const p = loadPaths(); p[fileId] = path;
  try { localStorage.setItem(PATHS_KEY, JSON.stringify(p)); } catch {}
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fmtSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}
function fmtTime(ms: number) {
  const d = new Date(ms);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "short", day: "numeric" });
}

async function readJson(r: Response): Promise<any> {
  try { return await r.json(); } catch { return {}; }
}

// ─── Small markdown renderer (headings, lists, tables, code, bold) ──────────

function inline(text: string, key: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0; let m: RegExpExecArray | null; let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    out.push(t.startsWith("`")
      ? <code key={`${key}-${i++}`} className="wsp-code">{t.slice(1, -1)}</code>
      : <strong key={`${key}-${i++}`}>{t.slice(2, -2)}</strong>);
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function Markdown({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);
  const blocks: React.ReactNode[] = [];
  let i = 0; let k = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("```")) {
      const body: string[] = []; i++;
      while (i < lines.length && !lines[i].startsWith("```")) body.push(lines[i++]);
      i++;
      blocks.push(<pre key={k++} className="wsp-pre">{body.join("\n")}</pre>);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        const cells = lines[i].trim().slice(1, -1).split("|").map(c => c.trim());
        if (!cells.every(c => /^:?-{2,}:?$/.test(c))) rows.push(cells);
        i++;
      }
      blocks.push(
        <table key={k++} className="wsp-table"><tbody>
          {rows.map((r, ri) => <tr key={ri}>{r.map((c, ci) => ri === 0
            ? <th key={ci}>{inline(c, `t${k}${ri}${ci}`)}</th>
            : <td key={ci}>{inline(c, `t${k}${ri}${ci}`)}</td>)}</tr>)}
        </tbody></table>);
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*]|\d+\.)\s+/, ""));
      const kids = items.map((it, ii) => <li key={ii}>{inline(it, `l${k}${ii}`)}</li>);
      blocks.push(ordered ? <ol key={k++} className="wsp-list">{kids}</ol> : <ul key={k++} className="wsp-list">{kids}</ul>);
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) { blocks.push(<div key={k++} className="wsp-h">{inline(h[2], `h${k}`)}</div>); i++; continue; }
    if (!line.trim()) { i++; continue; }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(```|#{1,4}\s|\s*([-*]|\d+\.)\s+|\s*\|)/.test(lines[i])) para.push(lines[i++]);
    // A line like "| not a table" matches none of the blocks above but stops
    // the paragraph loop too. Take it as plain text so we always move forward.
    if (!para.length) para.push(lines[i++]);
    blocks.push(<p key={k++} className="wsp-p">{inline(para.join("\n"), `p${k}`)}</p>);
  }
  return <>{blocks}</>;
}

// ─── Panel ──────────────────────────────────────────────────────────────────


// Mirrors SAFE_OPEN_EXTS in src-tauri/src/lib.rs (open_path): only plain
// media and documents open directly; anything else is shown in its folder.
// The Rust side is what enforces it; this only picks the right label.
const OPENS_DIRECTLY = new Set([
  "jpg", "jpeg", "png", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif", "avif",
  "mp4", "m4v", "mov", "avi", "mkv", "webm", "wmv", "mpg", "mpeg", "3gp",
  "mp3", "wav", "flac", "aac", "m4a", "ogg", "opus", "wma", "aif", "aiff",
  "pdf", "txt", "md", "csv", "json", "log", "docx", "xlsx", "pptx", "odt", "ods", "odp",
]);
function opensDirectly(name: string): boolean {
  const n = name.replace(/[. ]+$/, "").toLowerCase();
  const i = n.lastIndexOf(".");
  return i >= 0 && OPENS_DIRECTLY.has(n.slice(i + 1));
}

export function WorkspacePanel({ open, onClose, api, me, friends, actions }: Props) {
  const [list, setList] = useState<Workspace[] | null>(null);
  const [selId, setSelId] = useState<string | null>(null);
  const [messages, setMessages] = useState<WsMessage[]>([]);
  const [input, setInput] = useState("");
  // Which workspace a question is in flight for (null = none). One at a time,
  // same as the server allows.
  const [askingId, setAskingId] = useState<string | null>(null);
  const askingRef = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [creating, setCreating] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [busyFile, setBusyFile] = useState<string | null>(null);
  const [paths, setPaths] = useState<Record<string, string>>(loadPaths);
  const lastAtRef = useRef(0);
  const threadRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const selIdRef = useRef<string | null>(null);
  selIdRef.current = selId;
  const asking = askingId !== null;
  const askingHere = askingId !== null && askingId === selId;

  // The app window is small (720x500). Give workspaces room while open,
  // then put the window back the way it was: same logical size and place,
  // same resizable setting, and only on a monitor that's still there.
  useEffect(() => {
    if (!open) return;
    let restore: (() => Promise<void>) | null = null;
    let closed = false;
    (async () => {
      try {
        const { getCurrentWindow, availableMonitors, LogicalSize, LogicalPosition } = await import("@tauri-apps/api/window");
        const win = getCurrentWindow();
        if (await win.isMaximized()) return;
        const [size, pos, sf, wasResizable] = await Promise.all([win.outerSize(), win.outerPosition(), win.scaleFactor(), win.isResizable()]);
        if (closed) return;
        const lsize = size.toLogical(sf);
        const lpos = pos.toLogical(sf);
        const back = async () => {
          // Still on a visible monitor? (One may have been unplugged.)
          let visible = true;
          try {
            const mons = await availableMonitors();
            if (mons.length) {
              const cx = pos.x + size.width / 2, cy = pos.y + Math.min(40, size.height / 2);
              visible = mons.some(m => cx >= m.position.x && cx < m.position.x + m.size.width && cy >= m.position.y && cy < m.position.y + m.size.height);
            }
          } catch { /* can't tell; assume it is */ }
          // Position before size, so the resize happens on the right monitor
          // (and at its scale).
          if (visible) await win.setPosition(new LogicalPosition(lpos.x, lpos.y));
          await win.setSize(new LogicalSize(lsize.width, lsize.height));
          if (!visible) await win.center();
          await win.setResizable(wasResizable);
        };
        restore = back;
        const w = Math.min(1120, Math.max(720, window.screen.availWidth - 80));
        const h = Math.min(740, Math.max(500, window.screen.availHeight - 80));
        await win.setResizable(true);
        await win.setSize(new LogicalSize(w, h));
        await win.center();
        // Closed while we were resizing: the cleanup already ran (maybe
        // mid-resize), so put the window back now.
        if (closed) await back();
      } catch (e) { console.warn("[workspaces] resize failed", e); }
    })();
    return () => { closed = true; void restore?.(); };
  }, [open]);

  useEffect(() => { setConfirmLeave(false); setInviting(false); }, [selId]);

  const ws = useMemo(() => list?.find(w => w.workspaceId === selId) || null, [list, selId]);
  const others = useMemo(() => (ws?.members || []).filter(m => m.userId !== me.userId), [ws, me.userId]);

  const upsert = useCallback((w: Workspace) => {
    setList(prev => {
      // A slow poll can come back after a newer answer (e.g. from adding a
      // file); don't let the older copy roll the workspace back.
      const cur = (prev || []).find(x => x.workspaceId === w.workspaceId);
      if (cur && cur.updatedAt > w.updatedAt) return prev;
      const rest = (prev || []).filter(x => x.workspaceId !== w.workspaceId);
      return [w, ...rest].sort((a, b) => b.updatedAt - a.updatedAt);
    });
  }, []);

  // The list is a light summary (no file lists). Keep the files we already
  // have; the selected workspace's poll fills in the rest.
  const loadList = useCallback(async () => {
    const r = await api("/workspaces?summary=1");
    if (!r.ok) return;
    const j = await readJson(r);
    const got: Workspace[] = j.workspaces || [];
    setList(prev => got.map(s => {
      if (!j.summary) return s;
      const cur = (prev || []).find(x => x.workspaceId === s.workspaceId);
      if (cur && !cur.partial) {
        return cur.updatedAt > s.updatedAt ? cur : { ...cur, name: s.name, ownerId: s.ownerId, members: s.members || cur.members, memberCount: s.memberCount, fileCount: s.fileCount ?? cur.files.length, answering: s.answering, updatedAt: s.updatedAt };
      }
      return { ...s, members: s.members || [], files: cur?.files || [], partial: true };
    }).sort((a, b) => b.updatedAt - a.updatedAt));
    setSelId(prev => prev && got.some(w => w.workspaceId === prev) ? prev : got[0]?.workspaceId || null);
  }, [api]);

  const loadUsage = useCallback(async () => {
    const r = await api("/workspaces/usage");
    if (r.ok) setUsage(await readJson(r));
  }, [api]);

  useEffect(() => {
    if (!open) return;
    loadList(); loadUsage();
    // Paused while the window is hidden; caught up when it's shown again.
    const t = setInterval(() => { if (!document.hidden) loadList(); }, 20_000);
    const onVis = () => { if (!document.hidden) loadList(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", onVis); };
  }, [open, loadList, loadUsage]);

  // Poll pacing: fast (3 s) while something is happening, slowing to 30 s
  // when the thread has been quiet, paused while the window is hidden.
  // kickRef() goes fast again right away (focus, asking, new messages).
  const activeAtRef = useRef(Date.now());
  const kickRef = useRef<() => void>(() => {});

  // Thread: full load on switch, then poll for anything new. The poll sends
  // the workspace version it has (?v=) so an unchanged workspace isn't sent
  // again.
  useEffect(() => {
    if (!open || !selId) { setMessages([]); return; }
    let stop = false;
    let busy = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ver = 0; // updatedAt of the last full workspace we got for this id
    const id = selId;
    lastAtRef.current = 0;
    setMessages([]);
    stickRef.current = true;
    activeAtRef.current = Date.now();
    const delay = () => {
      const quiet = Date.now() - activeAtRef.current;
      if (askingRef.current || quiet < 60_000) return 3000;
      if (quiet < 5 * 60_000) return 10_000;
      return 30_000;
    };
    const schedule = (ms = delay()) => {
      if (stop) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(tick, ms);
    };
    const tick = async () => {
      timer = null;
      if (stop) return;
      if (document.hidden) return; // resumed by visibilitychange
      if (busy) { schedule(); return; } // a slow request is still out; don't pile up
      busy = true;
      try {
        // Look back a little: a message saved by a slower request can carry
        // an older time than one we've already seen. Dedupe by id below.
        const since = lastAtRef.current ? Math.max(1, lastAtRef.current - 30_000) : 0;
        const r = await api(`/workspaces/${id}?since=${since}${ver ? `&v=${ver}` : ""}`);
        if (stop) return;
        if (r.status === 404) {
          // Deleted, or we were removed. Drop it instead of polling forever.
          setList(prev => (prev || []).filter(w => w.workspaceId !== id));
          setSelId(prev => prev === id ? null : prev);
          flash("That workspace isn't available any more.");
          stop = true;
          return;
        }
        if (!r.ok) return;
        const j = await readJson(r);
        if (stop) return;
        if (j.workspace) {
          ver = j.workspace.updatedAt;
          upsert({ ...j.workspace, partial: false });
        } else if (j.unchanged) {
          const answering = j.answering ?? null;
          setList(prev => (prev || []).map(w => w.workspaceId === id && JSON.stringify(w.answering) !== JSON.stringify(answering) ? { ...w, answering } : w));
        }
        if (j.answering || j.workspace?.answering) activeAtRef.current = Date.now();
        const fresh: WsMessage[] = j.messages || [];
        if (fresh.length) {
          const newest = Math.max(...fresh.map(m => m.at));
          if (newest > lastAtRef.current) activeAtRef.current = Date.now();
          lastAtRef.current = Math.max(lastAtRef.current, newest);
          setMessages(prev => {
            const seen = new Set(prev.map(m => m.id));
            // Drop a pending question only once its saved copy has arrived.
            const kept = prev.filter(m => !m.pending || !fresh.some(f => f.role === "user" && f.authorId === m.authorId && f.text === m.text));
            const add = fresh.filter(m => !seen.has(m.id));
            if (!add.length && kept.length === prev.length) return prev;
            return [...kept, ...add].sort((a, b) => a.at - b.at);
          });
        }
      } catch { /* offline for a moment; try again next tick */ }
      finally { busy = false; schedule(); }
    };
    const kick = () => { activeAtRef.current = Date.now(); schedule(0); };
    kickRef.current = kick;
    const onVis = () => { if (!document.hidden) kick(); };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", kick);
    tick();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
      kickRef.current = () => {};
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", kick);
    };
  }, [open, selId, api, upsert]);

  useEffect(() => {
    const el = threadRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, ws?.answering, asking]);

  const flash = (msg: string) => { setNotice(msg); setTimeout(() => setNotice(n => n === msg ? null : n), 6000); };

  const sendToOthers = useCallback(async (path: string, label: string) => {
    if (!others.length) return;
    const results = await Promise.allSettled(others.map(o => actions.sendPath(o.userId, path)));
    const failed = results.filter(r => r.status === "rejected").length;
    if (failed) flash(`Couldn't send ${label} to ${failed} ${failed === 1 ? "person" : "people"}. They can ask you to add it again.`);
  }, [others, actions]);

  // ─── Actions ─────────────────────────────────────────────────────────────

  const addFile = async () => {
    if (!ws) return;
    const path = await actions.pickFile();
    if (!path) return;
    const name = path.split(/[/\\]/).pop() || "file";
    setBusyFile(name);
    try {
      const size = await actions.fileSize(path);
      const body: Record<string, unknown> = { name, size };
      const limit = aiLimit(name);
      if (limit && size <= limit) body.data = toBase64(await actions.readBytes(path));
      const r = await api(`/workspaces/${ws.workspaceId}/files`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = await readJson(r);
      if (!r.ok) { flash(j.error || "Couldn't add the file"); return; }
      rememberPath(j.fileId, path); setPaths(loadPaths());
      upsert(j.workspace);
      if (!j.aiReadable) {
        const why = j.aiNote || (!limit ? "this file type isn't supported yet" : size > limit ? `over ${fmtLimit(limit)}` : "it couldn't be copied for the AI");
        flash(`${name} was added. VORP AI can't read it (${why}).`);
      }
      void sendToOthers(path, name);
    } catch (e) {
      flash(`Couldn't add ${name}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusyFile(null);
    }
  };

  const removeFile = async (f: WsFile) => {
    if (!ws) return;
    const r = await api(`/workspaces/${ws.workspaceId}/files/${f.fileId}`, { method: "DELETE" });
    const j = await readJson(r);
    if (r.ok) upsert(j.workspace); else flash(j.error || "Couldn't remove it");
  };

  const openFile = async (f: WsFile) => {
    let p = paths[f.fileId];
    if (!p) {
      try { p = `${(await actions.receiveFolder()).replace(/[/\\]$/, "")}\\${f.name}`; } catch {}
    }
    if (p) {
      try { await actions.fileSize(p); await actions.openPath(p); return; } catch {}
    }
    flash(`${f.name} isn't on this computer yet. It arrives when ${f.fromName === "VORP AI" ? "the person who asked" : f.fromName} is online.`);
  };

  const ask = async () => {
    const text = input.trim();
    // The ref catches a second Enter that lands before React re-renders.
    if (!ws || !text || askingRef.current) return;
    const wsId = ws.workspaceId;
    askingRef.current = true;
    activeAtRef.current = Date.now();
    setInput("");
    setAskingId(wsId);
    stickRef.current = true;
    const temp: WsMessage = { id: `pending-${Date.now()}`, role: "user", authorId: me.userId, authorName: me.username, text, at: Date.now(), pending: true };
    setMessages(prev => [...prev, temp]);
    // If they switched to another workspace while waiting, its thread is on
    // screen now: leave it alone.
    const stillHere = () => selIdRef.current === wsId;
    try {
      let r: Response;
      try {
        r = await api(`/workspaces/${wsId}/ask`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
      } catch (e) {
        if (stillHere()) setMessages(prev => prev.map(m => m.id === temp.id ? { ...m, pending: false, failed: true } : m));
        flash("Couldn't reach VORP AI. Check your connection and try again.");
        return;
      }
      const j = await readJson(r);
      if (!r.ok) {
        if (stillHere()) setMessages(prev => prev.map(m => m.id === temp.id ? { ...m, pending: false, failed: true } : m));
        if (j.usage) setUsage(u => ({ ...(u || { available: true }), ...j.usage }));
        flash(j.error || "VORP AI couldn't answer right now.");
        return;
      }
      if (j.usage) setUsage(u => ({ ...(u || { available: true }), ...j.usage }));
      const got: WsMessage[] = j.messages || [];
      if (stillHere()) {
        if (got.length) lastAtRef.current = Math.max(lastAtRef.current, ...got.map(m => m.at));
        setMessages(prev => {
          const seen = new Set(prev.map(m => m.id));
          return [...prev.filter(m => m.id !== temp.id), ...got.filter(m => !seen.has(m.id))].sort((a, b) => a.at - b.at);
        });
      }
      if (j.workspace) upsert(j.workspace);
      // Files the AI made: save here, then send to everyone else.
      const made: { name: string; content: string }[] = j.created || [];
      const aiFiles: WsFile[] = (j.workspace?.files || []).filter((f: WsFile) => f.fromId === "vorp-ai");
      const used = new Set<string>();
      for (const c of made) {
        try {
          const saved = await actions.saveText(c.name, c.content);
          // Two made files can share a name; give each its own entry.
          const match = aiFiles.slice(-made.length).find(f => f.name === c.name && !used.has(f.fileId))
            || [...aiFiles].reverse().find(f => f.name === c.name && !used.has(f.fileId));
          if (match) { used.add(match.fileId); rememberPath(match.fileId, saved); }
          void sendToOthers(saved, c.name);
        } catch (e) {
          flash(`Couldn't save ${c.name}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (made.length) setPaths(loadPaths());
    } finally {
      askingRef.current = false;
      setAskingId(null);
      kickRef.current();
    }
  };

  const leaveOrDelete = async () => {
    if (!ws) return;
    // Deleting wipes the files list and the whole thread for everyone, so
    // the first click only asks; the second click does it.
    if (!confirmLeave) {
      setConfirmLeave(true);
      setTimeout(() => setConfirmLeave(false), 5000);
      return;
    }
    setConfirmLeave(false);
    const id = ws.workspaceId;
    const owner = ws.ownerId === me.userId;
    try {
      const r = owner
        ? await api(`/workspaces/${id}`, { method: "DELETE" })
        : await api(`/workspaces/${id}/members/${me.userId}`, { method: "DELETE" });
      if (!r.ok) { flash((await readJson(r)).error || "That didn't work"); return; }
    } catch {
      flash("That didn't work. Check your connection and try again.");
      return;
    }
    setList(prev => (prev || []).filter(w => w.workspaceId !== id));
    setSelId(prev => prev === id ? null : prev);
    loadList();
  };

  if (!open) return null;

  const left = usage && typeof usage.left === "number" ? usage.left : null;
  const answering = ws?.answering && !askingHere ? ws.answering : null;

  return (
    <div className="wsp-root">
      <style>{CSS}</style>

      {/* Workspace list */}
      <aside className="wsp-nav">
        <div className="wsp-nav-head">
          <span className="wsp-label">Workspaces</span>
          <button className="wsp-icon" title="Close" onClick={onClose}>✕</button>
        </div>
        <div className="wsp-nav-list">
          {list === null && <div className="wsp-dim wsp-pad">Loading…</div>}
          {list?.map(w => (
            <button key={w.workspaceId} className={`wsp-nav-item${w.workspaceId === selId ? " is-on" : ""}`} onClick={() => setSelId(w.workspaceId)}>
              <span className="wsp-nav-name">{w.name}</span>
              <span className="wsp-nav-sub">{(() => {
                const people = w.memberCount ?? w.members.length;
                const files = w.partial ? w.fileCount : w.files.length;
                return `${people} ${people === 1 ? "person" : "people"}${typeof files === "number" ? ` · ${files} ${files === 1 ? "file" : "files"}` : ""}`;
              })()}</span>
            </button>
          ))}
        </div>
        <button className="wsp-btn wsp-btn-wide" onClick={() => setCreating(true)}>New workspace</button>
      </aside>

      {!ws ? (
        <section className="wsp-empty">
          <div className="wsp-empty-card">
            <div className="wsp-empty-title">Work on files together, with AI</div>
            <p className="wsp-dim">Make a workspace with a few friends. Add files and they go to everyone. Then ask VORP AI anything about them: what changed, what's missing, pull the numbers into a table. Everyone sees the same answers.</p>
            <button className="wsp-btn wsp-btn-primary" onClick={() => setCreating(true)}>New workspace</button>
          </div>
        </section>
      ) : (
        <>
          {/* Files */}
          <section className="wsp-files">
            <div className="wsp-col-head">
              <span className="wsp-label">Files</span>
              <span className="wsp-dim wsp-small">{ws.files.length}</span>
            </div>
            <div className="wsp-file-list">
              {ws.files.length === 0 && <div className="wsp-dim wsp-pad wsp-small">No files yet. Add one and it goes to everyone here.</div>}
              {[...ws.files].reverse().map(f => (
                <div key={f.fileId} className="wsp-file" onClick={() => openFile(f)} title={opensDirectly(f.name) ? `Open ${f.name}` : `Show ${f.name} in its folder`}>
                  <div className="wsp-file-name">{f.name}</div>
                  <div className="wsp-file-meta">
                    {fmtSize(f.size)} · {f.fromName}{!f.aiReadable && <span className="wsp-tag" title={f.aiNote ? `VORP AI can't read it: ${f.aiNote}` : undefined}>AI can't read</span>}
                  </div>
                  {(f.fromId === me.userId || ws.ownerId === me.userId || (f.fromId === "vorp-ai" && ws.ownerId === me.userId)) && (
                    <button className="wsp-file-x" title="Remove from workspace" onClick={e => { e.stopPropagation(); removeFile(f); }}>✕</button>
                  )}
                </div>
              ))}
            </div>
            <button className="wsp-btn wsp-btn-wide" disabled={!!busyFile} onClick={addFile}>
              {busyFile ? `Adding ${busyFile}…` : "Add file"}
            </button>
          </section>

          {/* Thread */}
          <section className="wsp-thread">
            <div className="wsp-thread-head">
              <div style={{ minWidth: 0 }}>
                <div className="wsp-title">{ws.name}</div>
                <div className="wsp-dim wsp-small wsp-ellipsis">{ws.members.map(m => m.userId === me.userId ? "You" : m.username).join(", ")}</div>
              </div>
              <div style={{ display: "flex", gap: 6, position: "relative" }}>
                {ws.ownerId === me.userId && (
                  <button className="wsp-btn" onClick={() => setInviting(v => !v)}>Add people</button>
                )}
                <button className="wsp-btn wsp-btn-quiet" onClick={leaveOrDelete}>
                  {ws.ownerId === me.userId
                    ? (confirmLeave ? "Delete for everyone?" : "Delete")
                    : (confirmLeave ? "Sure you want to leave?" : "Leave")}
                </button>
                {inviting && (
                  <InvitePopover
                    friends={friends.filter(f => !ws.members.some(m => m.userId === f.friendId))}
                    onClose={() => setInviting(false)}
                    onAdd={async ids => {
                      const r = await api(`/workspaces/${ws.workspaceId}/members`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userIds: ids }) });
                      const j = await readJson(r);
                      if (r.ok) upsert(j.workspace); else flash(j.error || "Couldn't add them");
                      setInviting(false);
                    }}
                  />
                )}
              </div>
            </div>

            <div className="wsp-msgs" ref={threadRef} onScroll={e => {
              const el = e.currentTarget;
              stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            }}>
              {messages.length <= 1 && (
                <div className="wsp-hint">
                  <div className="wsp-hint-title">Ask about the files in this workspace</div>
                  {["What changed between the last two versions?", "Summarize everything here in five bullet points", "Pull the totals from these into a table and make a CSV"].map(s => (
                    <button key={s} className="wsp-suggest" onClick={() => setInput(s)}>{s}</button>
                  ))}
                </div>
              )}
              {messages.map(m => m.role === "event" ? (
                <div key={m.id} className="wsp-event">{m.text} · {fmtTime(m.at)}</div>
              ) : (
                <div key={m.id} className={`wsp-msg${m.role === "ai" ? " is-ai" : ""}${m.pending ? " is-pending" : ""}`}>
                  <div className="wsp-msg-head">
                    <span className="wsp-msg-who">{m.role === "ai" ? "VORP AI" : m.authorId === me.userId ? "You" : m.authorName}</span>
                    <span className="wsp-dim wsp-small">{m.failed ? "not answered" : fmtTime(m.at)}</span>
                  </div>
                  <div className="wsp-msg-body">{m.role === "ai" ? <Markdown text={m.text} /> : <p className="wsp-p">{m.text}</p>}</div>
                  {!!m.created?.length && (
                    <div className="wsp-chips">
                      {m.created.map(n => {
                        const f = [...(ws.files || [])].reverse().find(x => x.name === n && x.fromId === "vorp-ai");
                        return <button key={n} className="wsp-chip" onClick={() => f && openFile(f)}>{n}</button>;
                      })}
                    </div>
                  )}
                  {!!m.sources?.length && <div className="wsp-dim wsp-small wsp-sources">From: {m.sources.join(", ")}</div>}
                </div>
              ))}
              {(askingHere || answering) && (
                <div className="wsp-msg is-ai">
                  <div className="wsp-msg-head"><span className="wsp-msg-who">VORP AI</span></div>
                  <div className="wsp-dim wsp-thinking">
                    {askingHere ?`Reading ${ws.files.filter(f => f.aiReadable).length || "the"} files…` : `Answering ${answering!.byName}…`}
                  </div>
                </div>
              )}
            </div>

            {notice && <div className="wsp-notice">{notice}</div>}

            <div className="wsp-composer">
              <textarea
                className="wsp-input"
                rows={Math.min(6, Math.max(2, input.split("\n").length))}
                placeholder={usage && !usage.available ? "VORP AI isn't switched on yet" : "Ask about these files…"}
                value={input}
                disabled={usage ? !usage.available : false}
                onChange={e => setInput(e.target.value)}
                onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); ask(); } }}
              />
              <div className="wsp-composer-row">
                <span className="wsp-dim wsp-small">
                  {left === null ? "" : left === 0
                    ? `AI allowance used up until ${new Date(usage!.resets).toLocaleDateString([], { month: "short", day: "numeric" })}.`
                    : `About ${left} AI ${left === 1 ? "question" : "questions"} left this month`}
                  {" · "}Files you add are read by AI to answer questions.
                </span>
                <button className="wsp-btn wsp-btn-primary" disabled={!input.trim() || asking} onClick={ask}>Ask</button>
              </div>
            </div>
          </section>
        </>
      )}

      {creating && (
        <CreateDialog
          friends={friends}
          onCancel={() => setCreating(false)}
          onCreate={async (name, ids) => {
            const r = await api("/workspaces", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, memberIds: ids }) });
            const j = await readJson(r);
            if (!r.ok) return j.error || "Couldn't create the workspace";
            upsert(j.workspace);
            setSelId(j.workspace.workspaceId);
            setCreating(false);
            return null;
          }}
        />
      )}
    </div>
  );
}

function FriendPicker({ friends, picked, toggle }: { friends: { friendId: string; username: string }[]; picked: Set<string>; toggle(id: string): void }) {
  if (!friends.length) return <div className="wsp-dim wsp-small">No friends to add yet.</div>;
  return (
    <div className="wsp-picker">
      {friends.map(f => (
        <label key={f.friendId} className="wsp-pick">
          <input type="checkbox" checked={picked.has(f.friendId)} onChange={() => toggle(f.friendId)} />
          <span>{f.username}</span>
        </label>
      ))}
    </div>
  );
}

function CreateDialog({ friends, onCancel, onCreate }: {
  friends: { friendId: string; username: string }[];
  onCancel(): void;
  onCreate(name: string, ids: string[]): Promise<string | null>;
}) {
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toggle = (id: string) => setPicked(p => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n; });
  return (
    <div className="wsp-modal" onClick={onCancel}>
      <div className="wsp-dialog" onClick={e => e.stopPropagation()}>
        <div className="wsp-title">New workspace</div>
        <input className="wsp-input" autoFocus placeholder="Name, e.g. Q4 contract" value={name} onChange={e => setName(e.target.value)} />
        <div className="wsp-label" style={{ marginTop: 6 }}>People</div>
        <FriendPicker friends={friends} picked={picked} toggle={toggle} />
        {err && <div className="wsp-error">{err}</div>}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
          <button className="wsp-btn wsp-btn-quiet" onClick={onCancel}>Cancel</button>
          <button className="wsp-btn wsp-btn-primary" disabled={!name.trim() || busy} onClick={async () => {
            setBusy(true);
            try { setErr(await onCreate(name.trim(), [...picked])); }
            catch { setErr("Couldn't create the workspace. Check your connection and try again."); }
            finally { setBusy(false); }
          }}>{busy ? "Creating…" : "Create"}</button>
        </div>
      </div>
    </div>
  );
}

function InvitePopover({ friends, onClose, onAdd }: { friends: { friendId: string; username: string }[]; onClose(): void; onAdd(ids: string[]): void }) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const toggle = (id: string) => setPicked(p => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n; });
  return (
    <div className="wsp-pop">
      <FriendPicker friends={friends} picked={picked} toggle={toggle} />
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, marginTop: 8 }}>
        <button className="wsp-btn wsp-btn-quiet" onClick={onClose}>Cancel</button>
        <button className="wsp-btn wsp-btn-primary" disabled={!picked.size} onClick={() => onAdd([...picked])}>Add</button>
      </div>
    </div>
  );
}

const CSS = `
/* Top 32px stays clear for the window buttons (minimize, maximize, close)
   and window dragging; the dark background still runs behind them. */
.wsp-root { position: fixed; inset: 0; z-index: 900; display: flex; padding-top: 32px; box-sizing: border-box; background: #0d0d0f; color: var(--text); font-size: 13.5px; }
.wsp-root > aside, .wsp-root > section { border-top: 1px solid var(--surface-06); }
.wsp-label { font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--text-dim); }
.wsp-dim { color: var(--text-dim); }
.wsp-small { font-size: 11.5px; }
.wsp-pad { padding: 12px 14px; line-height: 1.55; }
.wsp-ellipsis { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wsp-title { font-size: 14px; font-weight: 600; }
.wsp-btn { padding: 8px 14px; font-size: 12px; font-weight: 500; border-radius: 7px; cursor: pointer; background: var(--surface-06); color: var(--text); border: 1px solid var(--glass-border); font-family: inherit; white-space: nowrap; }
.wsp-btn:hover:not(:disabled) { background: var(--surface-10); }
.wsp-btn:disabled { opacity: .45; cursor: default; }
.wsp-btn-primary { background: #f0f0f0; color: #111; border-color: transparent; }
.wsp-btn-primary:hover:not(:disabled) { background: #fff; }
.wsp-btn-quiet { background: transparent; }
.wsp-btn-wide { margin: 14px 16px 16px; }
.wsp-icon { background: none; border: none; color: var(--text-dim); cursor: pointer; font-size: 12px; padding: 4px 6px; border-radius: 6px; }
.wsp-icon:hover { color: var(--text); background: var(--surface-06); }

.wsp-nav { width: 230px; flex: none; display: flex; flex-direction: column; border-right: 1px solid var(--surface-06); background: #0a0a0c; }
.wsp-nav-head, .wsp-col-head { display: flex; align-items: center; justify-content: space-between; padding: 20px 20px 12px; min-height: 28px; }
.wsp-nav-list { flex: 1; overflow-y: auto; padding: 0 10px; display: flex; flex-direction: column; gap: 2px; }
.wsp-nav-item { display: flex; flex-direction: column; gap: 3px; width: 100%; text-align: left; padding: 10px 12px; border-radius: 8px; background: none; border: none; color: var(--text); cursor: pointer; font-family: inherit; }
.wsp-nav-item:hover { background: var(--surface-04); }
.wsp-nav-item.is-on { background: var(--surface-08); }
.wsp-nav-name { font-size: 13px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wsp-nav-sub { font-size: 11px; color: var(--text-dim); }

.wsp-files { width: 280px; flex: none; display: flex; flex-direction: column; border-right: 1px solid var(--surface-06); }
.wsp-file-list { flex: 1; overflow-y: auto; padding: 0 10px; display: flex; flex-direction: column; gap: 2px; }
.wsp-file { position: relative; padding: 10px 32px 10px 12px; border-radius: 8px; cursor: pointer; }
.wsp-file:hover { background: var(--surface-04); }
.wsp-file-name { font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wsp-file-meta { font-size: 11px; color: var(--text-dim); margin-top: 4px; display: flex; align-items: center; gap: 6px; }
.wsp-tag { font-size: 10px; padding: 1px 5px; border-radius: 4px; background: var(--surface-06); color: var(--text-dim); }
.wsp-file-x { position: absolute; right: 10px; top: 11px; display: none; background: none; border: none; color: var(--text-dim); cursor: pointer; font-size: 11px; }
.wsp-file:hover .wsp-file-x { display: block; }
.wsp-file-x:hover { color: var(--text); }

.wsp-thread { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.wsp-thread-head { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 16px 28px; min-height: 40px; border-bottom: 1px solid var(--surface-06); }
.wsp-msgs { flex: 1; overflow-y: auto; padding: 28px 32px 12px; user-select: text; -webkit-user-select: text; }
.wsp-msg { max-width: 720px; margin: 0 auto 26px; }
.wsp-msg.is-pending { opacity: .6; }
.wsp-msg-head { display: flex; align-items: baseline; gap: 10px; margin-bottom: 6px; }
.wsp-msg-who { font-weight: 600; font-size: 12.5px; }
.wsp-msg.is-ai .wsp-msg-body { padding-left: 14px; border-left: 2px solid var(--surface-10); }
.wsp-msg-body { line-height: 1.7; }
.wsp-p { margin: 0 0 10px; white-space: pre-wrap; }
.wsp-h { font-weight: 600; margin: 16px 0 6px; }
.wsp-list { margin: 0 0 10px; padding-left: 22px; }
.wsp-list li { margin: 4px 0; }
.wsp-code { font-family: Consolas, monospace; font-size: 12px; background: var(--surface-06); padding: 1px 4px; border-radius: 4px; }
.wsp-pre { font-family: Consolas, monospace; font-size: 12px; background: #070708; border: 1px solid var(--surface-06); padding: 10px 12px; border-radius: 7px; overflow-x: auto; margin: 0 0 8px; white-space: pre; }
.wsp-table { border-collapse: collapse; margin: 0 0 10px; font-size: 12px; }
.wsp-table th, .wsp-table td { border: 1px solid var(--surface-10); padding: 6px 10px; text-align: left; vertical-align: top; }
.wsp-table th { background: var(--surface-04); font-weight: 600; }
.wsp-event { text-align: center; font-size: 11px; color: var(--text-dim); margin: 0 auto 22px; }
.wsp-chips { display: flex; flex-wrap: wrap; gap: 8px; margin: 10px 0 0 14px; }
.wsp-chip { font-size: 12px; padding: 6px 11px; border-radius: 6px; background: var(--surface-06); border: 1px solid var(--glass-border); color: var(--text); cursor: pointer; font-family: inherit; }
.wsp-chip:hover { background: var(--surface-10); }
.wsp-sources { margin: 8px 0 0 16px; }
.wsp-thinking { padding-left: 16px; animation: wspPulse 1.4s ease-in-out infinite; }
@keyframes wspPulse { 0%,100% { opacity: 1 } 50% { opacity: .4 } }
.wsp-hint { max-width: 540px; margin: 48px auto; display: flex; flex-direction: column; gap: 10px; }
.wsp-hint-title { font-weight: 600; font-size: 15px; margin-bottom: 6px; }
.wsp-suggest { text-align: left; padding: 12px 16px; border-radius: 10px; background: var(--surface-03); border: 1px solid var(--glass-border); color: var(--text-muted); cursor: pointer; font-family: inherit; font-size: 12.5px; }
.wsp-suggest:hover { background: var(--surface-06); color: var(--text); }
.wsp-notice { margin: 0 28px 10px; padding: 10px 14px; border-radius: 7px; background: var(--surface-06); font-size: 12px; }
.wsp-composer { padding: 16px 28px 22px; border-top: 1px solid var(--surface-06); }
.wsp-input { width: 100%; box-sizing: border-box; background: var(--input-bg); border: 1px solid var(--glass-border); border-radius: 10px; color: var(--text); padding: 12px 14px; line-height: 1.5; font-size: 13px; outline: none; font-family: inherit; resize: none; }
.wsp-input:focus { border-color: var(--surface-15); }
.wsp-composer-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-top: 12px; }

.wsp-empty { flex: 1; display: flex; align-items: center; justify-content: center; }
.wsp-empty-card { max-width: 440px; padding: 24px; display: flex; flex-direction: column; gap: 16px; align-items: flex-start; }
.wsp-empty-title { font-size: 18px; font-weight: 600; }
.wsp-empty-card p { margin: 0; line-height: 1.6; }

.wsp-modal { position: fixed; inset: 0; z-index: 950; background: var(--overlay-60); display: flex; align-items: center; justify-content: center; }
.wsp-dialog { width: min(440px, 92vw); display: flex; flex-direction: column; gap: 12px; padding: 24px; background: #141416; border: 1px solid var(--glass-border); border-radius: 12px; }
.wsp-pop { position: absolute; top: 36px; right: 0; z-index: 20; width: 240px; padding: 12px; background: #141416; border: 1px solid var(--glass-border); border-radius: 10px; box-shadow: var(--shadow-lg); }
.wsp-picker { max-height: 220px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; }
.wsp-pick { display: flex; align-items: center; gap: 10px; padding: 8px 6px; border-radius: 6px; cursor: pointer; font-size: 12.5px; }
.wsp-pick:hover { background: var(--surface-04); }
.wsp-error { color: var(--danger); font-size: 12px; }
`;
