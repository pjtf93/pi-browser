const statusEl = document.getElementById("status");
const sessionsEl = document.getElementById("sessions");

function el(tag, props = {}, children = []) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function render(state) {
  const { status, clients } = state;
  statusEl.className = `status ${status.connected ? "ok" : "bad"}`;
  statusEl.textContent = status.connected
    ? `host running (pid ${status.hostPid}) · ${clients} Pi session${clients === 1 ? "" : "s"} connected`
    : `host not running: ${status.error || "unknown"} — run "pnpm run setup" in pi-browser`;

  sessionsEl.replaceChildren(
    ...(state.sessions.length
      ? state.sessions.map((session) =>
          el("section", {}, [
            el("h2", {}, [
              session.name + (session.stopped ? " (stopped)" : ""),
              el("button", { type: "button", textContent: "forget", onclick: () => send("forget", { sessionId: session.id }) }),
            ]),
            el(
              "ul",
              {},
              session.tabs.map((tab) => el("li", { className: tab.attached ? "live" : "", title: tab.url, textContent: `${tab.owned ? "" : "(yours) "}${tab.title || tab.url}` })),
            ),
          ]),
        )
      : [el("p", { className: "empty", textContent: "Pi is not controlling any tabs." })]),
  );
}

async function send(type, extra = {}) {
  render(await chrome.runtime.sendMessage({ type, ...extra }));
}

document.getElementById("stop").addEventListener("click", () => send("stop"));
document.getElementById("reconnect").addEventListener("click", () => send("reconnect"));
send("state");
