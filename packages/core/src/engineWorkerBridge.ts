/**
 * engineWorkerBridge.ts — run EngineSender off the main thread.
 *
 * Why a bridge and not a clean move: RTCDataChannel is pinned to the main
 * thread (it can't be transferred into a Worker in WebView2). So the engine's
 * CPU work — chunk building, FEC XOR, the send queue, SACK processing, RTO —
 * runs in the Worker against PROXY channels, while the real channels stay on the
 * main thread. Only buffers cross the boundary, zero-copy via transferables:
 *
 *   Worker  ── {send, i, buf} ──▶  Main  ── ch.send(buf) ──▶  wire
 *   Worker  ◀── {msg,  i, buf} ──  Main  ◀── ch.onmessage ──  wire   (SACKs)
 *   Worker  ◀── {low / buffered / state} ── Main   (backpressure + liveness)
 *
 * Backpressure authority stays with the real channel: the proxy reflects the
 * real `bufferedAmount` (reported back after each send) and unparks on the real
 * `bufferedamountlow` event. The engine's own stall backstop still fires inside
 * the Worker if the main thread stops forwarding SACKs.
 *
 * Everything here is written against a minimal `Port` (postMessage + onmessage)
 * so both sides can be driven by an in-process mock in tests — no browser, no
 * Vite, no real Worker needed to prove the protocol shuttles bytes correctly.
 */

import { EngineSender, type ChannelLike, type EngineProgress } from "./engine.js";

const LOW_WATER = 256 * 1024;  // real-channel bufferedamountlow threshold

/** The slice of Worker / MessagePort we use. A DOM Worker satisfies this. */
export interface Port {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((e: { data: unknown }) => void) | null;
}

// ─── Wire messages ─────────────────────────────────────────────────────────
//  main → worker
type StartMsg    = { t: "start"; file: File; channelCount: number; stallTimeoutMs?: number; maxChannels?: number };
type IncomingMsg = { t: "msg"; i: number; buf: ArrayBuffer };   // a SACK off the wire
type LowMsg      = { t: "low"; i: number };                      // bufferedamountlow fired
type BufferedMsg = { t: "buffered"; i: number; amount: number }; // real bufferedAmount
type StateMsg    = { t: "state"; i: number; readyState: string };
//  worker → main
type SendMsg     = { t: "send"; i: number; buf: ArrayBuffer };   // put this chunk on the wire
type ProgressMsg = { t: "progress"; p: EngineProgress };
type DoneMsg     = { t: "done" };
type ErrorMsg    = { t: "error"; message: string; sendStalled?: boolean };

// ─── Worker side ─────────────────────────────────────────────────────────────

/**
 * A proxy RTCDataChannel living in the Worker. `send` ships the buffer to the
 * main thread; backpressure + liveness are driven by messages coming back.
 */
class WorkerChannel implements ChannelLike {
  readyState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null;

  private _low   = new Set<(e?: unknown) => void>();
  private _close = new Set<(e?: unknown) => void>();

  constructor(private i: number, private port: Port) {}

  send(data: ArrayBuffer): void {
    // Optimistically bump our local view so the pump parks if it outruns the
    // wire; the main thread corrects us with the real value via {buffered}.
    this.bufferedAmount += data.byteLength;
    this.port.postMessage({ t: "send", i: this.i, buf: data } as SendMsg, [data]);
  }

  addEventListener(type: string, fn: (e?: unknown) => void): void {
    if (type === "bufferedamountlow") this._low.add(fn);
    else if (type === "close") this._close.add(fn);
  }
  removeEventListener(type: string, fn: (e?: unknown) => void): void {
    if (type === "bufferedamountlow") this._low.delete(fn);
    else if (type === "close") this._close.delete(fn);
  }

  /* ── driven by main-thread messages ── */
  fireLow()      { for (const fn of this._low) fn(); }
  setBuffered(n: number) { this.bufferedAmount = n; }
  setState(rs: string)   {
    this.readyState = rs;
    if (rs !== "open") for (const fn of [...this._close]) fn();
  }
  deliver(buf: ArrayBuffer) { this.onmessage?.({ data: buf }); }
}

/**
 * Install the Worker-side runner on a port. Call once from the Worker entry:
 *   runSenderOnPort(self)
 */
export function runSenderOnPort(port: Port): void {
  let channels: WorkerChannel[] = [];

  port.onmessage = (e) => {
    const m = e.data as StartMsg | IncomingMsg | LowMsg | BufferedMsg | StateMsg;
    switch (m.t) {
      case "start": {
        channels = Array.from({ length: m.channelCount }, (_, i) => new WorkerChannel(i, port));
        const sender = new EngineSender(channels, (p) => port.postMessage({ t: "progress", p } as ProgressMsg), { maxChannels: m.maxChannels });
        sender.send(m.file, { stallTimeoutMs: m.stallTimeoutMs })
          .then(() => port.postMessage({ t: "done" } as DoneMsg))
          .catch((err: unknown) => port.postMessage({
            t: "error",
            message: err instanceof Error ? err.message : String(err),
            sendStalled: !!(err as { sendStalled?: boolean })?.sendStalled,
          } as ErrorMsg));
        break;
      }
      case "msg":      channels[m.i]?.deliver(m.buf); break;
      case "low":      channels[m.i]?.fireLow(); break;
      case "buffered": channels[m.i]?.setBuffered(m.amount); break;
      case "state":    channels[m.i]?.setState(m.readyState); break;
    }
  };
}

// ─── Main side ───────────────────────────────────────────────────────────────

export interface BridgeSendOpts {
  file: File;
  channels: ChannelLike[];   // the real RTCDataChannels (structural)
  port: Port;                // the Worker (or a mock port in tests)
  onProgress?: (p: EngineProgress) => void;
  stallTimeoutMs?: number;
  /** Send chunks on at most this many channels (use 1 on very slow links). */
  maxChannels?: number;
}

/**
 * Drive a Worker-hosted EngineSender from the main thread: wire the real
 * channels' inbound SACKs / backpressure / close into the port, relay the
 * Worker's chunk sends onto the real channels, and resolve when done.
 */
export function bridgeSend(opts: BridgeSendOpts): Promise<void> {
  const { file, channels, port, onProgress, stallTimeoutMs, maxChannels } = opts;

  return new Promise<void>((resolve, reject) => {
    // Real channel → port (SACKs, backpressure, close/liveness).
    channels.forEach((ch, i) => {
      ch.bufferedAmountLowThreshold = LOW_WATER;
      ch.onmessage = (e) => {
        const buf = e.data as ArrayBuffer;
        port.postMessage({ t: "msg", i, buf } as IncomingMsg, [buf]);
      };
      ch.addEventListener("bufferedamountlow", () => port.postMessage({ t: "low", i } as LowMsg));
      ch.addEventListener("close", () => port.postMessage({ t: "state", i, readyState: "closed" } as StateMsg));
    });

    port.onmessage = (e) => {
      const m = e.data as SendMsg | ProgressMsg | DoneMsg | ErrorMsg;
      switch (m.t) {
        case "send": {
          const ch = channels[m.i];
          if (ch && ch.readyState === "open") {
            try { ch.send(m.buf); }
            catch { port.postMessage({ t: "state", i: m.i, readyState: "closed" } as StateMsg); }
          } else {
            port.postMessage({ t: "state", i: m.i, readyState: ch?.readyState ?? "closed" } as StateMsg);
          }
          // Report the real buffered level back so the Worker's pump throttles
          // to the actual wire, not its optimistic local estimate.
          if (ch) port.postMessage({ t: "buffered", i: m.i, amount: ch.bufferedAmount } as BufferedMsg);
          break;
        }
        case "progress": onProgress?.(m.p); break;
        case "done":     resolve(); break;
        case "error": {
          const err = new Error(m.message);
          if (m.sendStalled) (err as { sendStalled?: boolean }).sendStalled = true;
          reject(err);
          break;
        }
      }
    };

    // Kick it off. The File is structured-cloned to the Worker (bytes shared by
    // reference, not copied).
    port.postMessage({ t: "start", file, channelCount: channels.length, stallTimeoutMs, maxChannels } as StartMsg);
  });
}
