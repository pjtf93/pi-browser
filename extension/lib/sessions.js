// Session state: which tabs each Pi session controls.
// Persisted in chrome.storage.session so a restarted service worker / reconnecting client keeps its tabs.
import { fail } from "./errors.js";

const STORAGE_KEY = "sessions";
const sessions = new Map(); // sessionId -> session
const clients = new Map(); // clientId -> sessionId
let loaded = null;

function persist() {
  const data = {};
  for (const [id, session] of sessions) {
    data[id] = {
      name: session.name,
      groupId: session.groupId,
      tabs: [...session.tabs].map(([tabId, tab]) => ({ tabId, owned: tab.owned, keep: tab.keep })),
    };
  }
  chrome.storage.session.set({ [STORAGE_KEY]: data }).catch(() => {});
}

const newTab = (owned, keep = false) => ({ owned, keep, refs: new Map(), refCounter: 0, shotScale: 1 });

export function load() {
  loaded ??= chrome.storage.session.get(STORAGE_KEY).then((stored) => {
    for (const [id, data] of Object.entries(stored[STORAGE_KEY] || {})) {
      sessions.set(id, {
        id,
        name: data.name,
        groupId: data.groupId ?? null,
        tabs: new Map(data.tabs.map((tab) => [tab.tabId, newTab(tab.owned, tab.keep)])),
        stopped: false,
      });
    }
  });
  return loaded;
}

export function start(clientId, { sessionId, name }) {
  if (typeof sessionId !== "string" || !sessionId) fail("bad_request", "session.start needs sessionId.");
  let session = sessions.get(sessionId);
  if (!session) {
    session = { id: sessionId, name: name || "Pi", groupId: null, tabs: new Map(), stopped: false };
    sessions.set(sessionId, session);
  }
  if (name) session.name = name;
  session.stopped = false;
  clients.set(clientId, sessionId);
  persist();
  return session;
}

export function forClient(clientId) {
  const session = sessions.get(clients.get(clientId));
  if (!session) fail("no_session", "Call session.start first.");
  return session;
}

export function dropClient(clientId) {
  const session = sessions.get(clients.get(clientId));
  clients.delete(clientId);
  return session;
}

export function remove(session) {
  sessions.delete(session.id);
  for (const [clientId, id] of clients) if (id === session.id) clients.delete(clientId);
  persist();
}

export const all = () => [...sessions.values()];
export const connectedClients = () => clients.size;
export const save = persist;

export function addTab(session, tabId, owned) {
  for (const other of sessions.values()) {
    if (other !== session && other.tabs.has(tabId)) fail("tab_in_use", `Tab ${tabId} is controlled by another Pi session (${other.name}).`);
  }
  if (!session.tabs.has(tabId)) session.tabs.set(tabId, newTab(owned));
  persist();
  return session.tabs.get(tabId);
}

export function tabOf(session, tabId) {
  const tab = session.tabs.get(tabId);
  if (!tab) fail("not_your_tab", `Tab ${tabId} is not controlled by this session. Open one with browser_tabs open, or claim a user tab with browser_tabs claim.`);
  return tab;
}

/** Forget a tab everywhere (closed by the user or released). */
export function forgetTab(tabId) {
  let changed = false;
  for (const session of sessions.values()) changed = session.tabs.delete(tabId) || changed;
  if (changed) persist();
}

export function sessionOfTab(tabId) {
  for (const session of sessions.values()) if (session.tabs.has(tabId)) return session;
  return null;
}

/** Throws unless this URL is a page Pi can control: http(s) only, and not after the user pressed Stop. */
export function assertAllowed(session, url) {
  if (session.stopped) fail("stopped_by_user", "The user stopped browser control from Chrome.");
  if (!url || url === "about:blank" || url === "chrome://newtab/") return;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    fail("bad_request", `Invalid URL: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") fail("restricted_page", `Only http(s) pages can be controlled (got ${parsed.protocol}).`);
}
