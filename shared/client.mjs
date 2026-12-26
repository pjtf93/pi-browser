// Client side of the bridge: connects to the native host's socket and speaks {id, method, params}.
import { EventEmitter } from "node:events";
import net from "node:net";
import { FrameDecoder, encodeFrame } from "./framing.mjs";
import { MAX_TO_CHROME } from "./constants.mjs";
import { assertSecureSocket, listSockets, socketDir } from "./paths.mjs";

export class BrowserError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = "BrowserError";
    this.code = code;
    this.data = data;
  }
}

export class BrowserClient extends EventEmitter {
  constructor(socketPath) {
    super();
    this.socketPath = socketPath;
    this.socket = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.info = null;
  }

  /** Try each live socket (newest first) and return the first whose extension answers a ping. */
  static async connect({ dir = socketDir(), timeoutMs = 3000 } = {}) {
    const failures = [];
    for (const file of listSockets(dir)) {
      const client = new BrowserClient(file);
      try {
        assertSecureSocket(file);
        await client.open(timeoutMs);
        client.info = await client.call("ping", {}, { timeoutMs });
        return client;
      } catch (error) {
        failures.push(`${file}: ${error.message}`);
        client.close();
      }
    }
    throw new BrowserError(
      "not_connected",
      failures.length
        ? `Pi Browser host did not answer (${failures.join("; ")}).`
        : "Pi Browser is not connected: no native host socket found. Chrome must be running with the Pi Browser extension enabled.",
    );
  }

  open(timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.socketPath);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("connect timed out"));
      }, timeoutMs);
      const decoder = new FrameDecoder(
        (message) => this.#onMessage(message),
        () => socket.destroy(),
      );
      socket.once("connect", () => {
        clearTimeout(timer);
        this.socket = socket;
        resolve();
      });
      socket.on("data", (chunk) => decoder.push(chunk));
      socket.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      socket.on("close", () => this.#onClose());
    });
  }

  #onMessage(message) {
    if (message.event) {
      this.emit("event", message);
      return;
    }
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    entry.done();
    if (message.error) entry.reject(new BrowserError(message.error.code || "error", message.error.message || "browser error", message.error.data));
    else entry.resolve(message.result);
  }

  #onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      entry.done();
      entry.reject(new BrowserError("disconnected", "Connection to Chrome was lost (browser or extension stopped)."));
    }
    this.pending.clear();
    this.emit("close");
  }

  call(method, params = {}, { timeoutMs = 60000, signal } = {}) {
    if (this.closed || !this.socket) return Promise.reject(new BrowserError("disconnected", "Not connected to Chrome."));
    if (signal?.aborted) return Promise.reject(new BrowserError("aborted", "Aborted."));
    const id = this.nextId++;
    const frame = encodeFrame({ id, method, params });
    if (frame.length > MAX_TO_CHROME - 1024) return Promise.reject(new BrowserError("request_too_large", "Request exceeds Chrome's 1 MB native messaging limit."));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        done();
        reject(new BrowserError("timeout", `${method} timed out after ${timeoutMs} ms.`));
      }, timeoutMs);
      const onAbort = () => {
        this.pending.delete(id);
        done();
        reject(new BrowserError("aborted", "Aborted."));
      };
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { resolve, reject, done });
      this.socket.write(frame);
    });
  }

  close() {
    this.socket?.destroy();
    this.#onClose();
  }
}
