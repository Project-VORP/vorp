// Shared terminal sessions.
//
// The host runs the real Claude Code in a terminal on their computer (Rust:
// term.rs). Everyone in the session gets a real terminal window on their own
// desktop showing the same screen, live, over an encrypted P2P data channel.
// Friends watch by default; the host can let a friend type.
//
// Wire messages (JSON over the "vorp-term" data channel):
//   host → friend: {t:"hello", title, hostName, cols, rows, canType}
//                  {t:"o", d}            terminal output (base64)
//                  {t:"perm", canType}   typing allowed or not
//                  {t:"people", people}  who's in the session
//                  {t:"end"}
//   friend → host: {t:"i", d}            keys typed (only used if allowed)

export interface TermPerson { id: string; name: string; host?: boolean; canType?: boolean }
export interface TermState {
  id: string;
  role: "host" | "watcher";
  title: string;
  hostName: string;
  status: "connecting" | "running" | "ended" | "error";
  people: TermPerson[];
  /** Watcher: whether the host lets me type. */
  canType: boolean;
  error?: string;
  /** Host: a short plain-English heads-up (e.g. an invite nobody answered). */
  notice?: string;
}
export interface TermDeps {
  ws: () => WebSocket | null;
  addHandler: (h: (msg: any) => void) => void;
  removeHandler: (h: (msg: any) => void) => void;
  iceServers: () => RTCIceServer[];
  /** Refresh TURN credentials before a new RTCPeerConnection (they expire). */
  refreshIce?: () => Promise<void>;
  me: () => { userId: string; username: string };
}
export interface TermInvite { roomId: string; senderId: string; senderName: string; title: string }

export const TERM_MIME = "application/x-vorp-term";
const COLS = 120;
// 120x30 is Windows Terminal's default window size. When it's the default
// terminal it ignores our resize request, so match it and screens line up.
const ROWS = 30;
// Must stay a multiple of 4 so each base64 slice decodes on its own.
const CHUNK = 48 * 1024;
const CONNECT_TIMEOUT_MS = 20000;
// Older VORP (v0.9.20 and before) sees a terminal invite as an empty file
// and never answers it. Take the invite back after this long.
const INVITE_ANSWER_MS = 45000;

const invoke = async <T = unknown>(cmd: string, args?: any): Promise<T> => {
  const m = await import("@tauri-apps/api/core");
  return m.invoke<T>(cmd, args);
};
const listenEvt = async (name: string, cb: (payload: any) => void) => {
  const m = await import("@tauri-apps/api/event");
  return m.listen(name, (e: any) => cb(e.payload));
};

// ─── store ──────────────────────────────────────────────────────────────────
let current: TermState | null = null;
const subs = new Set<() => void>();
export function subscribeTerm(cb: () => void): () => void { subs.add(cb); return () => subs.delete(cb); }
export function getTerm(): TermState | null { return current; }
// useSyncExternalStore only re-renders when getTerm() returns a NEW object,
// so publish a fresh snapshot on every change (state is mutated in place).
function bump() {
  if (current) current = { ...current, people: [...current.people] };
  for (const s of subs) { try { s(); } catch {} }
}
async function freshIce(deps: TermDeps): Promise<RTCIceServer[]> {
  try { await deps.refreshIce?.(); } catch {}
  return deps.iceServers();
}

let unlisten: Array<() => void> = [];
function clearListeners() { for (const u of unlisten) { try { u(); } catch {} } unlisten = []; }
/** Keep a listener only if the session that asked for it is still the current one. */
function keepListener(id: string, u: () => void): boolean {
  if (current?.id !== id) { try { u(); } catch {} return false; }
  unlisten.push(u);
  return true;
}

// ─── host ───────────────────────────────────────────────────────────────────
interface Watcher {
  pc: RTCPeerConnection | null;
  dc: RTCDataChannel | null;
  name: string;
  userId: string;
  canType: boolean;
  /** While catching a new friend up: live output that arrived meanwhile. */
  backlog: Array<{ seq: number; d: string }> | null;
  /** Drops the invite-reply handler (if still waiting on a reply). */
  cleanup?: () => void;
  /** Stops a handshake in progress. */
  abort?: () => void;
}
const watchers = new Map<string, Watcher>();
// The signaling worker tracks one room per connection, so handshakes run one at a time.
let connectQueue: Promise<void> = Promise.resolve();

/**
 * Is this offer/answer/ICE relay from the peer we expect, for this room?
 * The signaling server only relays these between the two people in a room
 * (and joining is invite-only), and stamps who sent it (`fromUserId`) and
 * the room (`roomId`). Anything stamped for someone or somewhere else is
 * dropped. Older servers don't stamp; then room membership is the only
 * guard, and the handshake-state checks at each call site still apply.
 */
function fromPeer(msg: any, roomId: string, peerId: string): boolean {
  if (msg.roomId !== undefined && msg.roomId !== roomId) return false;
  if (msg.fromUserId !== undefined && msg.fromUserId !== peerId) return false;
  return true;
}

function sendTo(dc: RTCDataChannel | null, msg: unknown) {
  if (dc && dc.readyState === "open") { try { dc.send(JSON.stringify(msg)); } catch {} }
}
function broadcast(msg: unknown) { for (const w of watchers.values()) sendTo(w.dc, msg); }
function syncPeople() {
  if (!current) return;
  broadcast({ t: "people", people: current.people });
  bump();
}
/** Base64 of `d`'s bytes from `from` on. */
function b64From(d: string, from: number): string {
  try { return btoa(atob(d).slice(from)); } catch { return ""; }
}

export async function startTermSession(deps: TermDeps, folder: string): Promise<void> {
  await endTermSession();
  const me = deps.me();
  const name = folder.split(/[/\\]/).filter(Boolean).pop() || "Claude Code";
  current = {
    id: crypto.randomUUID(),
    role: "host",
    title: `${me.username}'s Claude · ${name}`,
    hostName: me.username,
    status: "connecting",
    people: [{ id: me.userId, name: me.username, host: true, canType: true }],
    canType: true,
  };
  bump();
  const id = current.id;
  const title = current.title;
  const live = () => current?.id === id;
  if (!keepListener(id, await listenEvt("term-out", (p: { sessionId: string; data: string; seq?: number }) => {
    if (p.sessionId !== id) return;
    for (const w of watchers.values()) {
      if (w.backlog) w.backlog.push({ seq: p.seq ?? 0, d: p.data });
      else sendTo(w.dc, { t: "o", d: p.data });
    }
  }))) return;
  if (!keepListener(id, await listenEvt("term-exit", (p: { sessionId: string }) => {
    if (p.sessionId !== id || !current || current.id !== id) return;
    current.status = "ended";
    broadcast({ t: "end" });
    bump();
  }))) return;
  try {
    await invoke("term_host_start", { sessionId: id, cwd: folder, cols: COLS, rows: ROWS });
  } catch (e: any) {
    if (!live()) return;
    current!.status = "error";
    current!.error = `Couldn't start Claude Code: ${e?.message || e}. Check that Claude Code is installed and signed in on this computer.`;
    bump();
    return;
  }
  // Ended (End/Close clicked) while Claude was starting: don't leave it running.
  if (!live()) { invoke("term_stop", { sessionId: id }).catch(() => {}); return; }
  // Claude may already have exited (term-exit) while we were waiting.
  if (current!.status === "connecting") current!.status = "running";
  bump();
  await invoke("term_open_viewer", { sessionId: id, title: `VORP · ${title}`, cols: COLS, rows: ROWS }).catch(() => {});
}

/** Re-open the terminal window if it was closed. */
export async function reopenTermWindow(): Promise<void> {
  if (!current || current.status !== "running") return;
  await invoke("term_open_viewer", { sessionId: current.id, title: `VORP · ${current.title}`, cols: COLS, rows: ROWS }).catch(() => {});
}

export function inviteToTerm(deps: TermDeps, friendId: string, friendName: string): void {
  const ws = deps.ws();
  if (!ws || ws.readyState !== WebSocket.OPEN || !current || current.role !== "host") return;
  // One seat per friend: skip if they're here or connecting; a fresh invite
  // replaces one they never answered.
  for (const [rid, x] of watchers) {
    if (x.userId !== friendId) continue;
    if (x.dc || x.pc) return;
    x.cleanup?.();
    watchers.delete(rid);
  }
  const me = deps.me();
  const roomId = crypto.randomUUID();
  const w: Watcher = { pc: null, dc: null, name: friendName, userId: friendId, canType: false, backlog: null };
  watchers.set(roomId, w);
  let answerTimer: ReturnType<typeof setTimeout> | null = null;
  const onReply = (msg: any) => {
    if (msg.roomId !== roomId) return;
    if (answerTimer) { clearTimeout(answerTimer); answerTimer = null; }
    if (msg.type === "flow-accepted") {
      w.cleanup = undefined;
      deps.removeHandler(onReply);
      connectQueue = connectQueue.then(() => hostConnect(deps, roomId).catch((e) => {
        console.warn("[term] connect failed", e);
        if (watchers.get(roomId) === w) watchers.delete(roomId);
        bump();
      }));
    } else if (msg.type === "flow-declined" || msg.type === "flow-error") {
      w.cleanup = undefined;
      deps.removeHandler(onReply);
      if (watchers.get(roomId) === w) watchers.delete(roomId);
      bump();
    }
  };
  // Runs only while the invite is still unanswered (End, or a fresh invite
  // replacing it): also take the invite back so the friend's popup goes away.
  w.cleanup = () => {
    if (answerTimer) { clearTimeout(answerTimer); answerTimer = null; }
    deps.removeHandler(onReply);
    try { deps.ws()?.send(JSON.stringify({ type: "flow-cancel", toUserId: friendId, roomId })); } catch {}
  };
  deps.addHandler(onReply);
  const sessionId = current.id;
  answerTimer = setTimeout(() => {
    answerTimer = null;
    if (watchers.get(roomId) !== w || w.dc || w.pc) return;
    w.cleanup?.();
    w.cleanup = undefined;
    watchers.delete(roomId);
    if (current?.id === sessionId) current.notice = `${friendName} didn't answer. They might need to update VORP.`;
    bump();
  }, INVITE_ANSWER_MS);
  if (current.notice) current.notice = undefined;
  ws.send(JSON.stringify({
    type: "flow-request", toUserId: friendId, roomId,
    senderId: me.userId, senderName: me.username,
    fileName: current.title, fileSize: 0, mimeType: TERM_MIME,
  }));
  bump();
}

/** People invited who haven't joined yet. */
export function pendingInvites(): string[] {
  return [...watchers.values()].filter(w => !w.dc).map(w => w.name);
}

async function hostConnect(deps: TermDeps, roomId: string): Promise<void> {
  const ws = deps.ws();
  const w = watchers.get(roomId);
  if (!ws || ws.readyState !== WebSocket.OPEN || !w || !current || current.role !== "host") throw new Error("not connected");
  const sessionId = current.id;
  let abort!: (e: Error) => void;
  const aborted = new Promise<never>((_, rej) => { abort = rej; });
  aborted.catch(() => {});
  w.abort = () => abort(new Error("session ended"));

  const iceServers = await freshIce(deps);
  if (watchers.get(roomId) !== w || current?.id !== sessionId) throw new Error("session ended");
  const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: "all" });
  w.pc = pc;
  const pendingIce: RTCIceCandidateInit[] = [];
  let hasRemote = false;
  pc.onicecandidate = (e) => { if (e.candidate) ws.send(JSON.stringify({ type: "ice-candidate", candidate: e.candidate.toJSON() })); };
  pc.onconnectionstatechange = () => { if (pc.connectionState === "failed") abort(new Error("connection failed")); };
  // Offer/answer/ICE relays carry no roomId, so this must only be
  // registered while this handshake owns the signaling connection.
  let offerSent = false;
  const rtc = (msg: any) => {
    if (msg.type !== "answer" && msg.type !== "ice-candidate") return;
    if (!fromPeer(msg, roomId, w.userId) || watchers.get(roomId) !== w) return;
    if (msg.type === "answer") {
      // One answer, and only to the offer we actually sent.
      if (!offerSent || hasRemote || pc.signalingState !== "have-local-offer") return;
      pc.setRemoteDescription(msg.sdp).then(() => {
        hasRemote = true;
        pendingIce.forEach((c) => pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {}));
        pendingIce.length = 0;
      }).catch(() => {});
    } else if (msg.type === "ice-candidate" && msg.candidate) {
      if (hasRemote) pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
      else pendingIce.push(msg.candidate);
    }
  };
  deps.addHandler(rtc);

  const dc = pc.createDataChannel("vorp-term", { ordered: true });
  const opened = new Promise<void>((resolve) => {
    dc.onopen = async () => {
      resolve();
      if (current?.id !== sessionId || watchers.get(roomId) !== w) { try { dc.close(); } catch {} return; }
      // Live output is held in w.backlog until the catch-up is sent, then
      // lined up against the history's end offset (no gaps, no repeats).
      w.backlog = [];
      w.dc = dc;
      sendTo(dc, { t: "hello", title: current.title, hostName: current.hostName, cols: COLS, rows: ROWS, canType: w.canType });
      const hist = await invoke<{ data: string; end: number }>("term_history", { sessionId }).catch(() => ({ data: "", end: 0 }));
      for (let i = 0; i < hist.data.length; i += CHUNK) sendTo(dc, { t: "o", d: hist.data.slice(i, i + CHUNK) });
      for (const b of w.backlog ?? []) {
        const len = atob(b.d).length;
        if (b.seq + len <= hist.end) continue;
        sendTo(dc, { t: "o", d: b.seq >= hist.end ? b.d : b64From(b.d, hist.end - b.seq) });
      }
      w.backlog = null;
      if (current?.id !== sessionId) return;
      current.people = current.people.filter((p) => p.id !== w.userId);
      current.people.push({ id: w.userId, name: w.name, canType: w.canType });
      syncPeople();
    };
  });
  dc.onmessage = (e) => {
    let m: any; try { m = JSON.parse(e.data); } catch { return; }
    // Typing is enforced here on the host: only friends the host allowed.
    if (m.t === "i" && typeof m.d === "string" && w.canType && watchers.get(roomId) === w
        && current?.id === sessionId && current.status === "running") {
      invoke("term_host_write", { sessionId, data: m.d }).catch(() => {});
    }
  };
  dc.onclose = () => {
    if (watchers.get(roomId) === w) watchers.delete(roomId);
    if (current?.id === sessionId) { current.people = current.people.filter((p) => p.id !== w.userId); syncPeople(); }
  };

  const timeout = (ms: number, what: string) => new Promise<never>((_, rej) => setTimeout(() => rej(new Error(what)), ms));
  let joinH: ((msg: any) => void) | null = null;
  try {
    ws.send(JSON.stringify({ type: "create-room", roomId }));
    await Promise.race([
      new Promise<void>((resolve) => {
        joinH = (msg: any) => { if (msg.type === "peer-joined" && fromPeer(msg, roomId, w.userId)) resolve(); };
        deps.addHandler(joinH);
      }),
      timeout(10000, "room timeout"),
      aborted,
    ]);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    ws.send(JSON.stringify({ type: "offer", sdp: offer }));
    offerSent = true;
    // Hold the signaling connection until the channel is up, so the next
    // handshake can't steal this one's answer / ICE.
    await Promise.race([opened, timeout(CONNECT_TIMEOUT_MS, "connect timeout"), aborted]);
  } catch (e) {
    try { pc.close(); } catch {}
    if (watchers.get(roomId) === w) watchers.delete(roomId);
    throw e;
  } finally {
    if (joinH) deps.removeHandler(joinH);
    deps.removeHandler(rtc);
    w.abort = undefined;
  }
}

/** Host: let a friend type into Claude, or take it back. */
export function setCanType(userId: string, canType: boolean): void {
  if (!current || current.role !== "host") return;
  for (const w of watchers.values()) {
    if (w.userId === userId) { w.canType = canType; sendTo(w.dc, { t: "perm", canType }); }
  }
  const p = current.people.find((x) => x.id === userId);
  if (p) p.canType = canType;
  syncPeople();
}

// ─── watcher ────────────────────────────────────────────────────────────────
let watcherPc: RTCPeerConnection | null = null;
let watcherDc: RTCDataChannel | null = null;
let watcherCleanup: (() => void) | null = null;
let watcherSize = { cols: COLS, rows: ROWS };

export async function joinTermSession(deps: TermDeps, inv: TermInvite): Promise<void> {
  await endTermSession();
  const me = deps.me();
  current = {
    id: inv.roomId, role: "watcher", title: inv.title, hostName: inv.senderName,
    status: "connecting",
    people: [{ id: inv.senderId, name: inv.senderName, host: true }, { id: me.userId, name: me.username }],
    canType: false,
  };
  bump();
  const id = inv.roomId;
  const live = () => current?.id === id;
  const fail = (msg: string) => {
    if (!live() || current!.status === "ended" || current!.status === "running") return;
    current!.status = "error";
    current!.error = msg;
    bump();
  };
  const ws = deps.ws();
  if (!ws || ws.readyState !== WebSocket.OPEN) { fail("You're offline right now. Ask them to invite you again once you're connected."); return; }
  try {
    await invoke("term_mirror_start", { sessionId: id });
  } catch {
    fail("Couldn't open the session on this computer.");
    return;
  }
  if (!live()) { invoke("term_stop", { sessionId: id }).catch(() => {}); return; }
  if (!keepListener(id, await listenEvt("term-input", (p: { sessionId: string; data: string }) => {
    if (p.sessionId !== id || current?.id !== id || !current.canType) return;
    sendTo(watcherDc, { t: "i", d: p.data });
  }))) return;

  ws.send(JSON.stringify({ type: "flow-accept", toUserId: inv.senderId, roomId: inv.roomId }));
  const iceServers = await freshIce(deps);
  if (!live()) { invoke("term_stop", { sessionId: id }).catch(() => {}); return; }
  const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: "all" });
  watcherPc = pc;
  const pendingIce: RTCIceCandidateInit[] = [];
  let hasRemote = false;
  pc.onicecandidate = (e) => { if (e.candidate) deps.ws()?.send(JSON.stringify({ type: "ice-candidate", candidate: e.candidate.toJSON() })); };
  let gotOffer = false;
  const rtc = (msg: any) => {
    if (msg.type !== "offer" && msg.type !== "ice-candidate") return;
    // Only the host who invited us, in the room they invited us to.
    if (!fromPeer(msg, inv.roomId, inv.senderId) || !live() || watcherPc !== pc) return;
    if (msg.type === "offer") {
      if (gotOffer) return;
      gotOffer = true;
      pc.setRemoteDescription(msg.sdp).then(async () => {
        hasRemote = true;
        pendingIce.forEach((c) => pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {}));
        pendingIce.length = 0;
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        deps.ws()?.send(JSON.stringify({ type: "answer", sdp: answer }));
      }).catch(() => {});
    } else if (msg.type === "ice-candidate" && msg.candidate) {
      if (hasRemote) pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
      else pendingIce.push(msg.candidate);
    }
  };
  deps.addHandler(rtc);
  let rtcOn = true;
  const dropRtc = () => { if (rtcOn) { rtcOn = false; deps.removeHandler(rtc); } };
  watcherCleanup = dropRtc;

  // No channel within the time limit: give up instead of "Connecting…" forever.
  // The host runs handshakes one at a time, so our join can sit in its
  // queue for a while; this window covers that wait, and it is re-armed
  // once we're in the room to give the WebRTC handshake its own time.
  const GIVE_UP_MS = CONNECT_TIMEOUT_MS + 10000;
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  const armGiveUp = (ms: number) => {
    if (giveUp) clearTimeout(giveUp);
    giveUp = setTimeout(() => {
      if (!live() || current!.status !== "connecting") return;
      dropRtc();
      try { pc.close(); } catch {}
      fail("Couldn't connect to the session. Ask them to invite you again.");
    }, ms);
  };
  armGiveUp(GIVE_UP_MS);
  const joinDeadline = Date.now() + GIVE_UP_MS;

  pc.ondatachannel = (e) => {
    const dc = e.channel;
    if (!live() || watcherPc !== pc) { try { dc.close(); } catch {} return; }
    watcherDc = dc;
    dc.onopen = () => { dropRtc(); clearTimeout(giveUp); };
    dc.onmessage = (ev) => {
      let m: any; try { m = JSON.parse(ev.data); } catch { return; }
      if (!current || current.id !== id) return;
      if (m.t === "o" && typeof m.d === "string") {
        invoke("term_mirror_push", { sessionId: id, data: m.d }).catch(() => {});
      } else if (m.t === "hello") {
        current.title = m.title; current.hostName = m.hostName; current.canType = !!m.canType;
        current.status = "running";
        watcherSize = { cols: m.cols || COLS, rows: m.rows || ROWS };
        invoke("term_set_typing", { sessionId: id, canType: current.canType }).catch(() => {});
        invoke("term_open_viewer", { sessionId: id, title: `VORP · ${m.title}`, cols: watcherSize.cols, rows: watcherSize.rows }).catch(() => {});
        bump();
      } else if (m.t === "perm") {
        current.canType = !!m.canType;
        invoke("term_set_typing", { sessionId: id, canType: current.canType }).catch(() => {});
        bump();
      } else if (m.t === "people" && Array.isArray(m.people)) {
        current.people = m.people; bump();
      } else if (m.t === "end") {
        current.status = "ended";
        invoke("term_stop", { sessionId: id }).catch(() => {});
        bump();
      }
    };
    dc.onclose = () => {
      if (current?.id === id && current.status !== "ended") {
        current.status = "ended";
        invoke("term_stop", { sessionId: id }).catch(() => {});
        bump();
      }
    };
  };

  let joined = false;
  // Keep asking with backoff (400 ms → 3 s) for the whole give-up window:
  // the room only exists once the host's handshake queue reaches us.
  for (let i = 0, delay = 400; !joined && Date.now() < joinDeadline; i++) {
    if (i > 0) { await new Promise((r) => setTimeout(r, delay)); delay = Math.min(3000, delay * 2); }
    if (live() && current!.status !== "connecting") return;
    // Left (or joined something else) meanwhile: stop asking, so we don't
    // move this connection's room out from under another handshake.
    if (!live()) return;
    const sock = deps.ws();
    if (!sock || sock.readyState !== WebSocket.OPEN) break;
    let h: ((msg: any) => void) | null = null;
    joined = await new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), 5000);
      h = (msg: any) => {
        if (msg.type === "room-joined" && msg.roomId === inv.roomId) { clearTimeout(t); resolve(true); }
        else if (msg.type === "error" && msg.message === "Room not found") { clearTimeout(t); resolve(false); }
      };
      deps.addHandler(h);
      sock.send(JSON.stringify({ type: "join-room", roomId: inv.roomId }));
    });
    if (h) deps.removeHandler(h);
  }
  if (joined && live() && current!.status === "connecting") armGiveUp(CONNECT_TIMEOUT_MS + 5000);
  if (!joined && live()) {
    clearTimeout(giveUp);
    dropRtc();
    try { pc.close(); } catch {}
    fail("Couldn't join the session. Ask them to invite you again.");
  }
}

/** Re-open the window on a friend's machine. */
export async function reopenWatcherWindow(): Promise<void> {
  if (!current || current.role !== "watcher" || current.status !== "running") return;
  await invoke("term_open_viewer", { sessionId: current.id, title: `VORP · ${current.title}`, cols: watcherSize.cols, rows: watcherSize.rows }).catch(() => {});
}

// ─── end ────────────────────────────────────────────────────────────────────
export async function endTermSession(): Promise<void> {
  if (!current) return;
  const id = current.id;
  if (current.role === "host") {
    broadcast({ t: "end" });
    for (const w of watchers.values()) {
      w.cleanup?.();
      w.abort?.();
      try { w.dc?.close(); } catch {}
      try { w.pc?.close(); } catch {}
    }
    watchers.clear();
  } else {
    watcherCleanup?.();
    watcherCleanup = null;
    try { watcherDc?.close(); } catch {}
    try { watcherPc?.close(); } catch {}
    watcherDc = null; watcherPc = null;
  }
  clearListeners();
  current = null;
  bump();
  await invoke("term_stop", { sessionId: id }).catch(() => {});
}
