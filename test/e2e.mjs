#!/usr/bin/env node
// End-to-end: real Chromium + the unpacked extension + the real native host, driven through the socket client.
// Uses a throwaway profile and socket directory; never touches the user's Chrome.
// Usage: node test/e2e.mjs [--headed]   (PI_BROWSER_TEST_CHROME overrides the browser binary)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const work = fs.mkdtempSync("/tmp/pib-e2e-");
const profile = path.join(work, "profile");
process.env.PI_BROWSER_DIR = path.join(work, "pi");
process.env.PI_BROWSER_MANIFEST_DIRS = path.join(profile, "NativeMessagingHosts");

const { install } = await import("../scripts/install.mjs");
const { BrowserClient } = await import("../shared/client.mjs");

function findChrome() {
  if (process.env.PI_BROWSER_TEST_CHROME) return process.env.PI_BROWSER_TEST_CHROME;
  const cache = path.join(os.homedir(), "Library/Caches/ms-playwright");
  const builds = fs.existsSync(cache) ? fs.readdirSync(cache).filter((name) => /^chromium-\d+$/.test(name)).sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1])) : [];
  for (const build of builds) {
    for (const arch of ["chrome-mac-arm64", "chrome-mac"]) {
      for (const app of ["Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing", "Chromium.app/Contents/MacOS/Chromium"]) {
        const binary = path.join(cache, build, arch, app);
        if (fs.existsSync(binary)) return binary;
      }
    }
  }
  throw new Error("No Chrome for Testing found; set PI_BROWSER_TEST_CHROME.");
}

const fixture = fs.readFileSync(path.join(root, "test/fixture.html"));
const server = http.createServer((request, response) => {
  if (request.url.startsWith("/api/echo")) {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      response.setHeader("set-cookie", "sid=secret123; HttpOnly; Path=/");
      response.end(JSON.stringify({ ok: true, got: JSON.parse(body) }));
    });
    return;
  }
  if (request.url === "/redirect") {
    response.writeHead(302, { location: "/second" }).end();
    return;
  }
  if (request.url === "/frame") {
    response.setHeader("content-type", "text/html");
    response.end("<script>fetch('/frame-data')</script>frame");
    return;
  }
  if (request.url === "/frame-data") {
    response.setHeader("content-type", "text/plain");
    response.end("from the cross-origin frame");
    return;
  }
  response.setHeader("content-type", "text/html");
  response.end(request.url === "/second" ? "<title>Second</title><h1>Second page</h1>" : fixture);
});
// Minimal WebSocket endpoint: accept, then answer the first frame with one unmasked text frame.
server.on("upgrade", (request, socket) => {
  const accept = crypto.createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.once("data", () => socket.write(Buffer.concat([Buffer.from([0x81, 4]), Buffer.from("pong")])));
  socket.on("error", () => {});
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
// A second, non-loopback origin served by the same server.
const foreign = `http://drift.test:${server.address().port}`;

install();
const headed = process.argv.includes("--headed");
const chrome = spawn(
  findChrome(),
  [`--user-data-dir=${profile}`, `--load-extension=${path.join(root, "extension")}`, "--no-first-run", "--use-mock-keychain", "--host-resolver-rules=MAP drift.test 127.0.0.1", "--no-default-browser-check", "--disable-search-engine-choice-screen", ...(headed ? [] : ["--headless=new"]), "about:blank"],
  { stdio: "ignore", env: process.env },
);

let client;
let failed = false;
const step = async (name, fn) => {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed = true;
    console.log(`FAIL ${name}\n     ${String(error.stack || error).split("\n").slice(0, 6).join("\n     ")}`);
  }
};
const refOf = (tree, pattern) => {
  const line = tree.split("\n").find((candidate) => pattern.test(candidate));
  assert.ok(line, `no snapshot line matching ${pattern}\n${tree}`);
  return /\[ref=(e\d+)\]/.exec(line)[1];
};

try {
  for (let attempt = 0; attempt < 60 && !client; attempt++) {
    client = await BrowserClient.connect({ timeoutMs: 1000 }).catch(() => null);
    if (!client) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!client) throw new Error(`extension never connected; host log:\n${fs.existsSync(path.join(work, "pi/host.log")) ? fs.readFileSync(path.join(work, "pi/host.log"), "utf8") : "(no host log: Chrome did not start the host)"}`);
  console.log(`connected: extension v${client.info.version} ${client.info.extensionId}`);

  let tabId;
  let tree;
  await step("methods need a session", async () => {
    await assert.rejects(client.call("tabs.list"), (error) => error.code === "no_session");
    await client.call("session.start", { sessionId: "e2e", name: "e2e" });
  });
  await step("non-http(s) URLs are refused", async () => {
    await assert.rejects(client.call("tabs.open", { url: "file:///etc/hosts" }), (error) => error.code === "restricted_page");
  });
  await step("open a tab on loopback and list it", async () => {
    const opened = await client.call("tabs.open", { url: `${base}/` });
    assert.equal(opened.title, "Pi Browser Fixture");
    tabId = opened.tabId;
    const { tabs } = await client.call("tabs.list");
    assert.deepEqual(tabs.map((tab) => [tab.tabId, tab.openedByPi]), [[tabId, true]]);
  });
  await step("snapshot exposes refs", async () => {
    ({ tree } = await client.call("page.snapshot", { tabId }));
    assert.match(tree, /heading "Fixture"/);
    assert.match(tree, /textbox "Name".*\[ref=e\d+\]/);
    const compact = await client.call("page.snapshot", { tabId, mode: "interactive" });
    assert.ok(!compact.tree.includes("nothing yet"));
    tree = compact.tree;
  });
  await step("fill replaces, select picks, click submits", async () => {
    const result = await client.call("page.act", {
      tabId,
      steps: [
        { action: "fill", ref: refOf(tree, /textbox "Name"/), text: "Pablo" },
        { action: "select", ref: refOf(tree, /combobox "Color"/), text: "Green" },
        { action: "click", ref: refOf(tree, /button "Greet"/) },
      ],
    });
    assert.equal(result.failed, undefined, JSON.stringify(result));
    const { value } = await client.call("page.evaluate", { tabId, expression: "document.getElementById('out').textContent" });
    assert.equal(value, "hello Pablo / g");
  });
  await step("console and network are captured", async () => {
    const { messages } = await client.call("page.console", { tabId });
    assert.ok(messages.some((message) => message.text.includes("submitted Pablo")), JSON.stringify(messages));
    const { requests } = await client.call("page.network", { tabId, filter: "127.0.0.1" });
    assert.ok(requests.some((request) => request.status === 200));
  });
  const networkOf = async (params) => (await client.call("page.network", { tabId, ...params })).requests;
  await step("network: document load has headers and body", async () => {
    const [doc] = await networkOf({ type: "Document", filter: base });
    assert.equal(doc.status, 200);
    assert.ok(doc.size > 0 && doc.durationMs >= 0, JSON.stringify(doc));
    const detail = await client.call("page.request", { tabId, id: doc.id });
    assert.match(detail.requestHeaders["User-Agent"], /Chrome/);
    assert.equal(detail.responseHeaders["content-type"], "text/html");
    assert.match(detail.body, /<title>Pi Browser Fixture<\/title>/);
    assert.equal(detail.base64, false);
    for (const leaked of ["key", "requestId", "sessionId"]) assert.ok(!(leaked in detail), leaked);
  });
  await step("network: fetch has request body, response body, cookies both ways", async () => {
    await client.call("page.act", { tabId, steps: [{ action: "click", ref: refOf(tree, /button "Call API"/) }, { action: "wait", ms: 300 }, { action: "click", ref: refOf(tree, /button "Call API"/) }, { action: "wait", ms: 300 }] });
    const calls = await networkOf({ filter: "/api/echo" });
    assert.equal(calls.length, 2, JSON.stringify(calls));
    assert.deepEqual([calls[0].method, calls[0].status, calls[0].type], ["POST", 200, "Fetch"]);
    const first = await client.call("page.request", { tabId, id: calls[0].id });
    assert.equal(first.postData, '{"hello":"world"}');
    assert.equal(first.requestHeaders["x-test"], "yes");
    assert.deepEqual(JSON.parse(first.body), { ok: true, got: { hello: "world" } });
    assert.match(first.responseHeaders["set-cookie"], /sid=secret123/);
    const second = await client.call("page.request", { tabId, id: calls[1].id });
    assert.match(second.requestHeaders.Cookie, /sid=secret123/);
  });
  await step("network: cross-origin iframe traffic is recorded", async () => {
    const frameDocs = (await networkOf({ type: "Document" })).filter((request) => request.url.endsWith("/frame"));
    assert.equal(frameDocs.length, 1, JSON.stringify(frameDocs));
    assert.equal((await client.call("page.request", { tabId, id: frameDocs[0].id })).body, "<script>fetch('/frame-data')</script>frame");
    const [frameData] = await networkOf({ filter: "/frame-data" });
    assert.ok(frameData, JSON.stringify(await networkOf({})));
    assert.equal((await client.call("page.request", { tabId, id: frameData.id })).body, "from the cross-origin frame");
  });
  await step("network: WebSocket frames in both directions", async () => {
    await client.call("page.act", { tabId, steps: [{ action: "click", ref: refOf(tree, /button "Open socket"/) }, { action: "wait", ms: 500 }] });
    const [socket] = await networkOf({ type: "WebSocket" });
    assert.deepEqual([socket.method, socket.status, socket.frames], ["WS", 101, 2], JSON.stringify(socket));
    const detail = await client.call("page.request", { tabId, id: socket.id });
    assert.deepEqual(detail.frames.map((frame) => [frame.direction, frame.data]), [["sent", "ping from page"], ["received", "pong"]]);
    assert.ok(!("body" in detail) && !("bodyError" in detail));
  });
  await step("network: fetch bodies survive the turn ending; other bodies report why they are gone", async () => {
    const [call] = await networkOf({ filter: "/api/echo" });
    const [doc] = await networkOf({ type: "Document", filter: base });
    await client.call("turn.end");
    const kept = await client.call("page.request", { tabId, id: call.id });
    assert.deepEqual(JSON.parse(kept.body).got, { hello: "world" });
    assert.equal(kept.postData, '{"hello":"world"}');
    const gone = await client.call("page.request", { tabId, id: doc.id });
    assert.equal(gone.body, undefined);
    assert.match(gone.bodyError, /stopped observing/);
    assert.equal(gone.responseHeaders["content-type"], "text/html");
    await assert.rejects(client.call("page.request", { tabId, id: "r99999" }), (error) => error.code === "no_request");
  });
  await step("network: redirects keep both hops; clear empties the log", async () => {
    await client.call("page.navigate", { tabId, url: `${base}/redirect` });
    const hops = (await networkOf({ type: "Document" })).filter((request) => /\/(redirect|second)$/.test(request.url)).slice(-2);
    assert.deepEqual(hops.map((hop) => [new URL(hop.url).pathname, hop.status]), [["/redirect", 302], ["/second", 200]]);
    assert.equal((await client.call("page.request", { tabId, id: hops[0].id })).responseHeaders.location ?? (await client.call("page.request", { tabId, id: hops[0].id })).responseHeaders.Location, "/second");
    await client.call("page.network", { tabId, clear: true });
    assert.equal((await client.call("page.network", { tabId })).total, 0);
    await client.call("page.navigate", { tabId, url: `${base}/` });
    ({ tree } = await client.call("page.snapshot", { tabId, mode: "interactive" }));
  });
  await step("offscreen element is scrolled to and clicked", async () => {
    await client.call("page.act", { tabId, steps: [{ action: "click", ref: refOf(tree, /button "Far button"/) }] });
    const { text } = await client.call("page.text", { tabId });
    assert.match(text, /far clicked/);
  });
  await step("scroll moves the page and reports position", async () => {
    const down = await client.call("page.act", { tabId, steps: [{ action: "scroll", deltaY: -99999 }, { action: "scroll", deltaY: 400 }] });
    assert.match(down.results[1], /scrolled page to 400 of/);
    const up = await client.call("page.act", { tabId, steps: [{ action: "scroll", deltaY: -5000 }, { action: "scroll", deltaY: -100 }] });
    assert.match(up.results[1], /did not scroll/);
  });
  await step("stale ref and bad step stop the batch", async () => {
    const result = await client.call("page.act", { tabId, steps: [{ action: "click", ref: "e99999" }, { action: "wait", ms: 10 }] });
    assert.equal(result.failed.code, "stale_ref");
    assert.equal(result.results.length, 0);
  });
  await step("dialog blocks actions until handled", async () => {
    await client.call("page.act", { tabId, steps: [{ action: "scroll", deltaY: -5000 }] });
    const fresh = await client.call("page.snapshot", { tabId, mode: "interactive" });
    const opened = await client.call("page.act", { tabId, steps: [{ action: "click", ref: refOf(fresh.tree, /button "Alert"/) }] });
    assert.equal(opened.dialog?.message, "boo", JSON.stringify(opened));
    assert.match(opened.results[0], /opened a alert dialog/);
    const blocked = await client.call("page.act", { tabId, steps: [{ action: "press", key: "Tab" }] });
    assert.equal(blocked.failed.code, "dialog_open");
    await assert.rejects(client.call("page.text", { tabId }), (error) => error.code === "dialog_open");
    const handled = await client.call("page.act", { tabId, steps: [{ action: "dialog", accept: true }] });
    assert.equal(handled.failed, undefined, JSON.stringify(handled));
  });
  await step("screenshot returns a JPEG", async () => {
    const shot = await client.call("page.screenshot", { tabId });
    assert.equal(Buffer.from(shot.data, "base64").subarray(0, 3).toString("hex"), "ffd8ff");
    assert.ok(shot.width > 100 && shot.height > 100);
  });
  await step("clicking a link navigates and clears refs", async () => {
    const fresh = await client.call("page.snapshot", { tabId, mode: "interactive" });
    const link = refOf(fresh.tree, /link "Second page"/);
    const result = await client.call("page.act", { tabId, steps: [{ action: "click", ref: link }] });
    assert.match(result.results[0], /page navigated/);
    assert.equal(result.title, "Second");
    const stale = await client.call("page.act", { tabId, steps: [{ action: "click", ref: link }] });
    assert.equal(stale.failed.code, "stale_ref");
    const back = await client.call("page.navigate", { tabId, action: "back" });
    assert.equal(back.title, "Pi Browser Fixture");
  });
  await step("a failed navigation reports the network error", async () => {
    await assert.rejects(client.call("page.navigate", { tabId, url: "http://example.test/" }), (error) => error.code === "navigation_failed");
    await assert.rejects(client.call("page.navigate", { tabId, url: "file:///etc/hosts" }), (error) => error.code === "restricted_page");
  });
  await step("any http(s) origin works without approval, including after the page moves itself", async () => {
    const moved = await client.call("page.navigate", { tabId, url: `${foreign}/` });
    assert.equal(moved.title, "Pi Browser Fixture");
    await client.call("page.navigate", { tabId, url: `${base}/` });
    await client.call("page.evaluate", { tabId, expression: `void setTimeout(() => { location.href = '${foreign}/second' }, 50)` });
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.match((await client.call("page.text", { tabId })).text, /Second page/);
    const acted = await client.call("page.act", { tabId, steps: [{ action: "press", key: "Tab" }] });
    assert.equal(acted.failed, undefined, JSON.stringify(acted));
    await client.call("page.navigate", { tabId, url: `${base}/` });
  });
  await step("user tabs: only visible via list_all, claim is not close-able, release keeps it open", async () => {
    await client.call("tabs.open", { url: `${base}/second` }).then((tab) => client.call("tabs.release", { tabId: tab.tabId }).then(() => tab));
    const { tabs } = await client.call("tabs.list", { scope: "all" });
    const userTab = tabs.find((tab) => tab.url.endsWith("/second") && !tab.controlled);
    assert.ok(userTab, JSON.stringify(tabs));
    await assert.rejects(client.call("page.text", { tabId: userTab.tabId }), (error) => error.code === "not_your_tab");
    await client.call("tabs.claim", { tabId: userTab.tabId });
    assert.match((await client.call("page.text", { tabId: userTab.tabId })).text, /Second page/);
    await assert.rejects(client.call("tabs.close", { tabId: userTab.tabId }), (error) => error.code === "not_allowed");
  });
  await step("a second session cannot touch this session's tab", async () => {
    const other = await BrowserClient.connect();
    await other.call("session.start", { sessionId: "other" });
    await assert.rejects(other.call("page.text", { tabId }), (error) => error.code === "not_your_tab");
    await assert.rejects(other.call("tabs.claim", { tabId }), (error) => error.code === "tab_in_use");
    await other.call("session.end", {});
    other.close();
  });
  await step("reconnect resumes the session; turn.end keeps tabs", async () => {
    await client.call("turn.end");
    client.close();
    client = await BrowserClient.connect();
    const resumed = await client.call("session.start", { sessionId: "e2e" });
    assert.equal(resumed.tabs, 2);
    assert.match((await client.call("page.text", { tabId })).text, /Fixture/);
  });
  await step("session.end closes Pi's tabs, leaves claimed and kept ones", async () => {
    const kept = await client.call("tabs.open", { url: `${base}/second` });
    await client.call("tabs.keep", { tabId: kept.tabId });
    const before = (await client.call("tabs.list", { scope: "all" })).tabs.length;
    await client.call("session.end", { closeTabs: true });
    await client.call("session.start", { sessionId: "after" });
    const { tabs } = await client.call("tabs.list", { scope: "all" });
    assert.equal(tabs.length, before - 1, JSON.stringify(tabs));
    assert.ok(!tabs.some((tab) => tab.tabId === tabId));
    assert.ok(tabs.every((tab) => !tab.controlled));
  });
} catch (error) {
  failed = true;
  console.error(error.stack || error);
} finally {
  client?.close();
  chrome.kill();
  server.close();
  await new Promise((resolve) => setTimeout(resolve, 500));
  fs.rmSync(work, { recursive: true, force: true });
}
console.log(failed ? "\nE2E FAILED" : "\nE2E passed");
process.exit(failed ? 1 : 0);
