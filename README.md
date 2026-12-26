# pi-browser

Lets [Pi](https://pi.dev) drive your real Chrome: your profile, your logins, your open tabs. No relaunch, no remote-debugging flag.

Same shape as Claude in Chrome and the Codex Chrome plugin: a browser extension, a native-messaging host that Chrome spawns, and a local socket the agent connects to.

```
Pi tools (pi/)  ──unix socket──▶  host/host.mjs  ──native messaging──▶  extension/  ──chrome.debugger──▶  tab
                ~/.pi/browser/<pid>.sock (0600, dir 0700)
```

## Install

```bash
pnpm run setup                                 # registers the native host for every installed Chromium browser
node scripts/install.mjs install --browser "Google Chrome"   # or for one browser only
```

Both write `~/.pi/browser/pi-browser-host`, which pins the `node` binary that ran the command; rerun after removing that Node version.

Then, once per browser profile:

1. Open `chrome://extensions`, enable Developer mode.
2. Load unpacked → the `extension/` folder of this repo.
3. `pnpm run doctor` should print all `ok`.

Register the Pi side:

```bash
pi install /Users/you/Projects/pi-browser     # or: pi -e ./pi/index.ts for one run
```

The extension ID is fixed (`ededcecagjbbpmadbdaaihpcpjkimihd`) by the `key` in `extension/manifest.json`, so the native host manifest keeps matching. The private half of that key is not needed for unpacked installs.

## Use

Ask Pi for something that needs your browser. Tools:

| Tool | Purpose |
|---|---|
| `browser_tabs` | list, list_all, open, claim, release, close, keep, activate |
| `browser_navigate` | URL, back, forward, reload |
| `browser_snapshot` | accessibility tree with `[ref=eN]` element refs |
| `browser_act` | batched steps: click, fill, type, press, select, hover, scroll, upload, dialog, wait |
| `browser_screenshot` | JPEG of the viewport or full page |
| `browser_evaluate` | run a JS expression in the page |
| `browser_read` | page text, console messages, network log and full request detail |

`/browser status | doctor` in Pi.

## Behaviour

- **No per-site approval.** Pi can open and act on any `http(s)` site in your Chrome, as you, without asking.
- **Tab ownership.** Pi only acts on tabs it opened or that it claimed. Tabs it opens go in an orange "Pi" tab group, in the background. A claimed tab stays where it is and can be released but not closed by Pi.
- **Cleanup.** When the Pi session ends, tabs Pi opened are closed unless marked `keep`; claimed tabs are released. On `/reload` the session keeps its tabs.
- **Debugger bar.** Chrome shows "Pi Browser started debugging this browser" while Pi is working. The debugger detaches when the agent goes idle, so the bar goes away between turns. Dismissing the bar, or pressing **Stop Pi** in the extension popup, stops control until the next turn.
- **Network.** While Pi is working on a tab it records every request from the page, its iframes and workers: method, URL, status, type, size, timing. `browser_read` with a `requestId` returns one request in full: request and response headers (including `Cookie` and `Set-Cookie`), request body, response body, and WebSocket/EventSource messages. Recording stops when the agent goes idle. XHR/fetch response bodies up to 1 MB are kept across turns; other bodies must be read in the turn they were loaded, before the page navigates. The log holds the last 1000 requests per tab.
- **Not supported.** `chrome://` pages, the Web Store, `file://` URLs, incognito windows, and tabs another extension is already debugging.

## Security notes

- The socket is only reachable by your user (directory 0700, socket 0600), and the client refuses to dial a socket or directory with other owners or wider permissions.
- There is no site allowlist: once the extension is loaded, Pi (or any program running as your user that connects to the socket) can use every site you are logged into.
- Network detail includes session cookies and auth tokens for the sites in controlled tabs. Reading it puts them in the model's context and the session file.
- Page content is untrusted. The tool guidelines tell the model to treat it as data and to confirm before sending, buying, deleting or changing settings, but that is guidance to the model, not a hard gate.

## Develop

```bash
pnpm test              # host relay, framing, socket permissions (no browser)
pnpm run test:e2e      # real Chrome for Testing + extension + host, throwaway profile; add --headed to watch
```

`test:e2e` looks for a Playwright-installed Chrome for Testing under `~/Library/Caches/ms-playwright`; set `PI_BROWSER_TEST_CHROME` to use another binary. Branded Google Chrome ignores `--load-extension`, so it cannot run this test.

Environment overrides: `PI_BROWSER_DIR` (socket directory), `PI_BROWSER_MANIFEST_DIRS` (where `setup` writes the manifest).

Host log: `~/.pi/browser/host.log` (JSON lines; start and errors only).

## Layout

```
extension/   MV3 extension: background.js (host port, dispatch), lib/ (cdp, sessions, handlers, snapshot, input), popup
host/        native messaging host: relays frames between Chrome stdio and the socket
shared/      framing, socket paths, client (used by host, Pi extension, tests)
pi/          Pi extension: tools, /browser command
scripts/     install.mjs: setup, doctor
test/        host.test.mjs, e2e.mjs, fixture.html
```
