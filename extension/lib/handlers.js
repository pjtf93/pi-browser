// Bridge methods. Every page method checks tab ownership (and that the page is http(s)) before touching the tab.
import * as cdp from "./cdp.js";
import { fail } from "./errors.js";
import { act } from "./input.js";
import * as sessions from "./sessions.js";
import { snapshot } from "./snapshot.js";

const GROUP_COLOR = "orange";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const withTimeout = (promise, ms) => Promise.race([promise, sleep(ms).then(() => fail("timeout", "timed out"))]);

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    sessions.forgetTab(tabId);
    return fail("tab_gone", `Tab ${tabId} no longer exists.`);
  }
}

const describe = (tab, record) => ({
  tabId: tab.id,
  title: tab.title || "",
  url: tab.url || tab.pendingUrl || "",
  active: tab.active,
  windowId: tab.windowId,
  ...(record ? { controlled: true, openedByPi: record.owned, keep: record.keep } : {}),
});

/** Resolve a controlled tab and check policy against its current URL. */
async function controlled(session, tabId) {
  if (typeof tabId !== "number") fail("bad_request", "tabId is required.");
  const record = sessions.tabOf(session, tabId);
  const tab = await getTab(tabId);
  sessions.assertAllowed(session, tab.url || tab.pendingUrl);
  return { tab, record };
}

async function addToGroup(session, tabId, windowId) {
  try {
    if (session.groupId !== null) {
      const group = await chrome.tabGroups.get(session.groupId).catch(() => null);
      if (group && group.windowId === windowId) {
        await chrome.tabs.group({ tabIds: tabId, groupId: session.groupId });
        return;
      }
    }
    session.groupId = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId } });
    await chrome.tabGroups.update(session.groupId, { title: "Pi", color: GROUP_COLOR });
    sessions.save();
  } catch {
    // Grouping is cosmetic; windows that cannot hold groups are fine.
  }
}

async function waitForLoad(tabId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  await sleep(100);
  while (Date.now() < deadline) {
    if (cdp.state(tabId)?.dialog) return "dialog";
    try {
      const { result } = await withTimeout(cdp.send(tabId, "Runtime.evaluate", { expression: "document.readyState", returnByValue: true }), 2000);
      if (result.value === "complete") return "complete";
    } catch (error) {
      if (error.code !== "timeout" && error.code !== "cdp_error") throw error;
    }
    await sleep(150);
  }
  return "loading";
}

const DIALOG = Symbol("dialog");

/**
 * Await a CDP-backed operation, but resolve to DIALOG as soon as it opens a JavaScript dialog:
 * input and evaluate calls do not return while a dialog blocks the page.
 */
async function untilDialog(tabId, operation) {
  if (cdp.state(tabId)?.dialog) return operation;
  let watching = true;
  const dialog = (async () => {
    while (watching) {
      if (cdp.state(tabId)?.dialog) return DIALOG;
      await sleep(40);
    }
    return operation;
  })();
  operation.catch(() => {});
  try {
    return await Promise.race([operation, dialog]);
  } finally {
    watching = false;
  }
}

/** Page reads never return while a dialog blocks the page, so refuse up front. */
function assertNoDialog(tabId) {
  const dialog = cdp.state(tabId)?.dialog;
  if (dialog) fail("dialog_open", `A JavaScript ${dialog.type} dialog is blocking the page: "${dialog.message}". Handle it with browser_act {action: "dialog"} first.`);
}

async function pageInfo(tabId, extra = {}) {
  const tab = await getTab(tabId);
  const dialog = cdp.state(tabId)?.dialog;
  return { ...extra, url: tab.url || "", title: tab.title || "", ...(dialog ? { dialog } : {}) };
}

async function releaseTab(session, tabId, { close }) {
  await cdp.detach(tabId);
  cdp.drop(tabId);
  const record = session.tabs.get(tabId);
  sessions.forgetTab(tabId);
  if (close && record?.owned) await chrome.tabs.remove(tabId).catch(() => {});
}

export async function endTurn(session) {
  session.stopped = false;
  await Promise.all([...session.tabs.keys()].map((tabId) => cdp.detach(tabId)));
}

export async function endSession(session, { closeTabs = true } = {}) {
  for (const [tabId, record] of [...session.tabs]) await releaseTab(session, tabId, { close: closeTabs && !record.keep });
  sessions.remove(session);
}

/** User pressed Stop in the popup or dismissed Chrome's debugging bar. */
export async function stop(session) {
  session.stopped = true;
  await Promise.all([...session.tabs.keys()].map((tabId) => cdp.detach(tabId)));
}

export const methods = {
  async ping() {
    return { version: chrome.runtime.getManifest().version, extensionId: chrome.runtime.id, userAgent: navigator.userAgent };
  },

  async "session.start"(params, clientId) {
    const session = sessions.start(clientId, params);
    for (const tabId of [...session.tabs.keys()]) await chrome.tabs.get(tabId).catch(() => sessions.forgetTab(tabId));
    return { sessionId: session.id, tabs: session.tabs.size };
  },

  async "session.end"(params, clientId) {
    await endSession(sessions.forClient(clientId), params);
    return {};
  },

  async "turn.end"(_params, clientId) {
    await endTurn(sessions.forClient(clientId));
    return {};
  },

  async "tabs.list"({ scope = "session" }, clientId) {
    const session = sessions.forClient(clientId);
    if (session.stopped) fail("stopped_by_user", "The user stopped browser control from Chrome.");
    if (scope === "all") {
      const tabs = await chrome.tabs.query({ windowType: "normal" });
      return { tabs: tabs.filter((tab) => /^https?:/.test(tab.url || "")).map((tab) => describe(tab, session.tabs.get(tab.id))) };
    }
    const tabs = [];
    for (const [tabId, record] of [...session.tabs]) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab) tabs.push(describe(tab, record));
      else sessions.forgetTab(tabId);
    }
    return { tabs };
  },

  async "tabs.open"({ url = "about:blank", active = false }, clientId) {
    const session = sessions.forClient(clientId);
    sessions.assertAllowed(session, url);
    const window = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
    let tab;
    if (window && !window.incognito) tab = await chrome.tabs.create({ windowId: window.id, url: "about:blank", active });
    else tab = (await chrome.windows.create({ url: "about:blank", focused: false })).tabs[0];
    const record = sessions.addTab(session, tab.id, true);
    await addToGroup(session, tab.id, tab.windowId);
    let load = "complete";
    if (url !== "about:blank") {
      const result = await cdp.send(tab.id, "Page.navigate", { url });
      if (result.errorText) return pageInfo(tab.id, { tabId: tab.id, error: result.errorText });
      load = await waitForLoad(tab.id);
    }
    return pageInfo(tab.id, { tabId: tab.id, load, openedByPi: record.owned });
  },

  async "tabs.claim"({ tabId }, clientId) {
    const session = sessions.forClient(clientId);
    if (typeof tabId !== "number") fail("bad_request", "tabId is required (from browser_tabs list_all).");
    const tab = await getTab(tabId);
    sessions.assertAllowed(session, tab.url || tab.pendingUrl);
    sessions.addTab(session, tabId, false);
    return describe(tab, session.tabs.get(tabId));
  },

  async "tabs.release"({ tabId }, clientId) {
    const session = sessions.forClient(clientId);
    sessions.tabOf(session, tabId);
    await releaseTab(session, tabId, { close: false });
    return {};
  },

  async "tabs.close"({ tabId }, clientId) {
    const session = sessions.forClient(clientId);
    const record = sessions.tabOf(session, tabId);
    if (!record.owned) fail("not_allowed", "This tab belongs to the user (it was claimed, not opened by Pi). Use release instead of close.");
    await releaseTab(session, tabId, { close: true });
    return {};
  },

  async "tabs.keep"({ tabId, keep = true }, clientId) {
    const session = sessions.forClient(clientId);
    sessions.tabOf(session, tabId).keep = Boolean(keep);
    sessions.save();
    return {};
  },

  async "tabs.activate"({ tabId }, clientId) {
    const session = sessions.forClient(clientId);
    const { tab } = await controlled(session, tabId);
    await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return {};
  },

  async "page.navigate"({ tabId, url, action }, clientId) {
    const session = sessions.forClient(clientId);
    sessions.tabOf(session, tabId);
    await getTab(tabId);
    if (session.stopped) fail("stopped_by_user", "The user stopped browser control from Chrome.");
    if (url) {
      sessions.assertAllowed(session, url);
      const result = await cdp.send(tabId, "Page.navigate", { url });
      if (result.errorText) fail("navigation_failed", `${result.errorText} (${url})`);
    } else if (action === "reload") await cdp.send(tabId, "Page.reload");
    else if (action === "back" || action === "forward") {
      const history = await cdp.send(tabId, "Page.getNavigationHistory");
      const entry = history.entries[history.currentIndex + (action === "back" ? -1 : 1)];
      if (!entry) fail("no_history", `Cannot go ${action}: no history entry.`);
      sessions.assertAllowed(session, entry.url);
      await cdp.send(tabId, "Page.navigateToHistoryEntry", { entryId: entry.id });
    } else fail("bad_request", "navigate needs url or action (back, forward, reload).");
    const record = session.tabs.get(tabId);
    if (record) record.refs = new Map();
    return pageInfo(tabId, { load: await waitForLoad(tabId) });
  },

  async "page.snapshot"({ tabId, mode = "full" }, clientId) {
    const session = sessions.forClient(clientId);
    const { record } = await controlled(session, tabId);
    const result = await snapshot(tabId, record, { interactiveOnly: mode === "interactive" });
    return pageInfo(tabId, result);
  },

  async "page.act"({ tabId, steps }, clientId) {
    const session = sessions.forClient(clientId);
    if (!Array.isArray(steps) || !steps.length) fail("bad_request", "steps must be a non-empty array.");
    const results = [];
    let failed = null;
    for (const [index, step] of steps.entries()) {
      try {
        // Re-check every step: an earlier step may have closed the tab or left http(s).
        const { record } = await controlled(session, tabId);
        await cdp.attach(tabId);
        const before = cdp.state(tabId)?.navigations ?? 0;
        let outcome = step.action === "dialog" ? await act(tabId, record, step) : await untilDialog(tabId, act(tabId, record, step));
        if (outcome === DIALOG) outcome = `opened a ${cdp.state(tabId)?.dialog?.type ?? "JavaScript"} dialog`;
        await sleep(120);
        const tabState = cdp.state(tabId);
        if (tabState && tabState.navigations !== before) {
          record.refs = new Map();
          await waitForLoad(tabId, 10000);
          results.push(`${index + 1}. ${step.action}: ${outcome}; page navigated`);
        } else results.push(`${index + 1}. ${step.action}: ${outcome}`);
      } catch (error) {
        failed = { step: index + 1, code: error.code || "error", message: error.message, data: error.data };
        break;
      }
    }
    const info = await pageInfo(tabId, { results }).catch(() => ({ results }));
    return failed ? { ...info, failed } : info;
  },

  async "page.screenshot"({ tabId, fullPage = false, maxSize = 1400 }, clientId) {
    const session = sessions.forClient(clientId);
    const { record } = await controlled(session, tabId);
    assertNoDialog(tabId);
    const metrics = await cdp.send(tabId, "Page.getLayoutMetrics");
    const view = metrics.cssVisualViewport;
    const clip = fullPage
      ? { x: 0, y: 0, width: metrics.cssContentSize.width, height: Math.min(metrics.cssContentSize.height, 6000) }
      : { x: view.pageX, y: view.pageY, width: view.clientWidth, height: view.clientHeight };
    const scale = Math.min(1, maxSize / Math.max(clip.width, fullPage ? clip.width : clip.height));
    const capture = () => cdp.send(tabId, "Page.captureScreenshot", { format: "jpeg", quality: 70, clip: { ...clip, scale }, captureBeyondViewport: fullPage });
    let shot;
    try {
      shot = await withTimeout(capture(), 4000);
    } catch (error) {
      if (error.code !== "timeout") throw error;
      // Background tabs do not paint; bring the tab forward in its window (without focusing the window) and retry.
      await chrome.tabs.update(tabId, { active: true });
      shot = await withTimeout(capture(), 8000);
    }
    if (!fullPage) record.shotScale = scale;
    return pageInfo(tabId, { data: shot.data, mimeType: "image/jpeg", width: Math.round(clip.width * scale), height: Math.round(clip.height * scale), scale });
  },

  async "page.evaluate"({ tabId, expression }, clientId) {
    const session = sessions.forClient(clientId);
    await controlled(session, tabId);
    if (typeof expression !== "string") fail("bad_request", "expression is required.");
    await cdp.attach(tabId);
    assertNoDialog(tabId);
    const result = await untilDialog(tabId, cdp.send(tabId, "Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true, timeout: 30000 }));
    if (result === DIALOG) return pageInfo(tabId, { type: "undefined", value: "(evaluation is blocked by a JavaScript dialog it opened)" });
    if (result.exceptionDetails) fail("page_error", result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    const { type, value, description } = result.result;
    return pageInfo(tabId, { type, value: value === undefined ? (description ?? null) : value });
  },

  async "page.text"({ tabId }, clientId) {
    const session = sessions.forClient(clientId);
    await controlled(session, tabId);
    assertNoDialog(tabId);
    const { result } = await cdp.send(tabId, "Runtime.evaluate", { expression: "document.body ? document.body.innerText : ''", returnByValue: true });
    return pageInfo(tabId, { text: result.value || "" });
  },

  async "page.console"({ tabId, clear = false }, clientId) {
    const session = sessions.forClient(clientId);
    await controlled(session, tabId);
    await cdp.attach(tabId);
    const tabState = cdp.state(tabId);
    const messages = [...tabState.console];
    if (clear) tabState.console.length = 0;
    return { messages };
  },

  async "page.network"({ tabId, filter, type, clear = false }, clientId) {
    const session = sessions.forClient(clientId);
    await controlled(session, tabId);
    await cdp.attach(tabId);
    let requests = [...cdp.state(tabId).network.values()].filter((request) => request.url);
    const total = requests.length;
    if (filter) requests = requests.filter((request) => request.url.includes(filter));
    if (type) requests = requests.filter((request) => (request.type || "").toLowerCase() === type.toLowerCase());
    const summary = requests.map(({ id, method, url, type: kind, status, error, mimeType, size, durationMs, frameCount }) => ({ id, method, url, type: kind, status, error, mimeType, size, durationMs, frames: frameCount }));
    if (clear) cdp.clearNetwork(tabId);
    return { requests: summary, total };
  },

  /** Everything recorded for one request: headers (with cookies), request body, response body, WebSocket/SSE messages. */
  async "page.request"({ tabId, id }, clientId) {
    const session = sessions.forClient(clientId);
    await controlled(session, tabId);
    const entry = cdp.findRequest(tabId, id);
    if (!entry) fail("no_request", `No recorded request "${id}" for this tab. List them with browser_read kind network.`);
    const { key: _key, requestId: _requestId, sessionId: _sessionId, started: _started, body: _body, base64: _base64, hasPostData: _hasPostData, ...detail } = entry;
    try {
      detail.postData = await cdp.requestBody(tabId, entry);
    } catch (error) {
      detail.postDataError = error.message;
    }
    if (entry.finished && !entry.error && !entry.frames && entry.status !== undefined) {
      try {
        const { body, base64 } = await cdp.responseBody(tabId, entry);
        const limit = 10 * 1024 * 1024;
        Object.assign(detail, { body: body.length > limit ? body.slice(0, limit - (limit % 4)) : body, base64, bodyTruncated: body.length > limit });
      } catch (error) {
        detail.bodyError = error.message;
      }
    }
    return detail;
  },
};
