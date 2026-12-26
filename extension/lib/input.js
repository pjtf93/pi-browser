// Element and input actions over CDP.
import { send, state } from "./cdp.js";
import { fail } from "./errors.js";

const KEYS = {
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Tab: { code: "Tab", vk: 9 },
  Escape: { code: "Escape", vk: 27 },
  Backspace: { code: "Backspace", vk: 8 },
  Delete: { code: "Delete", vk: 46 },
  Space: { key: " ", code: "Space", vk: 32, text: " " },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
  Home: { code: "Home", vk: 36 },
  End: { code: "End", vk: 35 },
  PageUp: { code: "PageUp", vk: 33 },
  PageDown: { code: "PageDown", vk: 34 },
};
const MODIFIERS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Command: 4, Shift: 8 };

function backendNodeId(tab, ref) {
  const id = tab.refs.get(ref);
  if (!id) fail("stale_ref", `Unknown ref "${ref}". Refs are only valid for the latest browser_snapshot of this tab; take a new one.`);
  return id;
}

async function objectId(tabId, tab, ref) {
  try {
    const { object } = await send(tabId, "DOM.resolveNode", { backendNodeId: backendNodeId(tab, ref) });
    return object.objectId;
  } catch (error) {
    if (error.code === "cdp_error") fail("stale_ref", `Element "${ref}" is no longer on the page; take a new browser_snapshot.`);
    throw error;
  }
}

async function callOn(tabId, tab, ref, fn, args = []) {
  const result = await send(tabId, "Runtime.callFunctionOn", {
    objectId: await objectId(tabId, tab, ref),
    functionDeclaration: fn.toString(),
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
    userGesture: true,
  });
  if (result.exceptionDetails) fail("page_error", result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result.value;
}

/** Viewport CSS point for a step: a ref's centre, or screenshot pixel coordinates. */
async function point(tabId, tab, step) {
  if (step.ref) {
    const id = backendNodeId(tab, step.ref);
    try {
      await send(tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: id });
      const { quads } = await send(tabId, "DOM.getContentQuads", { backendNodeId: id });
      const quad = quads.find((q) => Math.abs(q[2] - q[0]) > 0.5 && Math.abs(q[5] - q[1]) > 0.5);
      if (quad) return { x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4, y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4 };
    } catch (error) {
      if (error.code !== "cdp_error") throw error;
    }
    return null;
  }
  if (typeof step.x === "number" && typeof step.y === "number") return { x: step.x / tab.shotScale, y: step.y / tab.shotScale };
  return fail("bad_request", `${step.action} needs a ref or x and y.`);
}

async function mouse(tabId, type, at, extra = {}) {
  await send(tabId, "Input.dispatchMouseEvent", { type, x: at.x, y: at.y, ...extra });
}

async function click(tabId, tab, step) {
  const at = await point(tabId, tab, step);
  if (!at) {
    await callOn(tabId, tab, step.ref, function () {
      this.click();
    });
    return "clicked (via script; element has no visible box)";
  }
  const button = step.button || "left";
  const clickCount = step.double ? 2 : 1;
  await mouse(tabId, "mouseMoved", at);
  await mouse(tabId, "mousePressed", at, { button, clickCount });
  await mouse(tabId, "mouseReleased", at, { button, clickCount });
  return "clicked";
}

async function focus(tabId, tab, ref, selectAll) {
  await callOn(
    tabId,
    tab,
    ref,
    function (select) {
      this.scrollIntoView({ block: "center", inline: "nearest" });
      this.focus();
      if (!select) return;
      if (typeof this.select === "function") this.select();
      else if (this.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(this);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
    },
    [selectAll],
  );
}

async function press(tabId, combo) {
  const parts = String(combo).split("+");
  const name = parts.pop() || "+";
  let modifiers = 0;
  for (const part of parts) {
    if (!(part in MODIFIERS)) fail("bad_request", `Unknown modifier "${part}".`);
    modifiers |= MODIFIERS[part];
  }
  const known = KEYS[name];
  let event;
  if (known) event = { key: known.key || name, code: known.code, windowsVirtualKeyCode: known.vk, text: known.text };
  else if ([...name].length === 1) {
    const upper = name.toUpperCase();
    event = { key: name, code: /[a-z]/i.test(name) ? `Key${upper}` : /\d/.test(name) ? `Digit${name}` : "", windowsVirtualKeyCode: upper.charCodeAt(0), text: name };
  } else if (/^F\d{1,2}$/.test(name)) event = { key: name, code: name, windowsVirtualKeyCode: 111 + Number(name.slice(1)) };
  else fail("bad_request", `Unknown key "${name}".`);
  // With Ctrl/Meta/Alt held the key is a shortcut, not text input.
  const text = modifiers & 7 ? undefined : event.text;
  await send(tabId, "Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", modifiers, ...event, text });
  await send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", modifiers, ...event, text: undefined });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs in the page: scroll the nearest scrollable ancestor under the point that can move, else the page. */
function scrollBy([x, y, dx, dy]) {
  const start = x === null ? null : document.elementFromPoint(x, y);
  for (let el = start; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    const style = getComputedStyle(el);
    const scrollable = (dy && el.scrollHeight > el.clientHeight && /auto|scroll/.test(style.overflowY)) || (dx && el.scrollWidth > el.clientWidth && /auto|scroll/.test(style.overflowX));
    if (!scrollable) continue;
    const before = [el.scrollLeft, el.scrollTop];
    el.scrollBy({ left: dx, top: dy, behavior: "instant" });
    if (el.scrollLeft !== before[0] || el.scrollTop !== before[1]) return `scrolled a container to ${Math.round(el.scrollTop)} of ${el.scrollHeight - el.clientHeight}`;
  }
  const before = [scrollX, scrollY];
  window.scrollBy({ left: dx, top: dy, behavior: "instant" });
  const max = document.documentElement.scrollHeight - innerHeight;
  if (scrollX === before[0] && scrollY === before[1]) return `did not scroll (page is at ${Math.round(scrollY)} of ${max})`;
  return `scrolled page to ${Math.round(scrollY)} of ${max}`;
}

/** Runs one step; returns a short human-readable outcome. */
export async function act(tabId, tab, step) {
  const dialog = state(tabId)?.dialog;
  if (step.action === "dialog") {
    if (!dialog) fail("no_dialog", "No JavaScript dialog is open.");
    await send(tabId, "Page.handleJavaScriptDialog", { accept: step.accept !== false, promptText: step.text });
    return `${step.accept !== false ? "accepted" : "dismissed"} ${dialog.type} dialog`;
  }
  if (dialog) fail("dialog_open", `A JavaScript ${dialog.type} dialog is blocking the page: "${dialog.message}". Handle it with action "dialog" first.`);

  switch (step.action) {
    case "click":
      return click(tabId, tab, step);
    case "hover": {
      const at = await point(tabId, tab, step);
      if (!at) fail("not_visible", "Element has no visible box to hover.");
      await mouse(tabId, "mouseMoved", at);
      return "hovered";
    }
    case "fill":
    case "type": {
      if (typeof step.text !== "string") fail("bad_request", `${step.action} needs text.`);
      if (step.ref) await focus(tabId, tab, step.ref, step.action === "fill");
      else if (step.action === "fill") fail("bad_request", "fill needs a ref.");
      if (step.text === "") {
        if (step.action === "fill") await press(tabId, "Backspace");
      } else await send(tabId, "Input.insertText", { text: step.text });
      if (step.submit) await press(tabId, "Enter");
      return step.action === "fill" ? "filled" : "typed";
    }
    case "press":
      if (!step.key) fail("bad_request", "press needs key.");
      if (step.ref) await focus(tabId, tab, step.ref, false);
      await press(tabId, step.key);
      return `pressed ${step.key}`;
    case "select": {
      if (!step.ref || typeof step.text !== "string") fail("bad_request", "select needs ref and text (option label or value).");
      const chosen = await callOn(
        tabId,
        tab,
        step.ref,
        function (wanted) {
          if (!(this instanceof HTMLSelectElement)) return null;
          const option = [...this.options].find((o) => o.value === wanted || o.label.trim() === wanted || o.text.trim() === wanted);
          if (!option) return { options: [...this.options].map((o) => o.text.trim()).slice(0, 50) };
          this.value = option.value;
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          return { selected: option.text.trim() };
        },
        [step.text],
      );
      if (!chosen) fail("bad_request", "select only works on native <select> elements; click the control and its option instead.");
      if (!chosen.selected) fail("no_option", `No option "${step.text}". Options: ${chosen.options.join(" | ")}`);
      return `selected "${chosen.selected}"`;
    }
    case "scroll": {
      if (step.ref && step.deltaY === undefined && step.deltaX === undefined) {
        await send(tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: backendNodeId(tab, step.ref) });
        return "scrolled into view";
      }
      const at = step.ref || typeof step.x === "number" ? await point(tabId, tab, step) : null;
      // Scripted scrolling, not wheel events: Chrome never acknowledges synthetic wheel input in a background tab.
      const { result, exceptionDetails } = await send(tabId, "Runtime.evaluate", {
        expression: `(${scrollBy})(${JSON.stringify([at?.x ?? null, at?.y ?? null, step.deltaX || 0, step.deltaY ?? 600])})`,
        returnByValue: true,
      });
      if (exceptionDetails) fail("page_error", exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    }
    case "upload": {
      if (!step.ref || !Array.isArray(step.paths) || !step.paths.length) fail("bad_request", "upload needs the ref of a file input and paths.");
      const isFile = await callOn(tabId, tab, step.ref, function () {
        return this instanceof HTMLInputElement && this.type === "file";
      });
      if (!isFile) fail("bad_request", "upload needs the ref of an <input type=file>; if it is hidden, find it with browser_evaluate.");
      await send(tabId, "DOM.setFileInputFiles", { backendNodeId: backendNodeId(tab, step.ref), files: step.paths });
      return `attached ${step.paths.length} file(s)`;
    }
    case "wait":
      await sleep(Math.min(Math.max(Number(step.ms) || 1000, 0), 10000));
      return "waited";
    default:
      return fail("bad_request", `Unknown action "${step.action}".`);
  }
}
