// 4-byte little-endian length + UTF-8 JSON. Same framing for Chrome native messaging and the local socket.
import { MAX_FRAME } from "./constants.mjs";

export function encodeFrame(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export class FrameDecoder {
  constructor(onMessage, onError = () => {}, maxFrame = MAX_FRAME) {
    this.onMessage = onMessage;
    this.onError = onError;
    this.maxFrame = maxFrame;
    this.buffer = Buffer.alloc(0);
    this.failed = false;
  }

  push(chunk) {
    if (this.failed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (length === 0 || length > this.maxFrame) {
        this.failed = true;
        this.onError(new Error(`invalid frame length ${length}`));
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let message;
      try {
        message = JSON.parse(body.toString("utf8"));
      } catch (error) {
        this.onError(new Error(`invalid JSON frame: ${error.message}`));
        continue;
      }
      this.onMessage(message);
    }
  }
}
