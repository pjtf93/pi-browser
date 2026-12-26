import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from "@earendil-works/pi-coding-agent";

export const text = (value: string) => ({ type: "text" as const, text: value });

export function pageHeader(info: { title?: string; url?: string; dialog?: { type: string; message: string } }): string {
  let header = `Page: ${info.title || "(untitled)"} — ${info.url || "about:blank"}`;
  if (info.dialog) header += `\nA JavaScript ${info.dialog.type} dialog is open: "${info.dialog.message}". Handle it with browser_act {action: "dialog"}.`;
  return header;
}

export function tabLine(tab: any): string {
  const owner = tab.controlled ? (tab.openedByPi ? "opened by Pi" : "user tab, claimed") : "user tab";
  return `[${tab.tabId}] ${tab.title || "(untitled)"} — ${tab.url} (${owner}${tab.keep ? ", keep" : ""}${tab.active ? ", active" : ""})`;
}

/** Truncate long page output; the full text is saved to a temp file the agent can read. */
export function clip(output: string, label: string): string {
  const truncation = truncateHead(output, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
  if (!truncation.truncated) return output;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-browser-")), `${label}.txt`);
  fs.writeFileSync(file, output);
  return `${truncation.content}\n\n[Truncated: ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}). Full output: ${file}]`;
}
