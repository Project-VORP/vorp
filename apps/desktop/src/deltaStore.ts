// Tauri-backed DeltaStore + range-read helpers for the delta-sync protocol.
//
// The protocol (packages/core/src/delta.ts) is transport-agnostic — it
// asks for a DeltaStore (have/put/assemble) and a readChunk(offset, len).
// Here we wire those to the Rust commands in src-tauri so the receiver
// uses the real on-disk content-addressed store and the sender serves
// chunks from a byte-range read instead of slurping the whole file.

import { invoke } from "@tauri-apps/api/core";
import {
  deltaReceive,
  receiveFileStreamed,
  type ChunkSink,
  type DeltaStore,
  type DeltaManifest,
} from "@vorp/core";

/** Receiver-side store: every call hits the Rust chunkstore. */
export const tauriDeltaStore: DeltaStore = {
  async have(hashes) {
    return invoke<boolean[]>("chunks_have", { hashes });
  },
  async put(hash, data) {
    // Raw-binary IPC: the Uint8Array is the body, hash travels in a
    // header. Same pattern as recv_write — saves the 4× JSON-encoding
    // blow-up that `invoke(cmd, { data: [...] })` would cause.
    await invoke("chunk_put", new Uint8Array(data), {
      headers: { "x-vorp-chunk-hash": hash },
    } as any);
  },
  async assemble(manifest: DeltaManifest, outPath: string) {
    return invoke<string>("chunk_assemble", { manifest, outPath });
  },
};

/** Sender-side helper: read `len` bytes at `offset` from `path`. */
export async function readFileRange(
  path: string,
  offset: number,
  len: number
): Promise<ArrayBuffer> {
  const bytes = await invoke<number[] | ArrayBuffer>("read_file_range", {
    path,
    offset,
    len,
  });
  if (bytes instanceof ArrayBuffer) return bytes;
  return new Uint8Array(bytes).buffer;
}

/** Chunk a file on disk into a manifest (BLAKE3 hashes + offsets). */
export async function chunkFile(path: string): Promise<DeltaManifest> {
  return invoke<DeltaManifest>("chunk_file", { path });
}

/** Resolve VORP's receive directory (absolute path) from the Rust side. */
export async function getReceiveFolder(): Promise<string> {
  return invoke<string>("get_receive_folder");
}

/**
 * Receive a file from a peer that may speak delta OR the legacy engine.
 *
 * Sets a one-shot router on every channel that peeks the first byte of
 * the first incoming message:
 *   - 0x10 (delta MANIFEST) → run deltaReceive, the chunkstore handles
 *     dedup and `chunk_assemble` writes the output file.
 *   - anything else → tear down the routers and hand the channels to
 *     the legacy engine via receiveFileStreamed. The first message is
 *     re-fired onto the engine's freshly-attached handler so no bytes
 *     are lost.
 *
 * Net effect: new clients dedupe automatically; old clients (or new
 * clients with a path-less File like a clipboard paste) fall through
 * to the engine path unchanged.
 */
export interface RoutedReceiveResult {
  fileName: string;
  fileSize: number;
  mode: "delta" | "engine";
  savedPath?: string;
}

export function receiveWithRouting(opts: {
  channels: RTCDataChannel[];
  sink: ChunkSink;
  receiveFolder: string;
  onProgress?: (p: { percent: number }) => void;
}): Promise<RoutedReceiveResult> {
  return new Promise((resolve, reject) => {
    let decided = false;
    const channels = opts.channels;

    const decide = (sourceCh: RTCDataChannel, firstBuf: ArrayBuffer) => {
      if (decided) return;
      decided = true;
      // Clear our routers — whichever handler we delegate to will install
      // its own. Important: clear ALL channels so engine/delta own their
      // own routing from here on.
      for (const c of channels) c.onmessage = null;

      const t = firstBuf.byteLength >= 1 ? new DataView(firstBuf).getUint8(0) : 0;

      if (t === 0x10) {
        // Delta path. The protocol is single-channel; the other 3 stay
        // idle for this transfer.
        deltaReceive({
          channel: channels[0] as unknown as Parameters<typeof deltaReceive>[0]["channel"],
          store: tauriDeltaStore,
          outPath: (m) => joinPath(opts.receiveFolder, m.fileName),
          onProgress: (p) => opts.onProgress?.({ percent: Math.round(p.pct) }),
          firstMessage: firstBuf,
        }).then(
          (r) =>
            resolve({
              fileName: r.fileName,
              fileSize: r.fileSize,
              mode: "delta",
              savedPath: r.savedPath,
            }),
          reject
        );
        return;
      }

      // Engine path. receiveFileStreamed constructs an EngineReceiver
      // which attaches its own onmessage on every channel. Once that's
      // done, re-fire the first message we already consumed so no bytes
      // are lost.
      receiveFileStreamed({
        channels,
        sink: opts.sink,
        onProgress: (p) => opts.onProgress?.({ percent: Math.round(p.percent) }),
      }).then(
        (r) =>
          resolve({
            fileName: r.meta.name,
            fileSize: r.meta.size,
            mode: "engine",
          }),
        reject
      );
      // Engine attaches handlers synchronously in its constructor; the
      // promise above hasn't resolved yet, but onmessage is already
      // installed by the time receiveFileStreamed's first `await` yields.
      // Re-fire on the next microtask so the engine handler is in place.
      queueMicrotask(() => {
        try {
          (sourceCh.onmessage as ((ev: MessageEvent) => void) | null)?.(
            new MessageEvent("message", { data: firstBuf })
          );
        } catch (e) {
          console.warn("[delta-router] engine re-fire failed:", e);
        }
      });
    };

    // Install a one-shot router on every channel. The first message that
    // arrives on ANY channel decides the mode.
    for (const c of channels) {
      c.binaryType = "arraybuffer";
      c.onmessage = (e) => {
        const data = e.data;
        let buf: ArrayBuffer;
        if (data instanceof ArrayBuffer) buf = data;
        else if (ArrayBuffer.isView(data))
          buf = data.buffer.slice(
            data.byteOffset,
            data.byteOffset + data.byteLength
          ) as ArrayBuffer;
        else return;
        decide(c, buf);
      };
    }
  });
}

function joinPath(dir: string, name: string): string {
  // Windows accepts both; pick whichever the dir already uses.
  const sep = dir.includes("\\") ? "\\" : "/";
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}

