# AGENTS.md

Guidance for AI coding agents working in this repo.

## What this is

`remote-iterm` controls the macOS **iTerm2** app from a phone browser on the same network (LAN or Tailscale). It's a fork of `mammadovziya/remote-iterm`. There's no database and no auth. The Node server drives iTerm2 through AppleScript (`osascript`). It reads screen contents through a Python helper that uses iTerm2's Python API, and falls back to AppleScript plain text when the helper isn't available. Everything is pushed to a React PWA over Socket.IO.

```
phone (React PWA, :7292 Vite dev server)
   │  socket.io  ws://<host>:7291  (per-message deflate)
   ▼
server/index.js  (express + socket.io, polling loops)
   ├─ server/iterm.js   execFile("osascript")  ──▶ iTerm2   state, typing, keys, focus, tabs
   └─ server/screen.js  JSON lines over stdio
        └─ server/screen.py  (iterm2 Python API, websocket) ──▶ iTerm2   styled screen + cursor
```

macOS only (`"os": ["darwin"]`), Node >= 18. The first run asks macOS for Automation permission (terminal → iTerm, and Finder for screen size).

## Layout

| Path | Purpose |
|---|---|
| `iterm-server` | Bash launcher, and also the npm `bin` (`remote-iterm`). Handles `start` (the default), `stop`, `restart`, `status` and `logs`. Starts the server and Vite with `exec`, so the PIDs in `.iterm-server.pid` are the real node and vite processes. `stop` also kills anything listening on 7291 or 7292 whose cwd is inside the repo. Logs go to `.iterm-server.log`. |
| `package.json` (root) | npm package metadata. `postinstall` runs `npm install` in `server/` and `client/`. Has no deps of its own. |
| `server/index.js` | Socket.IO server on **7291**. Handles socket events, a content poll loop (150 ms) and a state poll loop (1 s), and colors the tab on focus. |
| `server/iterm.js` | The AppleScript bridge. Every iTerm operation lives here. `parseState()` turns the line protocol into JSON. |
| `server/screen.py` | A long-lived helper that uses the `iterm2` Python package. Each request returns the last N rows (500 by default; set `REMOTE_ITERM_LINES` to change it) as styled runs, with soft-wrap flags and the real cursor position. A read takes ~64 ms at 500 rows (~16 ms at 150), against ~350 ms for AppleScript. Deflated, 500 rows is about 6.5 KB per update. Its venv lives in `server/.venv` (gitignored, from `requirements.txt`) and the launcher creates it on first start. It needs iTerm2 > Settings > General > Magic > **Enable Python API**. |
| `server/screen.js` | Spawns and supervises `screen.py` and retries it every 15 s if it dies. `getScreen(sid)` returns `null` when the helper is unavailable, and the caller then uses AppleScript text. `screenToText()` gives the plain text. |
| `server/diag.js` | Debug helper: `node server/diag.js` dumps the current iTerm state as JSON. |
| `client/` | Vite + React 18 + TS + Tailwind 3. **It's served by the Vite dev server (`npx vite --host --port 7292`), not a production build.** |
| `client/src/App.tsx` | Almost the whole UI (~1200 lines, one component plus `QuickBtn` and `VirtualKeyboard`). |
| `client/public/` | PWA manifest and icons. |
| `index.html` (root) | A standalone marketing/landing page. Not part of the app, and Vite doesn't serve it. |

## Server ⇄ client protocol (Socket.IO)

Client → server: `execute {sessionId, command}`, `broadcast {command, sessionIds}`, `sendKeys {sessionId, keys}`, `getContent {sessionId}`, `getAllContent {sessionIds}`, `focus {windowId, tabIndex}`, `switchTab dir`, `newTab`, `closeTab`, `renameSession {sessionId, name}`, `ping cb`.

Server → client: `state WindowState[]`, `content {sessionId, content, screen?}`, `screenSize {width, height}`. `content` is always plain text, used for copy and alerts. `screen` is present when the Python helper works:
```ts
Screen { lines: { r: Run[]; w?: 1 /*soft-wrapped*/ }[]; cursor: { row; col /*UTF-16 offset*/ } | null; cols }
Run { t; fg?: "#rrggbb" | 0-255; bg?; b?; f? /*faint*/; i?; u?; v? /*inverse*/ }
```

Types (mirrored by hand in `App.tsx`; keep them in sync with `parseState`):
```ts
WindowState { id; isFront; bounds {x,y,w,h}; tabs: Tab[] }
Tab { index /*1-based*/; id /*"<winId>-<index>"*/; isSelected; sessions: Session[] }
Session { id; name }
```

How it behaves:
- The server tracks one global `activeSessionId`: the selected tab of the frontmost window, taking the first session only. The 150 ms poll pushes only that session's content, to all clients, and only when it changed. Other sessions, such as the split pane, get content only through explicit `getContent` / `getAllContent` calls.
- With the helper, content is the last 500 rows. The AppleScript fallback cuts it to the last 5000 chars. The poll only emits when the JSON of the screen changes, so cursor moves and color changes count.
- `focus` activates iTerm on the Mac. It also writes an OSC 6 tab-color escape straight to the session's TTY, with the color picked from `TAB_COLORS` by window index.
- The client connects to `http://${location.hostname}:7291`, so the WS port has to be reachable on whatever hostname served the UI (LAN IP, `localhost` or a Tailscale name).

## Gotchas

- **Never splice user input into AppleScript source.** `runAppleScript(script, args)` uses `execFile('osascript', ['-e', script, ...args])`. Scripts read dynamic values with `item N of argv`, and `withSession(body, fallback)` binds the matching session as `s`. This is how quotes, backslashes and raw control bytes get through untouched. AppleScript string literals don't understand `\x1b`; that escape is a syntax error.
- **Keys are raw bytes.** The client sends real characters (`'\x1b'`, `'\x03'`, `'\x1b[Z'`, ...). Enter is **CR (`\r`)**. LF is Ctrl+J, which Claude Code treats as "insert newline".
- **Submitting into Claude Code.** `executeCommand` types the text with `newline NO`, waits `SUBMIT_DELAY`, then sends CR as a separate write. If text and CR arrive in one chunk, Claude Code treats the chunk as a paste and leaves the prompt unsent. This was tested and confirmed with long prompts.
- **Two render paths in `App.tsx`.**
  - **Styled:** `buildStyledLines`, then `StyledTerminal`. Used when the session has a `screen` (kept in `screenCacheRef`; `setScreenTick` triggers the re-render). It uses real colors and dim, joins soft-wrapped rows so the phone re-wraps them, and draws the cursor at its real cell. This is how Claude Code's dim suggestion text shows up as dim, with the cursor in front of it.
  - **Plain:** `colorizeLines`, then `TerminalLines`. The fallback, which guesses colors with regexes and draws a fake cursor at the end.
  - **Both** trim trailing width padding, collapse leading padding of 24 or more spaces (Claude Code's right-aligned notices), turn `─` separator rows into one rule, and swap `⏵⏺⎿` for glyphs that phone fonts have.
- **Scrolling works like a terminal.** Each pane is "following" (pinned to the bottom) until the user scrolls up more than 48 px. Then `followPrimary`/`followSplit` goes false and the pane renders a frozen snapshot (`primaryViewRef`/`splitViewRef`), so new output doesn't move the text being read. A sticky **LIVE** pill (`JumpToLive`) jumps back. Following resumes when you scroll back down or switch sessions. `StyledLineView` is memoized on `line.sig`, so spinner ticks only re-render the lines that changed. The content panes use `overscroll-contain` (no pull-to-refresh), and the viewport meta has `interactive-widget=resizes-content`, which keeps the bottom bar above the on-screen keyboard.
- **Reaching it from the phone.** The launcher shows the Tailscale MagicDNS URL when Tailscale is running, and the QR code points at it. `vite.config.ts` allows any `*.ts.net` host. The LAN URL only works when the phone is on the same Wi-Fi and its VPN doesn't take over LAN traffic.
- **Security.** The server has no auth and listens on `0.0.0.0`, so anyone who can reach port 7291 can type into your terminals.
- **Each AppleScript call is a new `osascript` process.** Session lookups walk every window, tab and session in a loop. Keep the poll intervals in mind before you add per-tick calls.
- **Errors are swallowed.** Most bridge functions return `[]` or `""` when they fail. Check `.iterm-server.log` when something goes silently wrong.
- **Installing globally or with `npm link`.** The launcher has to resolve symlinks to the real repo path (`pwd -P`). If Vite's root sits under a `node_modules` path, its dep scanner skips `index.html` and `socket.io-client` breaks (`debug` has no default export). `optimizeDeps.entries: 'index.html'` in `vite.config.ts` guards against this.
- **Remote hostnames.** Vite blocks unknown `Host` headers. IPs, `localhost` and `*.ts.net` are allowed. Add other hostnames with `REMOTE_ITERM_ALLOWED_HOSTS=host1,host2` in the environment that starts `remote-iterm`. Don't commit personal hostnames.
- `tsconfig` has `noUnusedLocals` and `noUnusedParameters` on. `npm run build` in `client/` runs `tsc` and fails on unused symbols.

## Commands

```bash
# install deps. A root `npm install` runs a postinstall that npm 11 blocks
# (EALLOWSCRIPTS), so install each package directly:
(cd server && npm i) && (cd client && npm i)

# the global `remote-iterm` command is an `npm link` to this repo
npm link --ignore-scripts

remote-iterm           # start (same as ./iterm-server)
remote-iterm stop
remote-iterm restart   # needed after server/ changes
remote-iterm status
remote-iterm logs      # tail -f .iterm-server.log

node server/diag.js                  # dump iTerm state
(cd client && npx tsc --noEmit)      # typecheck the client
echo '{"id":1,"session":null}' | server/.venv/bin/python server/screen.py   # dump the styled screen
```

There are no tests and no linter. To verify a change, typecheck the client, restart, and try it in a phone or desktop browser on `http://localhost:7292`. Server changes need `restart` (there's no nodemon). Client changes hot-reload through Vite.

## Conventions

- Server: CommonJS, plain JS, 4-space indent. Client: ESM + TS, 2-space indent, Tailwind utility classes inline, accent `#10b981`.
- Put new iTerm capabilities in `server/iterm.js` as a function, add a socket handler in `server/index.js`, and wire the `emit` into `App.tsx`.
- Ports 7291 and 7292 are hardcoded in `iterm-server`, `server/index.js`, `client/vite.config.ts` and `App.tsx` (`SOCKET_URL`). Change all four together.
