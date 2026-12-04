export { optimalChunkSize, optimalParallelism, getChunkCount, sliceChunk, reassemble } from "./chunker.js";
export type { ChunkMeta } from "./chunker.js";

export { generateKey, exportKey, importKey, encrypt, decrypt } from "./crypto.js";

export { SignalingClient } from "./signaling.js";
export type { SignalMessage, SignalHandler } from "./signaling.js";

export { PeerConnection } from "./peer.js";
export type { PeerEvents, SignalingLike } from "./peer.js";

export { sendFile, receiveFile, receiveFileStreamed } from "./transfer.js";
export type {
  FileMetadata,
  TransferProgress,
  ProgressCallback,
  SendOptions,
  SendResult,
  ReceiveOptions,
  ReceiveResult,
  ReceiveStreamedOptions,
  ReceiveStreamedResult,
  ChunkSink,
} from "./transfer.js";


export { runSenderOnPort, bridgeSend } from "./engineWorkerBridge.js";
export type { Port, BridgeSendOpts } from "./engineWorkerBridge.js";
export type { ChannelLike } from "./engine.js";

export { deltaSend, deltaReceive, isDeltaMessage } from "./delta.js";
export type {
  DeltaManifest,
  DeltaChunkRef,
  DeltaStore,
  DeltaChannel,
  DeltaProgress,
  DeltaSendOptions,
  DeltaSendResult,
  DeltaReceiveOptions,
  DeltaReceiveResult,
} from "./delta.js";

export {
  AdaptiveBandit,
  getAgent,
  saveAgent,
  probeNetworkContext,
  CHUNK_SIZES,
  PARALLELISM_LEVELS,
} from "./adaptive.js";
export type { Action, NetworkContext, Observation } from "./adaptive.js";
