# Chrome extension browser link

The Chrome extension in `extensions/chrome/` embeds the OpenMausBot web UI in Chrome's side panel and lets
bots drive granted tabs through the extension's `chrome.debugger` CDP relay. It signs in without a pairing
code: it finds the OpenMausBot origin from the browser's `omb_session_*` login cookie and exchanges that
browser session for the extension's own session (`POST /api/extension/session`).

This recipe uses disposable processes only: an isolated harness fixture, a Vite dev server proxied to it on
port 5199, a tiny local test page, and a temporary Chrome for Testing profile. It never touches the person's
Chrome profiles or data directory, and is not in the `control-omb` map because extension login and tab
grants happen in real Chrome.

## Fixture

```sh
FAKE_CLAUDE_TOOL_CALLS='[{"name":"agent_browser_status","server":"browser","input":{}},{"name":"agent_browser_snapshot","server":"browser","input":{}},{"name":"agent_browser_eval","server":"browser","input":{"expression":"document.title = \"MausBot Auto E2E\"; 6 * 7"}}]' \
node --experimental-strip-types scripts/control-omb.ts launch
```

Copy the printed `url` as `FIXTURE`, then start the web UI on the extension's default port:

```sh
OMB_PORT=<FIXTURE port> OMB_UI_PORT=5199 node node_modules/vite/bin/vite.js
```

Serve any simple page on `http://127.0.0.1:5399/` with a `<button id="btn">` so snapshots have a ref. Do not
set `browserEngine.engine` in the fixture: the test proves a connected extension is used automatically.

## Browser check

Use Chrome for Testing (branded Chrome 137+ ignores `--load-extension`) with a fresh profile:

```sh
chrome.exe --headless=new --disable-gpu --no-first-run --no-default-browser-check \
  --remote-debugging-port=<port> --user-data-dir=<fresh temp profile> \
  --disable-extensions-except=<absolute path to extensions/chrome> \
  --load-extension=<absolute path to extensions/chrome> about:blank
```

1. Simulate the colleague's existing web login: create a normal session through the fixture
   (`POST /api/auth/pairing {}` then `POST /api/auth/pair {"code":…}`) and place its token in a cookie
   `omb_session_<fixture port>_test` for `127.0.0.1` (CDP `Storage.setCookies`).
2. Find the extension service worker target in `/json/list` (the one whose
   `chrome.runtime.getManifest().name` is `MausBot for Chrome`) and open
   `chrome-extension://<id>/panel/index.html` through CDP.
3. Do not type anything. If the extension booted before the cookie was placed, click `#auto-retry`; expected
   result: onboarding hides itself, status becomes `MausBot 可以使用此浏览器`, and the iframe loads
   `http://127.0.0.1:5199/?surface=chrome_extension#omb_token=…` with a token different from the web cookie.
   The extension also uses `http://127.0.0.1:5199` even though the cookie names the harness port.
4. Open the test page in a new tab. The panel footer shows `Test Page` and `让 MausBot 控制此标签页`.
5. Click the grant button: footer button becomes `收回此标签页`, status `MausBot 正在使用 1 个标签页`, the tab
   joins a blue group titled `MausBot`, and the page shows the bottom-right overlay pill.
6. Send a message to the starter bot (`scripts/control-omb.ts send --bot <id> --text "检查这个页面" --url <FIXTURE>`)
   and wait for `settled`. With no browser engine configured, the bot's calls still run in the granted tab:
   the page title becomes `MausBot Auto E2E` and `agent_browser_snapshot` leaves `data-omb-ref` attributes.
7. Click `收回此标签页` (or the overlay's `收回`): the grant disappears, the tab leaves the group
   (`groupId: -1`), and the overlay hides.

Clean up only the processes and temporary profile this recipe started (never the person's running app).

## Last run

2026-12-29, Windows, Node 24.16, Chrome for Testing 153.0.8010.47, Vite 7.3.6, isolated fixture with no engine
configured: cookie-based auto login without typing, web UI iframe load, tab grant/group/overlay, real bot turn
calling `agent_browser_status`, `agent_browser_snapshot` and `agent_browser_eval` (page title changed, refs
created), and revoke all passed. Unit suites covering the same code: `server/extensions/bridge.test.ts`,
`server/extensions/session.test.ts`, `server/browser/extension-engine.test.ts`, the extension cases in
`server/host/browser.test.ts`, `src/lib/extension-link.test.ts`, `server/static-files.test.ts`,
`server/request-auth.test.ts`.
