#!/usr/bin/env node
// Native messaging host. Chrome spawns it; it relays between the extension (stdio) and local clients (unix socket).
// It holds no browser logic: requests are tagged with a client id and routed back by id.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { MAX_TO_CHROME, PROTOCOL_VERSION } from "../shared/constants.mjs";
import { FrameDecoder, encodeFrame } from "../shared/framing.mjs";
import { prepareSocketDir, socketDir } from "../shared/paths.mjs";

const dir = socketDir();
const socketPath = path.join(dir, `${process.pid}.sock`);
const logPath = path.join(dir, "host.log");

function log(level, message, data) {
  const line = `${JSON.stringify({ timestamp: new Date().toISOString(), level, message, data })}\n`;
  try {
    fs.appendFileSync(logPath, line, { mode: 0o600 });
  } catch {}
}

const clients = new Map(); // clientId -> socket
const pending = new Map(); // host request id -> { clientId, id }
let nextClientId = 1;
let nextRequestId = 1;
let extension = null;
let shuttingDown = false;

function toChrome(message) {
  const frame = encodeFrame(message);
  if (frame.length > MAX_TO_CHROME) return false;
  process.stdout.write(frame);
  return true;
}

function toClient(clientId, message) {
  const socket = clients.get(clientId);
  if (socket && !socket.destroyed) socket.write(encodeFrame(message));
}

function onChromeMessage(message) {
  switch (message?.type) {
    case "hello":
      extension = { version: message.version, userAgent: message.userAgent };
      toChrome({ type: "hello_ack", protocol: PROTOCOL_VERSION, pid: process.pid, clients: clients.size });
      break;
    case "response": {
      const route = pending.get(message.id);
      if (!route) return;
      pending.delete(message.id);
      toClient(route.clientId, message.error ? { id: route.id, error: message.error } : { id: route.id, result: message.result ?? null });
      break;
    }
    case "event":
      for (const clientId of message.clientId ? [message.clientId] : clients.keys()) toClient(clientId, { event: message.event, data: message.data });
      break;
    case "ping":
      toChrome({ type: "pong" });
      break;
    default:
      log("error", "unknown message from extension", { type: message?.type });
  }
}

function onClientMessage(clientId, message) {
  if (typeof message?.method !== "string" || message.id === undefined) return;
  if (message.method === "host.info") {
    toClient(clientId, { id: message.id, result: { pid: process.pid, protocol: PROTOCOL_VERSION, socketPath, extension } });
    return;
  }
  const id = nextRequestId++;
  pending.set(id, { clientId, id: message.id });
  if (!toChrome({ type: "request", id, clientId, method: message.method, params: message.params ?? {} })) {
    pending.delete(id);
    toClient(clientId, { id: message.id, error: { code: "request_too_large", message: "Request exceeds Chrome's 1 MB native messaging limit." } });
  }
}

function onClient(socket) {
  const clientId = nextClientId++;
  clients.set(clientId, socket);
  const decoder = new FrameDecoder(
    (message) => onClientMessage(clientId, message),
    (error) => {
      log("error", "bad frame from client", { clientId, error: error.message });
      socket.destroy();
    },
    MAX_TO_CHROME,
  );
  toChrome({ type: "client_connected", clientId });
  socket.on("data", (chunk) => decoder.push(chunk));
  socket.on("error", () => {});
  socket.on("close", () => {
    clients.delete(clientId);
    for (const [id, route] of pending) if (route.clientId === clientId) pending.delete(id);
    if (!shuttingDown) toChrome({ type: "client_disconnected", clientId });
  });
}

function shutdown(reason, code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const socket of clients.values()) socket.destroy();
  try {
    fs.rmSync(socketPath, { force: true });
  } catch {}
  if (code !== 0) log("error", "host exiting", { reason });
  process.exit(code);
}

try {
  prepareSocketDir(dir);
  try {
    if (fs.statSync(logPath).size > 1024 * 1024) fs.truncateSync(logPath);
  } catch {}
} catch (error) {
  log("error", "cannot prepare socket directory", { dir, error: error.message });
  process.exit(1);
}

const server = net.createServer(onClient);
server.on("error", (error) => shutdown(`socket server error: ${error.message}`, 1));
server.listen(socketPath, () => {
  try {
    fs.chmodSync(socketPath, 0o600);
  } catch (error) {
    shutdown(`cannot chmod socket: ${error.message}`, 1);
    return;
  }
  log("info", "host started", { pid: process.pid, socketPath, origin: process.argv[2] });
});

const chromeDecoder = new FrameDecoder(onChromeMessage, (error) => shutdown(`bad frame from Chrome: ${error.message}`, 1));
process.stdin.on("data", (chunk) => chromeDecoder.push(chunk));
process.stdin.on("end", () => shutdown("chrome disconnected"));
process.stdin.on("error", () => shutdown("stdin error"));
process.stdout.on("error", () => shutdown("stdout error"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("uncaughtException", (error) => shutdown(`uncaught: ${error.stack || error.message}`, 1));
