// Text rendering of recorded network requests.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatSize } from "@earendil-works/pi-coding-agent";

export function requestLine(request: any): string {
  const outcome = request.error ?? request.status ?? "pending";
  const extra = [
    request.type,
    request.size !== undefined ? formatSize(request.size) : null,
    request.durationMs !== undefined ? `${request.durationMs} ms` : null,
    request.frames ? `${request.frames} messages` : null,
  ].filter(Boolean);
  return `${request.id} ${outcome} ${request.method} ${request.url}${extra.length ? ` (${extra.join(", ")})` : ""}`;
}

const headerLines = (headers: Record<string, string> | undefined) =>
  Object.entries(headers ?? {})
    .map(([name, value]) => `  ${name}: ${String(value).replaceAll("\n", "\n    ")}`)
    .join("\n") || "  (none recorded)";

export function requestDetail(detail: any): string {
  const facts = [detail.type, detail.protocol, detail.remoteAddress, detail.fromCache ? "from cache" : null, detail.fromServiceWorker ? "from service worker" : null]
    .concat(detail.durationMs !== undefined ? `${detail.durationMs} ms` : null, detail.size !== undefined ? `${formatSize(detail.size)} on the wire` : null)
    .filter(Boolean);
  const lines = [
    `${detail.id} ${detail.method} ${detail.url}`,
    `Status: ${detail.error ? `failed (${detail.error})` : detail.status !== undefined ? `${detail.status} ${detail.statusText ?? ""}`.trim() : "pending"}${facts.length ? ` — ${facts.join(", ")}` : ""}`,
  ];
  if (detail.time) lines.push(`Started: ${new Date(detail.time).toISOString()}`);
  if (detail.initiator) lines.push(`Initiator: ${detail.initiator}`);
  if (detail.document && detail.document !== detail.url) lines.push(`Document: ${detail.document}`);
  lines.push("", "Request headers:", headerLines(detail.requestHeaders));
  if (detail.postData !== undefined) lines.push("", "Request body:", detail.postData);
  else if (detail.postDataError) lines.push("", `Request body: unavailable. ${detail.postDataError}`);
  if (detail.status !== undefined) lines.push("", "Response headers:", headerLines(detail.responseHeaders));

  if (detail.frames) {
    lines.push("", `Messages (${detail.frames.length} of ${detail.frameCount} kept):`);
    for (const frame of detail.frames) {
      const arrow = frame.direction === "sent" ? "→" : "←";
      lines.push(`${arrow} ${frame.event ? `[${frame.event}] ` : ""}${frame.binary ? "(binary, base64) " : ""}${frame.data}`);
    }
  }

  if (detail.status !== undefined && !detail.finished && !detail.frames) lines.push("", "Response body: still loading (headers arrived; the page has not finished reading the body).");
  else if (detail.bodyError) lines.push("", `Response body: unavailable. ${detail.bodyError}`);
  else if (detail.body !== undefined) {
    const label = `Response body (${detail.mimeType || "unknown type"}${detail.bodyTruncated ? ", truncated at 10 MB" : ""})`;
    if (detail.base64) {
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-browser-")), `${detail.id}.bin`);
      const bytes = Buffer.from(detail.body, "base64");
      fs.writeFileSync(file, bytes);
      lines.push("", `${label}: binary, ${formatSize(bytes.length)}, saved to ${file}`);
    } else lines.push("", `${label}:`, detail.body === "" ? "(empty)" : detail.body);
  }
  return lines.join("\n");
}
