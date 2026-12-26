// chrome.debugger wrapper: attach bookkeeping plus bounded console/network/dialog buffers per tab.
// Buffers outlive a detach (the debugger is released between agent turns) and are dropped with the tab.
import { BridgeError } from "./errors.js";

const PROTOCOL = "1.3";
const MAX_CONSOLE = 300;
const MAX_NETWORK = 1000;
const MAX_FRAMES = 200; // WebSocket / EventSource messages kept per connection
const MAX_FRAME_CHARS = 100_000;
// API responses are copied as they finish, because Chrome drops response bodies on navigation and on detach.
const EAGER_BODY_TYPES = new Set(["XHR", "Fetch"]);
const MAX_EAGER_BODY = 1024 * 1024;
const MAX_EAGER_TOTAL = 20 * 1024 * 1024;
const NETWORK_OPTIONS = { maxTotalBufferSize: 100 * 1024 * 1024, maxResourceBufferSize: 10 * 1024 * 1024, maxPostDataSize: 1024 * 1024 };
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };

const states = new Map(); // tabId -> state
const attached = new Set(); // tabIds
const attaching = new Map(); // tabId -> Promise
const detachListeners = new Set();

const newState = () => ({ console: [], network: new Map(), requestCounter: 0, bodyBytes: 0, dialog: null, navigations: 0 });
const target = (tabId, sessionId) => (sessionId ? { tabId, sessionId } : { tabId });

function friendly(error, tabId) {
  const message = error?.message || String(error);
  if (/No tab with given id|No tab with id/i.test(message)) return new BridgeError("tab_gone", `Tab ${tabId} no longer exists.`);
  if (/Cannot access|Cannot attach to this target/i.test(message)) return new BridgeError("restricted_page", "Chrome does not allow controlling this page (browser-internal or store page).");
  if (/Another debugger is already attached/i.test(message)) return new BridgeError("debugger_busy", "Another extension is already debugging this tab.");
  if (/Detached while handling command|Debugger is not attached/i.test(message)) return new BridgeError("detached", "Lost control of the tab (it navigated to a restricted page, closed, or the user stopped it).");
  return new BridgeError("cdp_error", message);
}

export function isAttached(tabId) {
  return attached.has(tabId);
}

export function state(tabId) {
  return states.get(tabId);
}

export function onDetach(listener) {
  detachListeners.add(listener);
}

/** Forget a tab's buffers (tab closed or released). */
export function drop(tabId) {
  states.delete(tabId);
}

export async function attach(tabId) {
  if (attached.has(tabId)) return;
  if (!attaching.has(tabId)) {
    attaching.set(
      tabId,
      (async () => {
        try {
          await chrome.debugger.attach({ tabId }, PROTOCOL);
        } catch (error) {
          throw friendly(error, tabId);
        }
        if (!states.has(tabId)) states.set(tabId, newState());
        attached.add(tabId);
        try {
          await Promise.all([
            chrome.debugger.sendCommand({ tabId }, "Page.enable"),
            chrome.debugger.sendCommand({ tabId }, "Runtime.enable"),
            chrome.debugger.sendCommand({ tabId }, "Log.enable"),
            chrome.debugger.sendCommand({ tabId }, "Network.enable", NETWORK_OPTIONS),
          ]);
          await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true });
        } catch (error) {
          await detach(tabId);
          throw friendly(error, tabId);
        }
        // Cross-origin iframes and workers are separate targets; follow them so their traffic is recorded too.
        await chrome.debugger.sendCommand({ tabId }, "Target.setAutoAttach", AUTO_ATTACH).catch(() => {});
      })().finally(() => attaching.delete(tabId)),
    );
  }
  await attaching.get(tabId);
}

function markDetached(tabId) {
  attached.delete(tabId);
  const tab = states.get(tabId);
  if (tab) tab.dialog = null;
}

export async function detach(tabId) {
  if (!attached.has(tabId)) return;
  markDetached(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
}

export async function send(tabId, method, params = {}) {
  await attach(tabId);
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params);
  } catch (error) {
    throw friendly(error, tabId);
  }
}

// ---- network ----

export function findRequest(tabId, id) {
  for (const entry of states.get(tabId)?.network.values() ?? []) if (entry.id === id) return entry;
  return null;
}

export function clearNetwork(tabId) {
  const tab = states.get(tabId);
  if (!tab) return;
  tab.network.clear();
  tab.bodyBytes = 0;
}

async function fromChrome(tabId, entry, method) {
  if (!attached.has(tabId)) throw new BridgeError("body_unavailable", "Not kept: Pi stopped observing the tab (turn ended) before this was read. Only XHR/fetch response bodies up to 1 MB are kept across turns.");
  try {
    return await chrome.debugger.sendCommand(target(tabId, entry.sessionId), method, { requestId: entry.requestId });
  } catch (error) {
    throw new BridgeError("body_unavailable", `Chrome no longer has it (${error.message}). Bodies of non-XHR/fetch requests are lost when the page navigates.`);
  }
}

/** @returns {Promise<{ body: string, base64: boolean }>} */
export async function responseBody(tabId, entry) {
  if (entry.body !== undefined) return { body: entry.body, base64: entry.base64 };
  const result = await fromChrome(tabId, entry, "Network.getResponseBody");
  return { body: result.body, base64: result.base64Encoded };
}

export async function requestBody(tabId, entry) {
  if (entry.postData !== undefined) return entry.postData;
  if (!entry.hasPostData) return undefined;
  return (await fromChrome(tabId, entry, "Network.getRequestPostData")).postData;
}

async function cacheBody(tabId, tab, entry) {
  if (!EAGER_BODY_TYPES.has(entry.type) || entry.size > MAX_EAGER_BODY) return;
  try {
    const result = await chrome.debugger.sendCommand(target(tabId, entry.sessionId), "Network.getResponseBody", { requestId: entry.requestId });
    if (result.body.length > MAX_EAGER_BODY || tab.bodyBytes + result.body.length > MAX_EAGER_TOTAL) return;
    entry.body = result.body;
    entry.base64 = result.base64Encoded;
    tab.bodyBytes += result.body.length;
  } catch {}
}

function entryFor(tab, source, requestId) {
  // Keyed by request id alone: a cross-origin iframe's document is reported by both the parent and the frame's own
  // session under the same id, and must show up once.
  const key = requestId;
  let entry = tab.network.get(key);
  if (!entry) {
    entry = { id: `r${++tab.requestCounter}`, key, requestId, sessionId: source.sessionId, requestHeaders: {}, responseHeaders: {} };
    tab.network.set(key, entry);
    if (tab.network.size > MAX_NETWORK) {
      const [oldKey, old] = tab.network.entries().next().value;
      tab.bodyBytes -= old.body?.length ?? 0;
      tab.network.delete(oldKey);
    }
  }
  return entry;
}

function addFrame(entry, frame) {
  entry.frames ??= [];
  entry.frameCount = (entry.frameCount ?? 0) + 1;
  const data = String(frame.data ?? "");
  entry.frames.push({ ...frame, time: Date.now(), data: data.length > MAX_FRAME_CHARS ? `${data.slice(0, MAX_FRAME_CHARS)}… [${data.length} chars]` : data });
  if (entry.frames.length > MAX_FRAMES) entry.frames.shift();
}

function onNetworkEvent(tabId, tab, source, method, params) {
  const entry = entryFor(tab, source, params.requestId);
  switch (method) {
    case "Network.requestWillBeSent": {
      let current = entry;
      if (params.redirectResponse && entry.url) {
        // A redirect reuses the request id: keep the finished hop under its own key and start a fresh entry.
        const { status, statusText, headers } = params.redirectResponse;
        Object.assign(entry, { status, statusText, finished: true, responseHeaders: { ...headers, ...entry.responseHeaders } });
        tab.network.delete(entry.key);
        tab.network.set(`${entry.key}#${entry.id}`, entry);
        current = entryFor(tab, source, params.requestId);
      }
      const { request } = params;
      Object.assign(current, {
        method: request.method,
        url: request.url + (request.urlFragment ?? ""),
        type: params.type,
        time: params.wallTime * 1000,
        started: params.timestamp,
        hasPostData: Boolean(request.hasPostData),
        postData: request.postData,
        initiator: params.initiator?.url ? `${params.initiator.type} ${params.initiator.url}` : params.initiator?.type,
        document: params.documentURL,
        requestHeaders: { ...request.headers, ...current.requestHeaders },
      });
      break;
    }
    case "Network.requestWillBeSentExtraInfo":
      // The wire headers, including Cookie, which requestWillBeSent leaves out.
      entry.requestHeaders = { ...entry.requestHeaders, ...params.headers };
      break;
    case "Network.responseReceived": {
      const { response } = params;
      Object.assign(entry, {
        type: params.type,
        status: response.status,
        statusText: response.statusText,
        mimeType: response.mimeType,
        protocol: response.protocol,
        remoteAddress: response.remoteIPAddress ? `${response.remoteIPAddress}:${response.remotePort}` : undefined,
        fromCache: Boolean(response.fromDiskCache || response.fromPrefetchCache),
        fromServiceWorker: Boolean(response.fromServiceWorker),
        responseHeaders: { ...response.headers, ...entry.responseHeaders },
      });
      break;
    }
    case "Network.responseReceivedExtraInfo":
      // Includes Set-Cookie, which responseReceived leaves out.
      entry.responseHeaders = { ...entry.responseHeaders, ...params.headers };
      break;
    case "Network.loadingFinished":
      // The session that saw the load finish is the one holding the body.
      entry.sessionId = source.sessionId;
      entry.finished = true;
      entry.size = params.encodedDataLength;
      if (entry.started !== undefined) entry.durationMs = Math.round((params.timestamp - entry.started) * 1000);
      cacheBody(tabId, tab, entry);
      break;
    case "Network.loadingFailed":
      entry.finished = true;
      entry.error = params.canceled ? "canceled" : params.blockedReason ? `blocked: ${params.blockedReason}` : params.errorText;
      break;
    case "Network.webSocketCreated":
      Object.assign(entry, { method: "WS", url: params.url, type: "WebSocket", time: Date.now(), initiator: params.initiator?.type });
      break;
    case "Network.webSocketWillSendHandshakeRequest":
      entry.requestHeaders = { ...entry.requestHeaders, ...params.request.headers };
      break;
    case "Network.webSocketHandshakeResponseReceived":
      Object.assign(entry, { status: params.response.status, statusText: params.response.statusText, responseHeaders: { ...entry.responseHeaders, ...params.response.headers } });
      break;
    case "Network.webSocketFrameSent":
    case "Network.webSocketFrameReceived":
      // opcode 1 = text, 2 = binary (payload is base64)
      addFrame(entry, { direction: method.endsWith("Sent") ? "sent" : "received", binary: params.response.opcode === 2, data: params.response.payloadData });
      break;
    case "Network.webSocketFrameError":
      entry.error = params.errorMessage;
      break;
    case "Network.webSocketClosed":
      entry.finished = true;
      break;
    case "Network.eventSourceMessageReceived":
      addFrame(entry, { direction: "received", event: params.eventName, data: params.data });
      break;
  }
}

// ---- events ----

function push(list, entry, max) {
  list.push(entry);
  if (list.length > max) list.shift();
}

function previewArg(arg) {
  if (arg.value !== undefined) return typeof arg.value === "string" ? arg.value : JSON.stringify(arg.value);
  return arg.description || arg.unserializableValue || arg.type;
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  const tab = states.get(tabId);
  if (!tab || !attached.has(tabId)) return;

  if (method.startsWith("Network.")) {
    if (params.requestId !== undefined) onNetworkEvent(tabId, tab, source, method, params);
    return;
  }
  if (method === "Target.attachedToTarget") {
    // The new target is paused until released, so nothing it requests is missed.
    const child = { tabId, sessionId: params.sessionId };
    Promise.allSettled([chrome.debugger.sendCommand(child, "Network.enable", NETWORK_OPTIONS), chrome.debugger.sendCommand(child, "Target.setAutoAttach", AUTO_ATTACH)]).then(() =>
      chrome.debugger.sendCommand(child, "Runtime.runIfWaitingForDebugger").catch(() => {}),
    );
    return;
  }
  if (source.sessionId) return; // everything below is about the tab's own page

  switch (method) {
    case "Runtime.consoleAPICalled":
      push(tab.console, { level: params.type, text: params.args.map(previewArg).join(" ").slice(0, 2000), time: params.timestamp }, MAX_CONSOLE);
      break;
    case "Runtime.exceptionThrown": {
      const details = params.exceptionDetails;
      push(tab.console, { level: "exception", text: (details.exception?.description || details.text || "").slice(0, 2000), time: params.timestamp }, MAX_CONSOLE);
      break;
    }
    case "Log.entryAdded":
      push(tab.console, { level: params.entry.level, text: `[${params.entry.source}] ${params.entry.text}`.slice(0, 2000), time: params.entry.timestamp }, MAX_CONSOLE);
      break;
    case "Page.javascriptDialogOpening":
      tab.dialog = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt };
      break;
    case "Page.javascriptDialogClosed":
      tab.dialog = null;
      break;
    case "Page.frameNavigated":
      if (!params.frame.parentId) tab.navigations += 1;
      break;
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  // A child session ending (iframe removed, worker stopped) is not the tab detaching.
  if (source.tabId === undefined || source.sessionId || !attached.has(source.tabId)) return;
  markDetached(source.tabId);
  for (const listener of detachListeners) listener(source.tabId, reason);
});
