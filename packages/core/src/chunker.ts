/**
 * Adaptive chunking engine.
 *
 * Chunk size scales with file size to minimize overhead on small files
 * and maximize throughput on large files:
 *   < 1MB   → 64KB chunks
 *   ≥ 1MB   → 256KB chunks
 *
 * Max is 256KB to stay within RTCDataChannel message size limits
 * (encrypted chunk + 4-byte header must fit browser SCTP limits).
 */

export const MIN_CHUNK_SIZE = 64 * 1024;       // 64KB
export const MAX_CHUNK_SIZE = 256 * 1024;       // 256KB

export function optimalChunkSize(fileSize: number): number {
  if (fileSize < 1024 * 1024) return MIN_CHUNK_SIZE;
  return MAX_CHUNK_SIZE;
}

/** Number of parallel DataChannels to use based on file size */
export function optimalParallelism(fileSize: number): number {
  if (fileSize < 1024 * 1024) return 1;         // < 1MB: single channel
  if (fileSize < 10 * 1024 * 1024) return 3;    // < 10MB: 3 channels
  if (fileSize < 100 * 1024 * 1024) return 5;   // < 100MB: 5 channels
  return 8;                                      // ≥ 100MB: 8 channels
}

export interface ChunkMeta {
  index: number;
  offset: number;
  size: number;
  total: number;
}

export function getChunkCount(fileSize: number, chunkSize: number): number {
  return Math.ceil(fileSize / chunkSize);
}

export function sliceChunk(
  data: ArrayBuffer,
  index: number,
  chunkSize: number
): { chunk: ArrayBuffer; meta: ChunkMeta } {
  const offset = index * chunkSize;
  const total = getChunkCount(data.byteLength, chunkSize);
  const end = Math.min(offset + chunkSize, data.byteLength);
  const chunk = data.slice(offset, end);

  return {
    chunk,
    meta: { index, offset, size: chunk.byteLength, total },
  };
}

export function reassemble(chunks: ArrayBuffer[], totalSize: number): ArrayBuffer {
  const result = new Uint8Array(totalSize);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(new Uint8Array(chunk), offset);
    offset += chunk.byteLength;
  }
  return result.buffer;
}
