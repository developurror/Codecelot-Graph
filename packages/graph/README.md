# Codecelot Graph

Make Visual Studio Code more visual — visual graph, debugger, performance and diff visualisation for your codebase.
Blocks are functions, wires are calls, entry points are badged.
Click a node and the editor jumps to its definition.
Move the cursor in code and the matching node highlights.

## Open it

- Click the ocelot icon in the activity bar (left icon bar), or
- Run **Codecelot Graph: Open Graph** from the command palette to open
  the graph in a panel beside your editor.

Both surfaces show the same graph and stay in sync.

## Setup checklist (read before frontend live)

> **Frontend live needs source maps.** Without them, client
> breakpoints cannot bind to your `.vue`/`.ts` files and few or
> no client nodes will light. The extension checks before
> starting and warns in a toast when the served bundle has no
> source map, but it cannot create maps for you.

- [ ] **App running first.** Browser live opens a browser
  against your already-running app; it does not start your
  dev server or container.
- [ ] **Source maps, one of:**
  - Vite **dev server** (usually `http://localhost:5173`):
    maps are generated automatically, nothing to configure.
  - **Production bundle served by your backend** (for example
    a Docker container serving the built frontend on
    `http://localhost:PORT`, your backend's port): add `build: { sourcemap: true }`
    to `vite.config`, then **rebuild the app/container**
    (`docker compose up --build`) so the served bundle carries
    `sourceMappingURL`. This is the step most setups miss.
- [ ] **Browser debugger available:**
  - Chrome / Edge: built into VS Code (js-debug), nothing to
    install.
  - Opera / Brave / Chromium: built-in debugger plus the
    browser installed; set the executable in Settings if it is
    not on PATH.
  - Firefox: install the **Debugger for Firefox** extension
    (`firefox-devtools.vscode-firefox-debug`) — VS Code has no
    built-in Firefox debugger. Firefox cannot use the CDP
    attach fallback (Chromium only).
- [ ] **Settings → Live run:** backend source and frontend
  source configured (each can be off), browser kind picked,
  Browser URL matches where the app actually answers, web
  root is the folder holding `index.html` (e.g. `frontend/`,
  auto-detected when empty).
- [ ] **Docker-served frontend:** the container must serve the
  rebuilt bundle with maps (above); the generated debug config
  maps the app URL back to the web root (`pathMappings` on
  Firefox, `pathMapping` on Chromium), so no `launch.json`
  editing is needed.

| Browser | Frontend source | Requirement |
| --- | --- | --- |
| Chrome | Browser debugger | Built into VS Code (js-debug) |
| Edge | Browser debugger | Built into VS Code (`msedge`) |
| Opera / Brave / Chromium | Browser debugger | Browser installed; executable setting if off PATH |
| Firefox | Browser debugger | Debugger for Firefox extension |
| Firefox | Browser attach (running instance) | Debugger for Firefox extension + one-time `about:config` flags, Debugger for Firefox extension; the extension launches a separate dev-profile Firefox with `-start-debugger-server` itself (port 6000, flags seeded) |
| Any Chromium family | Browser attach (running instance) | Nothing: the extension launches it with `--remote-debugging-port=9222` when no instance answers |
| Any Chromium family | Browser CDP attach | Browser started with `--remote-debugging-port=9222` |
| Firefox | Browser CDP attach | Not possible: Firefox does not speak CDP |

**Troubleshooting: Firefox `connect ECONNREFUSED 127.0.0.1:6000`.**
Port 6000 is the Firefox debugger server the Debugger for
Firefox adapter connects to after launching Firefox. On
Ubuntu, Firefox is usually the **snap** build, and snap
confinement can stop that server from starting when the
adapter's temporary profile sits in `/tmp` or a hidden home
folder. Codecelot Graph detects the install kind and points
the profile inside the snap's own folder
(`~/snap/firefox/common/codecelot-graph-firefox`) for snap
builds, and a non-hidden home folder for flatpak. If it
still fails: check no other process holds port 6000, set
**Frontend browser executable** in Settings to your Firefox
path, or install the non-snap Firefox build (Mozilla apt
repository / tarball) and point the setting at it. The
backend side keeps running either way.

## Modes

- **Edition** — logic map: what calls what.
- **Debug** — state and errors; a failing node and its editor lines
  highlight red.
- **Performance** — call count and self time per node, with a budget
  you set per node. Over-budget nodes are flagged.
- **Diff** — changed nodes show added/removed line counts from
  `git diff HEAD` plus untracked files. Clicking a node opens the
  VS Code diff editor for its file and a summary panel, no probe.
- **Settings** — grid, hide-filtered default, live run starting
  point, and probe options. Changes write workspace configuration
  (`codecelotGraph.*`) and apply immediately.

Feedback (live state, armed counts, errors) appears as a dismissible
toast at the bottom of the graph view; info toasts expire on their
own, errors stay until dismissed.

## Probe

Select a node to open the probe panel.
Inputs come from the function signature, with types shown.
Structured types (a `DbPost` parameter, say) resolve against the
interface or type alias in your workspace and open as an editable
JSON mock with the real field names and guessed values.
Edit the mock values, run the probe, and see values, call counts, and
time per node in the chain.
Probe code runs in a sandbox with no file, network, or process access,
inside a one-shot worker thread with a memory limit and a hard
deadline, so a looping or allocating chain cannot freeze the editor.
Imports it cannot load are stubbed and named in the result.
JSX components (`.tsx`/`.jsx`) return a plain element object, with
React hooks stubbed to their initial values. Class methods probe
directly: static methods as-is, instance methods on a fresh instance
built with mocked constructor arguments (the result says so).

## Vue client

`.vue` single-file components are indexed alongside the server:
component nodes (props as inputs, emits listed), functions inside
`<script setup>`, template `@click` handlers as user-action callers,
child component usage, and Pinia `defineStore` nodes wired from
`useXStore()` calls.
Client `fetch` / `api.get(...)` calls with literal paths wire to the
matching server route node, and routes wire to their handler, so a
click can be followed from template to handler to route to server.
Exact method+path matches are labelled resolved; a path prefix
difference (client `/api/items`, route `/posts`) is labelled guessed.
Functions inside a component script can be probed like any function.
Probing the component or store node itself is refused with a note;
probe a function inside it instead.

## Live lighting

**Start live** lights nodes in the order they run while you use
the app. Backend and frontend sessions run **simultaneously**:
configure both sides in Settings → Live run (Backend source,
Frontend source) and Start live starts them together, one merged
timeline, hits tagged backend/frontend, a frontend api call
followed by its backend route reading as one chain. The toolbar
button is a **Start/Stop** toggle using the Settings
configuration; backend/frontend indicators sit on the right.
For a one-run override, run **Codecelot Graph: Start Live (Pick
Starting Point)** from the command palette: its first entry,
**Use settings configuration**, shows the configured summary
(e.g. Backend: Docker your-service · Frontend: Browser
localhost:3000); entries below add/restart one side, running
sides are marked, and each running side has its own Stop entry.
**Stop** stops all sessions and resets live state. Starting
points:

- **Docker: run with inspector (temporary override)** — when a
  compose file (`docker-compose.yml`, `docker-compose.yaml`,
  `compose.yml`, `compose.yaml`) is in the workspace root. Pick a
  Node service (several services are listed individually). The
  extension writes a temporary override compose file in its own
  storage — your compose file is never modified — adding
  `127.0.0.1:9229:9229` port publishing and
  `NODE_OPTIONS=--inspect=0.0.0.0:9229` (appended to any existing
  `NODE_OPTIONS`), runs `docker compose -f <yours> -f <override>
  up -d <service>`, waits for the inspector, and attaches. The
  service command, watch mode included, runs exactly as written.
  **Stop** detaches and stops the service; `docker compose up`
  restores the plain service. Build services are judged by their
  Dockerfile's final/target stage and CMD/ENTRYPOINT, so
  `build: .` with a Node Dockerfile works even when compose has
  no image or command. If Node cannot be confirmed, the runner
  still tries with a warning (`NODE_OPTIONS` is harmless on a
  non-Node service, but no inspector will answer); only positively
  non-Node services such as postgres/nginx are refused. Missing
  Docker/compose or port 9229 already in use stop with a plain
  explanation.
- **Package script: npm run dev** — `dev`/`start`/`server` scripts
  from `package.json`, run exactly as written (tsx watch, nodemon,
  vite) with the inspector injected through
  `NODE_OPTIONS=--inspect=127.0.0.1:9229`.
- **Spawn command** — runs `codecelotGraph.liveCommand` here with
  the Node inspector attached.
- **Attach to running app on 9229** — connects to an
  already-running Node process. When an inspector already answers
  on 9229, this is suggested first. **Stop live** detaches; the
  process keeps running.
- **Browser (frontend): VS Code debugger** — lights the client
  side. Launches your configured browser (Settings → Live run →
  Frontend browser) through VS Code's own debugger at
  `codecelotGraph.liveBrowserUrl` with
  temporary logpoints armed at client node bodies: Vue component
  handlers, Pinia store actions, `api.ts` helpers. A logpoint
  never pauses the page, so hits light nodes (and the
  user-action circle that caused them) and record timeline
  events without revealing files or swapping to the Run and
  Debug view; hot nodes light at most once per short cooldown.
  The logpoints appear in VS Code's Breakpoints list while live
  (there is no API to hide them) and **Stop** removes exactly
  the ones we added; your own breakpoints are untouched and
  still pause normally in the Run and Debug view. The whole
  visual debugger can be switched off in Settings → Live run
  (or `codecelotGraph.visualDebugger`): no logpoints are armed,
  debug sessions no longer light the graph, and the regular
  VS Code debugger is untouched; graph, probe, and diff keep
  working. It is on by default. The app itself must already
  be running (compose/package/your dev server); this only opens
  the browser against it. The web root (folder holding
  `index.html`, e.g. `client/`) is auto-detected from
  `vite.config.*`/`index.html`, or set
  `codecelotGraph.liveBrowserWebRoot`. Forks whose debugger is
  still `pwa-chrome`/`pwa-msedge` set the advanced
  `codecelotGraph.liveBrowserDebugType` override.
- **Browser attach (running instance)** — attaches to the
  browser window you already have open instead of launching a
  controlled one; the convenient path for single-instance
  browsers (snap Firefox) and for keeping your session,
  tabs, and login state. Same arming, lighting, timeline,
  and auto-continue as Browser debugger; **Stop** detaches
  only and the browser keeps running. **Auto-launch** (on by
  default, **Browser attach auto-launch** in Settings): when
  nothing answers on the debugger port, the extension starts
  the browser itself — Firefox in a **separate dev profile**
  (`-P codecelot-graph-dev --new-instance -start-debugger-server` (snap/flatpak: the extension registers that profile in profiles.ini itself, with a one-time profiles.ini.codecelot-graph.bak backup, because Firefox ignores profile-creation requests while it is running; native `--profile … --new-instance`; Ubuntu's `/usr/bin/firefox` shim script is detected as the snap it launches, profile paths anchor to your passwd home rather than a possibly rewritten extension-host `HOME`, and the live toast names the exact profiles.ini path, HOME, and executable used), port
  from `codecelotGraph.liveBrowserAttachPort`, URL from the
  Browser URL setting), Chromium family with
  `--remote-debugging-port=9222` in a separate profile —
  waits for the port, and attaches; no terminal needed, and
  your normal Firefox window stays open beside the dev one,
  untouched. The `about:config` debugger flags are
  per-profile, so the dev profile gets them seeded in its
  `prefs.js` automatically (snap: profile inside
  `~/snap/firefox/common/`); your own profile needs no
  changes, and the Debugger for Firefox extension is still
  required. Fallback if a build ignores the separate
  profile and forwards into the running instance anyway:
  quit Firefox completely and Start live again; the toast
  says so. Turn
  auto-launch off for pure attach (you start the browser
  yourself); a preflight toast then names the exact manual
  steps instead of arming into a dead session.

  **Security note:** the browser debugger server listens on
  your machine only (127.0.0.1) while that browser runs.
  Anything already running locally as you could connect to
  it and control the browser; websites cannot. Everyday
  browsing without the debugger flag is unaffected. Quit
  the debugging browser after dev sessions.
- **Browser CDP attach (9222, Chromium only)** — fallback when
  the editor has no working browser debug type: direct Chrome
  DevTools Protocol to a Chromium-family browser started with
  `--remote-debugging-port=9222`. Firefox cannot use CDP.
  Vite-served modules arm through their inline source maps, then
  by definition name. **Stop** detaches; the page keeps running.

  | Browser | Frontend source | Requirement |
  | --- | --- | --- |
  | Chrome | Browser debugger | Built into VS Code (js-debug) |
  | Edge | Browser debugger | Built into VS Code (`msedge`) |
  | Opera / Brave / Chromium | Browser debugger | Browser installed; set Frontend browser executable if it is not on PATH |
  | Firefox | Browser debugger | Debugger for Firefox extension (`firefox-devtools.vscode-firefox-debug`) |
  | Any Chromium family | Browser CDP attach | Browser started yourself with `--remote-debugging-port=9222` |
  | Firefox | Browser CDP attach | Not possible: Firefox does not speak CDP |

  A configured side that fails to start (for example CDP attach
  with nothing on 9222) shows an error toast naming the fix,
  while the other side keeps running.

  **Production bundle vs dev server.** If your backend serves
  the built frontend (your-app on `http://localhost:PORT` —
  whatever port your backend/container publishes, with no
  Vite dev server involved), the
  bundle is hashed `/assets/*.js` and client breakpoints only
  bind when the build emitted source maps. Add
  `build: { sourcemap: true }` to `vite.config` and rebuild
  the app/container. Before frontend start the extension
  fetches the app page and the main bundle and warns in the
  toast when no `sourceMappingURL` is present, with that fix;
  it still starts, with honest expectations. The generated
  Firefox config carries `reAttach: true` and `pathMappings`
  mapping the app URL (and `/src/`) to the web root folder
  (your `frontend/` folder, for example); Chromium configs carry the js-debug
  `pathMapping` equivalent. `pathMappings` is how the adapter
  knows served bundle frames belong to files under the web
  root — without it breakpoints stay grey/unbound.

  **Attach to an already-running Firefox** is the Browser
  attach starting point above, not a manual `launch.json`
  exercise: the generated config carries `request: "attach"`,
  the app URL, web root, and `pathMappings`, breakpoints arm
  at client node bodies, and the tracker lights hits with
  tracked locals. The only manual part is the one-time
  Firefox setup (about:config flags +
  `firefox -start-debugger-server`).

### Frontend walkthrough

1. Start your app as usual (compose service, or `npm run dev`
   in your frontend folder plus the server) and open it once
   to confirm it answers at your Browser URL
   (`http://localhost:PORT`).
2. In the graph, **Start live → Browser (frontend)**. Your
   configured browser opens on the app; the toast reports how
   many client nodes are armed and under which web root.
3. Click around your app: navigate, submit a form, trigger a
   fetch. In **File** scope on a view component, its handler
   lights with its user-action circle; API helper functions
   light as requests go out; store actions light when they
   run. (Example: in a feed-style app, reloading the feed
   lights the view's load handler, then the API helper, then
   the server route.)
4. Switch to **Debug** and scrub the timeline slider: each
   frontend hit is an event with tracked locals, same as server
   hits. Shift-click two nodes to filter to their chain.
5. **Stop** ends the browser session and removes the armed
   breakpoints; your own breakpoints are untouched.

Settings, when you want a preferred starting point preselected:

```json
{
  "codecelotGraph.liveBackendSource": "compose",
  "codecelotGraph.liveFrontendSource": "browser",
  "codecelotGraph.livePackageScript": "dev",
  "codecelotGraph.liveComposeFile": "docker-compose.yml",
  "codecelotGraph.liveComposeService": "server",
  "codecelotGraph.liveCommand": "node src/server.ts",
  "codecelotGraph.liveMode": "attach",
  "codecelotGraph.liveAttachUrl": "http://127.0.0.1:9229",
  "codecelotGraph.liveBrowserUrl": "http://localhost:3000",
  "codecelotGraph.liveBrowserKind": "firefox",
  "codecelotGraph.liveBrowserExecutable": "",
  "codecelotGraph.liveBrowserWebRoot": "",
  "codecelotGraph.liveBrowserCdpUrl": "http://127.0.0.1:9222"
}
```

`liveBackendSource` is `auto`, `compose`, `package`, `command`,
`attach`, or `off`; `liveFrontendSource` is `off`, `browser`, or
`browserCdp`. Start live starts every configured side together.
The older single `liveRunSource` migrates to the matching side.
`livePackageScript`, `liveComposeFile`, and `liveComposeService`
pin the preferred script/file/service; empty means auto-detect.
The older `liveMode` (`spawn`/`attach`) preselects the plain
command or Attach when set.

### Attach to Docker by hand

If you prefer managing the container yourself, run Node in the
container with the inspector on all interfaces and publish the
port on localhost only:

```yaml
services:
  server:
    command: node --inspect=0.0.0.0:9229 server/src/index.ts
    ports:
      - "127.0.0.1:9229:9229"
```

Then choose **Attach**, or set `liveMode` to `"attach"`.
Container paths are matched to workspace files by suffix, so
`/app/server/src/db.ts` finds `server/src/db.ts` with no config.
When your layout needs it, `codecelotGraph.livePathMap` maps a
container prefix to a workspace prefix, for example
`{ "/app": "server" }`.

The inspector port allows full control of the Node process.
Keep it bound to `127.0.0.1` and never publish it publicly.

## Scopes and layout

The graph opens at **App** scope: one group per top-level folder
(client, server, ...), wires aggregated with counts.
Click a group to drill into its **Folder**, a file to see its blocks
(**File**), or a component for its handlers, props, and calls
(**Component**).
The breadcrumb walks back up.
Connections leaving the current scope show as dashed edge nodes;
click one to jump to where it lives.
A live node inside a group lights the group with a **live** badge.

Nodes sort themselves as a hierarchy tree: entry points and parents
above children.
Drag any node to move it; positions are kept per scope in the
workspace.
**Auto-layout** re-sorts and clears dragged positions,
**Reset layout** forgets them.

## Filter and search

Type in the filter box to narrow the graph.
**Search project** beside it searches the whole workspace —
files, functions, components, routes, input variables, emitted
events — and jumps to the result in the graph (arrow keys +
Enter, or click).
The **Hide filtered** switch hides non-matching nodes;
turn it off to keep them visible, dimmed.
Double-click a node to focus its chain.

## When live lighting misbehaves

Click **Copy diagnostics** in the graph header (or run
**Codecelot Graph: Copy Diagnostics** from the command palette)
and paste the whole blob into the bug report. It carries the
extension version, mode/scope, per-side armed and logpoint
counts, host hits posted, webview acks and flash-overlay mounts,
the client group mapping, and recent errors — relative paths
only, secrets redacted. The same lines stream to the
**Codecelot Graph** Output channel while live runs.

## Honest limits

- JavaScript, TypeScript, and Vue single-file components, for now.
  Options API `methods:` blocks are not indexed yet; `<script setup>`
  and plain `<script>` functions are.
- Indexing is heuristic. Wires are labelled resolved, guessed, or
  unresolved, so you can see what the graph actually knows.
- Live lighting attaches to Node apps only. Browser apps are not
  attached yet (browser CDP attach is future work), and each hit
  pauses the app briefly. Vue client nodes light through their
  server routes for now, not from the browser.
- The sidebar is narrow; the beside-editor panel gives the graph and
  probe panel more room.

## Licence

AGPL-3.0-or-later. Copyright (C) 2027 the developurror.
