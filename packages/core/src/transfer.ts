/**
 * transfer.ts
 *
 * Thin wrapper around the high-performance engine (EngineSender / EngineReceiver).
 * Keeps the same external API used throughout the app.
 */

import { EngineSender, EngineReceiver, type EngineProgress, type ReceiverProgress, type ChunkSink } from "./engine.js";

export type { ChunkSink } from "./engine.js";

export interface FileMetadata {
  name: string;
  size: number;
  mimeType: string;
  chunkCount: number;
  chunkSize: number;
  channelCount: number;
}

export interface TransferProgress {
  chunksCompleted: number;
  totalChunks: number;
  bytesTransferred: number;
  totalBytes: number;
  percent: number;
}

export type ProgressCallback = (progress: TransferProgress) => void;

export interface SendOptions {
  file: File | { name: string; size: number; type: string; arrayBuffer(): Promise<ArrayBuffer> };
  channels: RTCDataChannel[];
  onProgress?: ProgressCallback;
  /** Optional: send chunks on at most this many channels. Use 1 on very slow
   *  links (~100-300 kbps); leave unset for normal links. */
  maxChannels?: number;
  /** Optional: per-channel send-buffer cap in bytes (default 1 MB). */
  highWater?: number;
  /** Optional: base stall timeout in ms (default 30 s; grows automatically on
   *  slow links). 0 disables it. */
  stallTimeoutMs?: number;
}

export interface SendResult {
  done: true;
}

export async function sendFile({ file, channels, onProgress, maxChannels, highWater, stallTimeoutMs }: SendOptions): Promise<SendResult> {
  const progressAdapter = onProgress
    ? (p: EngineProgress) => {
        const percent = p.total > 0 ? Math.round((p.bytesSent / p.total) * 100) : 0;
        onProgress({
          chunksCompleted: p.ackedChunks,
          totalChunks: p.totalChunks,
          bytesTransferred: p.bytesSent,
          totalBytes: p.total,
          percent,
        });
      }
    : undefined;

  const sender = new EngineSender(channels, progressAdapter, { maxChannels, highWater });
  await sender.send(file as File, stallTimeoutMs !== undefined ? { stallTimeoutMs } : undefined);
  return { done: true };
}

export interface ReceiveOptions {
  channels: RTCDataChannel[];
  onProgress?: ProgressCallback;
  /** Unused — kept for API compatibility */
  onMeta?: (meta: FileMetadata) => void;
  /** Unused — kept for API compatibility */
  bufferedMessages?: Map<RTCDataChannel, MessageEvent[]>;
}

export interface ReceiveResult {
  data: ArrayBuffer;
  meta: FileMetadata;
}

export function receiveFile({ channels, onProgress }: ReceiveOptions): Promise<ReceiveResult> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const progressAdapter = onProgress
      ? (p: ReceiverProgress) => {
          onProgress({
            chunksCompleted: p.chunksReceived,
            totalChunks: p.totalChunks,
            bytesTransferred: p.bytesReceived,
            totalBytes: p.total,
            percent: Math.round(p.pct),
          });
        }
      : undefined;

    // Reject if the sender disconnects before all chunks arrive
    channels.forEach(ch => {
      ch.addEventListener('close', () => {
        if (!settled) reject(new Error("Transfer interrupted: peer disconnected"));
      });
    });

    new EngineReceiver(channels, {
      onProgress: progressAdapter,
      onComplete: async (result) => {
        settled = true;
        try {
          if (!result.blob) throw new Error("receiveFile: engine returned no blob (sink mode mismatch?)");
          const data = await result.blob.arrayBuffer();
          resolve({
            data,
            meta: {
              name: result.fileName,
              size: result.fileSize,
              mimeType: "",
              chunkCount: 0,
              chunkSize: 0,
              channelCount: channels.length,
            },
          });
        } catch (err) {
          reject(err);
        }
      },
    });
  });
}

export interface ReceiveStreamedOptions {
  channels: RTCDataChannel[];
  /**
   * Sink that handles each chunk as it arrives. Caller is responsible for
   * the destination — typical implementation forwards to a Tauri command
   * that writes to disk via raw-binary IPC. See `recv_open`/`recv_write`/
   * `recv_close` in the desktop app.
   */
  sink: ChunkSink;
  onProgress?: ProgressCallback;
}

export interface ReceiveStreamedResult {
  savedPath: string;
  meta: FileMetadata;
}

/**
 * Streaming variant of receiveFile — never holds the assembled file in
 * JS memory. The sink is awaited on each chunk; final on-disk path is
 * returned. Use this for files large enough to threaten the JS heap
 * (above ~1 GB, conservatively).
 */
export function receiveFileStreamed({ channels, sink, onProgress }: ReceiveStreamedOptions): Promise<ReceiveStreamedResult> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const progressAdapter = onProgress
      ? (p: ReceiverProgress) => {
          onProgress({
            chunksCompleted: p.chunksReceived,
            totalChunks: p.totalChunks,
            bytesTransferred: p.bytesReceived,
            totalBytes: p.total,
            percent: Math.round(p.pct),
          });
        }
      : undefined;

    // Reject only once EVERY channel is gone (the engine keeps going on the
    // survivors), and never once all bytes are stored: the sender closes the
    // connection as soon as it sees the final ack, which is usually while
    // sink.close() is still flushing the file. Rejecting then made the app
    // abort the sink and delete a fully received file.
    const onClose = () => {
      if (settled || receiver.finishing) return;
      if (!channels.every(c => c.readyState === 'closed' || c.readyState === 'closing')) return;
      settled = true;
      receiver.stop();
      reject(new Error("Transfer interrupted: peer disconnected"));
    };
    channels.forEach(ch => ch.addEventListener('close', onClose));

    const receiver = new EngineReceiver(channels, {
      onProgress: progressAdapter,
      sink,
      // Disk full / write failed: the file is incomplete, never "received".
      onError: (err) => {
        if (settled) return;
        settled = true;
        const msg = err instanceof Error ? err.message : String(err);
        reject(new Error(`Couldn't save the file: ${msg}`));
      },
      onComplete: (result) => {
        if (settled) return;
        settled = true;
        if (!result.savedPath) {
          reject(new Error("receiveFileStreamed: engine returned no savedPath"));
          return;
        }
        resolve({
          savedPath: result.savedPath,
          meta: {
            name: result.fileName,
            size: result.fileSize,
            mimeType: "",
            chunkCount: 0,
            chunkSize: 0,
            channelCount: channels.length,
          },
        });
      },
    });
  });
}
