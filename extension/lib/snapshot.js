// Accessibility-tree snapshot with stable-per-snapshot element refs (e12) that map to backend DOM node ids.
import { send } from "./cdp.js";

const INTERACTIVE = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "listbox", "option", "checkbox", "radio", "switch", "slider",
  "spinbutton", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "treeitem", "textarea", "colorwell", "popupbutton",
]);
const SKIP = new Set(["none", "generic", "presentation", "inlinetextbox", "linebreak", "rootwebarea", "ignored"]);
const STATE_PROPS = ["checked", "expanded", "selected", "disabled", "pressed", "required", "invalid", "readonly"];

const value = (field) => (field && field.value !== undefined ? String(field.value) : "");
const clip = (text, max = 160) => (text.length > max ? `${text.slice(0, max)}…` : text);

function describe(node) {
  const props = [];
  for (const prop of node.properties || []) {
    if (!STATE_PROPS.includes(prop.name)) continue;
    const v = prop.value?.value;
    if (v === true || v === "true") props.push(prop.name);
    else if (v === "mixed") props.push(`${prop.name}=mixed`);
    else if (prop.name === "expanded" && (v === false || v === "false")) props.push("collapsed");
  }
  const level = (node.properties || []).find((prop) => prop.name === "level");
  if (level) props.push(`level=${level.value.value}`);
  return props;
}

/**
 * @param tab session tab record; its refs map is replaced, the counter keeps growing so stale refs never alias.
 */
export async function snapshot(tabId, tab, { interactiveOnly = false, maxNodes = 2500 } = {}) {
  const { nodes } = await send(tabId, "Accessibility.getFullAXTree");
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const root = nodes.find((node) => !node.parentId) || nodes[0];
  const refs = new Map();
  const lines = [];
  let count = 0;
  let truncated = false;

  const visit = (node, depth, parentName) => {
    if (!node || truncated) return;
    const role = value(node.role);
    const key = role.toLowerCase();
    const name = value(node.name).replace(/\s+/g, " ").trim();
    const focusable = (node.properties || []).some((prop) => prop.name === "focusable" && prop.value?.value === true);
    const interactive = INTERACTIVE.has(key) || (focusable && !SKIP.has(key));
    let childDepth = depth;
    let childParentName = parentName;

    const hidden = node.ignored || SKIP.has(key);
    const isText = key === "statictext";
    let show = !hidden && (interactive || isText || name !== "" || ["heading", "img", "image", "dialog", "alert", "table", "row", "cell", "list", "listitem", "navigation", "main", "form", "banner", "status", "iframe"].includes(key));
    if (isText && (name === "" || parentName.includes(name))) show = false;
    if (interactive ? false : interactiveOnly && key !== "heading" && key !== "dialog" && key !== "alert") show = false;

    if (show) {
      if (++count > maxNodes) {
        truncated = true;
        return;
      }
      let line = `${"  ".repeat(depth)}- `;
      if (isText) line += `text: ${clip(name, 300)}`;
      else {
        line += role;
        if (name) line += ` "${clip(name)}"`;
        const val = value(node.value);
        if (val && val !== name) line += ` value="${clip(val, 80)}"`;
        const props = describe(node);
        if (props.length) line += ` [${props.join(", ")}]`;
        if (interactive && node.backendDOMNodeId) {
          const ref = `e${++tab.refCounter}`;
          refs.set(ref, node.backendDOMNodeId);
          line += ` [ref=${ref}]`;
        }
      }
      lines.push(line);
      childDepth = depth + 1;
      childParentName = name || parentName;
    }
    for (const childId of node.childIds || []) visit(byId.get(childId), childDepth, childParentName);
  };

  visit(root, 0, "");
  tab.refs = refs;
  if (truncated) lines.push(`… truncated at ${maxNodes} nodes; use mode "interactive" or browser_evaluate for the rest.`);
  return { tree: lines.join("\n") || "(empty page)", refCount: refs.size, truncated };
}
