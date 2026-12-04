/**
 * WebRTC peer connection manager.
 * Supports multiple parallel DataChannels for concurrent chunk transfer.
 */

import type { SignalMessage, SignalHandler } from "./signaling.js";

export interface SignalingLike {
  send(msg: SignalMessage): void | Promise<void>;
  onMessage(handler: SignalHandler): () => void;
}

export interface PeerEvents {
  onDataChannel?: (channel: RTCDataChannel) => void;
  onConnectionStateChange?: (state: RTCPeerConnectionState) => void;
  onError?: (error: Error) => void;
}

const ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  {
    urls: "turn:openrelay.metered.ca:80",
    username: "openrelayproject",
    credential: "openrelayproject",
  },
  {
    urls: "turn:openrelay.metered.ca:443",
    username: "openrelayproject",
    credential: "openrelayproject",
  },
  {
    urls: "turn:openrelay.metered.ca:443?transport=tcp",
    username: "openrelayproject",
    credential: "openrelayproject",
  },
  {
    urls: "turns:openrelay.metered.ca:443",
    username: "openrelayproject",
    credential: "openrelayproject",
  },
];

export class PeerConnection {
  private pc: RTCPeerConnection;
  private signaling: SignalingLike;
  private events: PeerEvents;
  private cleanup: (() => void) | null = null;
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private hasRemoteDescription = false;

  constructor(signaling: SignalingLike, events: PeerEvents = {}, iceServers?: RTCIceServer[]) {
    this.signaling = signaling;
    this.events = events;
    this.pc = new RTCPeerConnection({ iceServers: iceServers ?? ICE_SERVERS });

    this.pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.signaling.send({
          type: "ice-candidate",
          candidate: e.candidate.toJSON(),
        });
      }
    };

    this.pc.onconnectionstatechange = () => {
      this.events.onConnectionStateChange?.(this.pc.connectionState);
    };

    this.pc.ondatachannel = (e) => {
      this.events.onDataChannel?.(e.channel);
    };

    this.cleanup = this.signaling.onMessage(async (msg) => {
      try {
        if (msg.type === "offer") {
          await this.pc.setRemoteDescription(msg.sdp);
          this.hasRemoteDescription = true;
          await this.drainCandidates();
          const answer = await this.pc.createAnswer();
          await this.pc.setLocalDescription(answer);
          this.signaling.send({ type: "answer", sdp: answer });
        } else if (msg.type === "answer") {
          await this.pc.setRemoteDescription(msg.sdp);
          this.hasRemoteDescription = true;
          await this.drainCandidates();
        } else if (msg.type === "ice-candidate") {
          if (this.hasRemoteDescription) {
            await this.pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
          } else {
            this.pendingCandidates.push(msg.candidate);
          }
        }
      } catch (err) {
        this.events.onError?.(err as Error);
      }
    });
  }

  private async drainCandidates() {
    for (const c of this.pendingCandidates) {
      await this.pc.addIceCandidate(new RTCIceCandidate(c));
    }
    this.pendingCandidates = [];
  }

  /**
   * Sender: create N parallel DataChannels and send an offer.
   * Channel 0 is the control channel (metadata, done signals).
   * Channels 1..N-1 are data channels for parallel chunk transfer.
   */
  async createOffer(channelCount = 1): Promise<RTCDataChannel[]> {
    const channels: RTCDataChannel[] = [];

    for (let i = 0; i < channelCount; i++) {
      const label = i === 0 ? "vorp-control" : `vorp-data-${i}`;
      const channel = this.pc.createDataChannel(label, {
        ordered: false,
        maxRetransmits: 0,
      });
      channel.binaryType = "arraybuffer";
      channels.push(channel);
    }

    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    this.signaling.send({ type: "offer", sdp: offer });

    return channels;
  }

  get connectionState(): RTCPeerConnectionState {
    return this.pc.connectionState;
  }

  close(): void {
    this.cleanup?.();
    this.pc.close();
  }
}
