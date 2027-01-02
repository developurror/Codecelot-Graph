# VS Code debugger surfaces

Make Visual Studio Code more visual: the graph visualizes the
debugger VS Code already has, instead of reinventing one. Our own
CDP live mode stays for quick attach with no launch configuration;
when the user runs their own launch/attach configuration, the
graph reacts to that session.

## What stable API exposes

| Surface | API | Graph use |
| --- | --- | --- |
| Session lifecycle | `vscode.debug.onDidStartDebugSession`, `onDidTerminateDebugSession`, `onDidChangeActiveDebugSession`, `activeDebugSession` | Toast on session start; know a session exists |
| DAP traffic (read-only) | `registerDebugAdapterTrackerFactory("*", …)` → `onDidSendMessage` | `stopped` events light stack nodes + timeline events |
| Stack/scopes/variables | `DebugSession.customRequest("stackTrace" / "scopes" / "variables" / "evaluate")` | Map frames to nodes; top-frame locals as tracked values |
| Breakpoints | `vscode.debug.breakpoints`, `onDidChangeBreakpoints`, `addBreakpoints`, `removeBreakpoints`, `SourceBreakpoint`, `FunctionBreakpoint` | Badge counts on nodes; panel toggles a breakpoint at the node body |
| Active frame | `vscode.debug.activeStackItem`, `onDidChangeActiveStackItem` | Available; not yet wired (tracker covers stops) |
| Launch configs | `debug.startDebugging`, `registerDebugConfigurationProvider`, `.vscode/launch.json` | Available; user starts sessions their way for now |
| Debug console | `vscode.debug.activeDebugConsole.appendLine` | Available; graph keeps its own toast |
| Custom events | `onDidReceiveDebugSessionCustomEvent` | Adapter-specific; unused |

## What it does not expose

- No API to read or render the Variables/Watch UI state; values
  come only through DAP `scopes`/`variables` requests, which is
  what the tracker path uses. Watch expressions the user typed
  are not readable.
- No API to step/continue/pause another session's threads
  directly; DAP requests through `customRequest` are possible
  but stepping stays in VS Code's own toolbar by design.
- No breakpoint "hit" event; hits arrive as DAP `stopped`
  events with `reason: "breakpoint"`.
- Tracker messages are read-only observation; requests cannot
  be modified or blocked from a tracker.

## Mapping into the graph

- `stopped` → `stackTrace` → frames mapped by file/line to
  nodes (smallest containing range) → lit in order, one timeline
  event per frame node, top frame carries capped/redacted locals.
- Editor breakpoints → counted per containing node → red badge
  on the card, count in the side panel, toggle from the panel
  writes back through `addBreakpoints`/`removeBreakpoints`.
- Variables, watch, call stack, stepping: VS Code Run and
  Debug view, linked by the toast text, never duplicated.

No proposed APIs are used; everything above is stable
`vscode.debug` surface, so forks get the same behaviour.

## Frontend (browser) live

Choice: VS Code debugger first, direct CDP as fallback —
complement, not duplicate.

- **Preferred: VS Code debugger launch of the configured
  browser** (`codecelotGraph.liveBrowserKind`). Chromium family
  rides js-debug: Chrome `{ type: "chrome" }`, Edge
  `{ type: "msedge" }`, Opera/Brave/Chromium type chrome plus
  `runtimeExecutable` (override path in
  `codecelotGraph.liveBrowserExecutable`); `pwa-chrome`/
  `pwa-msedge` on older builds/forks via the advanced
  `codecelotGraph.liveBrowserDebugType`. Firefox rides the
  Debugger for Firefox extension (`{ type: "firefox", request:
  "launch", url, webRoot, firefoxExecutable? }`); when that
  extension is absent the start fails with an error toast naming
  it, backend unaffected.
  js-debug owns source-map resolution for Vite-served modules
  and `.vue` script blocks, stepping, and variables. We arm
  temporary logpoints at client node bodies (Vue handlers, store
  actions, api helpers) through `addBreakpoints`, skipping
  locations the user already has. A logpoint never pauses, so
  VS Code never reveals the file or swaps to the Run and Debug
  view on a hit; the adapter sends the log message as a DAP
  output event carrying the node id, and the tracker lights
  the node plus the user-action circle wired to the handler
  and records the timeline, throttled per node by a short
  cooldown. The session config also sets
  `suppressDebugView` and `internalConsoleOptions: neverOpen`.
  Adapters without logpoint support fall back to a pause: the
  tracker then auto-continues (`customRequest("continue")`)
  only when the top frame is one of our armed nodes in our
  session, immediately for hot nodes inside the cooldown and
  after a deadline-capped locals capture otherwise. The
  user's own breakpoints, steps, and exceptions stay paused.
  No stable API hides breakpoints from the Breakpoints list,
  so the armed logpoints are visible while live; the start
  toast says how many and that Stop (or closing the browser)
  removes exactly the ones we added. `webRoot` must be the folder the dev server serves
  from (your frontend folder, e.g. `frontend/`); auto-detected from
  `vite.config.*`/`index.html` or set explicitly, because a
  wrong webRoot maps frames outside the workspace and nothing
  lights. Frames js-debug cannot map back arrive as served URLs
  and fall back to Vite segment-suffix file matching.
- **Fallback: direct CDP attach (Chromium only; Firefox does
  not speak CDP)** to a Chromium browser started with
  `--remote-debugging-port=9222`, reusing the Node live CDP
  session against the page target. Vite modules
  (`/src/views/Feed.vue?vue&type=script…`, `/src/api.ts`,
  `/@fs/…`) match client files by segment suffix and arm
  through inline source maps, then definition name; hashed
  build assets and dependency bundles match only through their
  source maps. This covers forks without a working chrome
  debug type and browsers already running, at the cost of
  owning pause/resume ourselves.

Generated configs: Firefox gets `reAttach: true` plus
`pathMappings` (app URL and `/src/` → web root and
webRoot/src); Chromium gets js-debug `pathMapping`
(`"/"` and `"/src"` → same folders), which js-debug supports
in its config defaults. Production bundles served by a
backend (hashed `/assets/*.js` on your backend port) need
`build: { sourcemap: true }` in vite.config plus a rebuild,
or breakpoints cannot bind; a cached preflight fetch of the
app HTML and bundle tail warns with that fix before frontend
start and still starts. Browser attach (running instance)
is a first-class frontend source: Firefox
`request: "attach"` to the debugger server on port 6000
(`liveBrowserAttachPort`; one-time about:config remote flags
+ `firefox -start-debugger-server`, snap included), Chromium
family js-debug attach on 9222. Auto-launch
(`liveBrowserAutoLaunch`, default on): when the TCP
preflight finds nothing listening, the host spawns the
detected browser detached with its debugger flag (Firefox
`-P codecelot-graph-dev --new-instance -start-debugger-server <port> <url>` on snap/flatpak (profile registered by editing profiles.ini directly — `-CreateProfile` silently does nothing while Firefox runs — with a one-time backup, existing sections and installs.ini untouched, re-read verified before launch; `-no-remote` was removed in Firefox 131), `--profile <devProfile> --new-instance …` native (Ubuntu's `/usr/bin/firefox` shim script is classified as the snap it execs; profile paths anchor to the passwd home, not a possibly rewritten extension-host `HOME`; toasts name the exact profiles.ini/HOME/executable), URL/port from Settings, dev profile seeded
with the remote-debugger prefs and snap-safe location, so
it runs beside the user's normal Firefox; Chromium
`--remote-debugging-port` plus a globalStorage
`--user-data-dir` profile), polls the port for up to 15s,
then attaches; a port that never opens names the
profile-forwarding fallback (quit Firefox, Start live).
Stop detaches only and never kills the browser, including
one we launched. With auto-launch off, the TCP preflight
names the manual steps when nothing answers; arming,
tracker lighting,
timeline, and auto-continue match launch mode, and Stop
detaches only — the browser keeps running. This is the
convenient path for single-instance browsers whose launch
collides with the window already open.

Limits: no headless Chrome in the build environment, so the
browser paths are unit-tested (config, web root, Vite matching,
arming scope, auto-continue, target picking, DAP `.vue` frame
mapping) and GUI-verified by hand; minified production bundles
without source maps stay unarmed by name; a hot client function
pauses briefly per hit on the DAP path (no cooldown there yet).

## Visual debugger on/off

`codecelotGraph.visualDebugger` (Settings tab toggle, default
on) gates the whole integration: armed frontend logpoints,
tracker lighting/timeline, auto-continue fallback, breakpoint
badges and panel toggling. Off, the tracker returns before
parsing any DAP message, frontend live refuses with a plain
note instead of arming, and switching off mid-session removes
armed logpoints and ends our browser session. The user's own
debug sessions and breakpoints are never touched either way;
graph, probe, and diff are unaffected.
