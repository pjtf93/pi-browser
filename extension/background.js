// Pi Browser service worker: keeps the native host alive and dispatches bridge requests.
import * as cdp from "./lib/cdp.js";
import { endSession, methods, stop } from "./lib/handlers.js";
import * as sessions from "./lib/sessions.js";

const HOST_NAME = "com.pi.browser";
const RETRY_ALARM = "pi-browser-reconnect";

let port = null;
let status = { connected: false, error: null, hostPid: null };

function setBadge() {
  const controlled = sessions.all().reduce((count, session) => count + session.tabs.size, 0);
  chrome.action.setBadgeBackgroundColor({ color: status.connected ? "#d9730d" : "#888888" });
  chrome.action.setBadgeText({ text: !status.connected ? "!" : controlled ? String(controlled) : "" });
}

async function dispatch(message) {
  await sessions.load();
  const handler = Object.hasOwn(methods, message.method) ? methods[message.method] : null;
  try {
    if (!handler) throw Object.assign(new Error(`Unknown method ${message.method}`), { code: "unknown_method" });
    const result = await handler(message.params || {}, message.clientId);
    port?.postMessage({ type: "response", id: message.id, result });
  } catch (error) {
    port?.postMessage({ type: "response", id: message.id, error: { code: error.code || "error", message: error.message || String(error), data: error.data } });
  }
  setBadge();
}

async function onHostMessage(message) {
  switch (message.type) {
    case "hello_ack":
      status = { connected: true, error: null, hostPid: message.pid };
      setBadge();
      break;
    case "request":
      await dispatch(message);
      break;
    case "client_disconnected": {
      // The Pi process went away without ending its session (reload or crash): let go of the tabs but keep them open.
      await sessions.load();
      const session = sessions.dropClient(message.clientId);
      if (session) await Promise.all([...session.tabs.keys()].map((tabId) => cdp.detach(tabId)));
      setBadge();
      break;
    }
  }
}

function connect() {
  if (port) return;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch (error) {
    status = { connected: false, error: error.message, hostPid: null };
    setBadge();
    return;
  }
  port.onMessage.addListener((message) => {
    onHostMessage(message).catch((error) => console.error("pi-browser: host message failed", error));
  });
  port.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message || "native host exited";
    port = null;
    status = { connected: false, error: reason, hostPid: null };
    setBadge();
    setTimeout(connect, 2000);
  });
  port.postMessage({ type: "hello", version: chrome.runtime.getManifest().version, userAgent: navigator.userAgent });
}

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.alarms.create(RETRY_ALARM, { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RETRY_ALARM) connect();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  sessions.load().then(() => {
    sessions.forgetTab(tabId);
    cdp.drop(tabId);
    setBadge();
  });
});

// The user dismissed Chrome's "started debugging this browser" bar: treat it as Stop for that session.
cdp.onDetach((tabId, reason) => {
  if (reason !== "canceled_by_user") return;
  const session = sessions.sessionOfTab(tabId);
  if (session) stop(session);
});

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  (async () => {
    await sessions.load();
    if (message.type === "stop") await Promise.all(sessions.all().map(stop));
    if (message.type === "forget") {
      const session = sessions.all().find((candidate) => candidate.id === message.sessionId);
      if (session) await endSession(session, { closeTabs: false });
    }
    if (message.type === "reconnect") connect();
    const list = [];
    for (const session of sessions.all()) {
      const tabs = [];
      for (const [tabId, record] of session.tabs) {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (tab) tabs.push({ tabId, title: tab.title, url: tab.url, owned: record.owned, attached: cdp.isAttached(tabId) });
      }
      list.push({ id: session.id, name: session.name, stopped: session.stopped, tabs });
    }
    setBadge();
    respond({ status, clients: sessions.connectedClients(), sessions: list, extensionId: chrome.runtime.id });
  })();
  return true;
});

sessions.load().then(connect);
