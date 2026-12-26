// Host relay tests: this process plays Chrome (stdio) and a Pi client (socket).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BrowserClient } from "../shared/client.mjs";
import { FrameDecoder, encodeFrame } from "../shared/framing.mjs";
import { assertSecureSocket, listSockets } from "../shared/paths.mjs";

const hostScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "host", "host.mjs");
const dir = fs.mkdtempSync("/tmp/pib-");
let host;
const fromHost = [];
const waiters = [];

function nextFromHost(predicate) {
  const index = fromHost.findIndex(predicate);
  if (index >= 0) return Promise.resolve(fromHost.splice(index, 1)[0]);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("host sent nothing matching")), 3000);
    waiters.push({ predicate, resolve: (message) => (clearTimeout(timer), resolve(message)) });
  });
}

const toHost = (message) => host.stdin.write(encodeFrame(message));

before(async () => {
  host = spawn(process.execPath, [hostScript, "chrome-extension://test/"], { env: { ...process.env, PI_BROWSER_DIR: dir }, stdio: ["pipe", "pipe", "inherit"] });
  const decoder = new FrameDecoder((message) => {
    const index = waiters.findIndex((waiter) => waiter.predicate(message));
    if (index >= 0) waiters.splice(index, 1)[0].resolve(message);
    else fromHost.push(message);
  });
  host.stdout.on("data", (chunk) => decoder.push(chunk));
  toHost({ type: "hello", version: "test" });
  await nextFromHost((message) => message.type === "hello_ack");
});

after(() => host.kill());

test("framing survives split and coalesced chunks", () => {
  const seen = [];
  const decoder = new FrameDecoder((message) => seen.push(message));
  const bytes = Buffer.concat([encodeFrame({ a: 1 }), encodeFrame({ b: "é".repeat(500) })]);
  for (let i = 0; i < bytes.length; i += 7) decoder.push(bytes.subarray(i, i + 7));
  assert.deepEqual(seen, [{ a: 1 }, { b: "é".repeat(500) }]);
});

test("oversized frame is rejected", () => {
  let error;
  const decoder = new FrameDecoder(() => {}, (e) => (error = e), 16);
  decoder.push(encodeFrame({ long: "x".repeat(100) }));
  assert.match(error.message, /invalid frame length/);
});

test("socket and directory are private", () => {
  const [socket] = listSockets(dir);
  assert.equal(path.basename(socket), `${host.pid}.sock`);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
  assertSecureSocket(socket);
  fs.chmodSync(dir, 0o755);
  assert.throws(() => assertSecureSocket(socket), /accessible to other users/);
  fs.chmodSync(dir, 0o700);
});

test("requests are routed to the extension and answered by id, per client", async () => {
  const a = new BrowserClient(listSockets(dir)[0]);
  const b = new BrowserClient(listSockets(dir)[0]);
  await a.open();
  await b.open();
  const callA = a.call("ping", { from: "a" });
  const callB = b.call("ping", { from: "b" });
  const reqA = await nextFromHost((m) => m.type === "request" && m.params.from === "a");
  const reqB = await nextFromHost((m) => m.type === "request" && m.params.from === "b");
  assert.notEqual(reqA.clientId, reqB.clientId);
  // Answer out of order; each client must get its own result.
  toHost({ type: "response", id: reqB.id, result: "for-b" });
  toHost({ type: "response", id: reqA.id, error: { code: "nope", message: "for-a", data: { origin: "https://x.test" } } });
  assert.equal(await callB, "for-b");
  await assert.rejects(callA, (error) => error.code === "nope" && error.data.origin === "https://x.test");

  const info = await a.call("host.info");
  assert.equal(info.pid, host.pid);

  a.close();
  const gone = await nextFromHost((m) => m.type === "client_disconnected");
  assert.equal(gone.clientId, reqA.clientId);
  b.close();
});

test("a request Chrome would reject for size fails fast", async () => {
  const client = new BrowserClient(listSockets(dir)[0]);
  await client.open();
  await assert.rejects(client.call("page.evaluate", { expression: "x".repeat(1024 * 1024) }), (error) => error.code === "request_too_large");
  client.close();
});

test("connect reports not_connected when no host socket exists", async () => {
  const lonely = fs.mkdtempSync("/tmp/pib-");
  await assert.rejects(BrowserClient.connect({ dir: lonely }), (error) => error.code === "not_connected");
});
