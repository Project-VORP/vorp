/**
 * Signaling client — connects to the WebSocket signaling server
 * to exchange WebRTC offers/answers/ICE candidates.
 */

export type SignalMessage =
  | { type: "create-room"; roomId: string }
  | { type: "join-room"; roomId: string }
  | { type: "offer"; sdp: RTCSessionDescriptionInit }
  | { type: "answer"; sdp: RTCSessionDescriptionInit }
  | { type: "ice-candidate"; candidate: RTCIceCandidateInit }
  | { type: "peer-joined" }
  | { type: "error"; message: string };

export type SignalHandler = (msg: SignalMessage) => void;

export class SignalingClient {
  private ws: WebSocket | null = null;
  private handlers: Set<SignalHandler> = new Set();
  private url: string;

  constructor(url: string) {
    this.url = url;
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);

      this.ws.onopen = () => resolve();
      this.ws.onerror = (e) => reject(e);

      this.ws.onmessage = (event) => {
        try {
          const msg: SignalMessage = JSON.parse(
            typeof event.data === "string" ? event.data : ""
          );
          this.handlers.forEach((h) => h(msg));
        } catch {
          // ignore malformed messages
        }
      };

      this.ws.onclose = () => {
        this.ws = null;
      };
    });
  }

  send(msg: SignalMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("Signaling socket not connected");
    }
    this.ws.send(JSON.stringify(msg));
  }

  onMessage(handler: SignalHandler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  disconnect(): void {
    this.ws?.close();
    this.ws = null;
  }
}
