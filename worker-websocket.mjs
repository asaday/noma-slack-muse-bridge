// The pinned muse-client uses the ws event/callback API. Workers upgrades via fetch.
export default class WorkerWebSocket {
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;
  #handlers = new Map();
  #socket;
  #abort = new AbortController();

  constructor(url, options) {
    void this.#connect(url, options);
  }

  on(event, handler) {
    this.#handlers.set(event, handler);
  }

  #emit(event, ...args) {
    this.#handlers.get(event)?.(...args);
  }

  async #connect(url, options) {
    try {
      const response = await fetch(url.replace(/^wss:/, "https:"), {
        headers: { ...options.headers, Upgrade: "websocket" },
        redirect: "manual",
        signal: AbortSignal.any([
          this.#abort.signal,
          AbortSignal.timeout(options.handshakeTimeout),
        ]),
      });
      if (!response.webSocket) {
        await response.body?.cancel();
        this.#emit("unexpected-response", null, {
          statusCode: response.status,
          resume() {},
        });
        return;
      }
      const socket = (this.#socket = response.webSocket);
      socket.binaryType = "arraybuffer";
      socket.addEventListener("message", ({ data }) => {
        if (
          data instanceof ArrayBuffer &&
          data.byteLength > options.maxPayload
        ) {
          this.#emit("error");
          return;
        }
        this.#emit("message", data, data instanceof ArrayBuffer);
      });
      socket.addEventListener("close", () => {
        this.readyState = 3;
        this.#emit("close");
      });
      socket.addEventListener("error", () => this.#emit("error"));
      socket.accept();
      if (this.#abort.signal.aborted) {
        socket.close();
        return;
      }
      this.readyState = WorkerWebSocket.OPEN;
      this.#emit("open");
    } catch {
      if (!this.#abort.signal.aborted) this.#emit("error");
    }
  }

  send(data, callback) {
    try {
      this.#socket.send(data);
    } catch (error) {
      if (!callback) throw error;
      callback(error);
      return;
    }
    callback?.();
  }

  ping() {
    // Workers handles WebSocket control frames internally. Liveness is bounded by SDK request deadlines.
    if (this.#socket?.readyState === WorkerWebSocket.OPEN) this.#emit("pong");
  }

  terminate() {
    this.readyState = 3;
    this.#abort.abort();
    this.#socket?.close();
  }
}
