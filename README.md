# Codecelot Graph

Make Visual Studio Code more visual — visual graph, debugger, performance and diff visualisation for your codebase.

Codecelot Graph is a VS Code extension (also works in VS Code forks). It shows your project as a graph of code blocks and wires, with entry points and external callers, and lights up the involved nodes when you use your running app.

## What it does

- **Understand** code logic and behaviour as a visual map, with the graph as a navigation tool: click a node, the editor opens its definition.
- **Probe** a chain with typed mock inputs and see values per node.
- **Debug** with internal states, changes, and error highlighting on nodes and editor lines.
- **Audit performance** per node: call counts, self time, goals.
- **Diff** visually: changed nodes and affected callers.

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

**Convenient alternative: attach mode launches the browser
for you.** Single-instance browsers (snap Firefox especially)
collide with launch mode when your browser is already open.
Pick **Frontend source: Browser attach (running instance)**
in Settings, then Start live does the rest. If no debugger
server answers on the attach port
(`codecelotGraph.liveBrowserAttachPort`, 6000 for Firefox),
the extension starts Firefox itself in a **separate dev
profile** (`-P codecelot-graph-dev --new-instance -start-debugger-server` (snap/flatpak: the extension registers that profile in profiles.ini itself, with a one-time profiles.ini.codecelot-graph.bak backup, because Firefox ignores profile-creation requests while it is running; native `--profile … --new-instance`; Ubuntu's `/usr/bin/firefox` shim script is detected as the snap it launches, profile paths anchor to your passwd home rather than a possibly rewritten extension-host `HOME`, and the live toast names the exact profiles.ini path, HOME, and executable used)),
preconfigured with your Browser URL setting and the attach
port, waits for the port, and attaches — no terminal, and
your normal Firefox window stays open beside it, untouched
(like a compose override beside the base file). The
`about:config` debugger flags are per-profile, so the dev
profile gets them seeded automatically; your own profile
needs no changes. Fallback if a build (some snap setups)
ignores the separate profile and forwards into the running
instance anyway: quit Firefox completely and Start live
again; the toast says so. Stop detaches
only and the browser keeps running; quit it when you are
done. Chromium-family attach works the same way against
`--remote-debugging-port=9222`, in a separate profile.
Turn **Browser attach auto-launch** off in Settings for pure
attach (you start the browser yourself).

> **Security note:** the browser debugger server listens on
> your machine only (127.0.0.1) while that browser runs.
> Anything already running locally as you could connect to
> it and control the browser; websites cannot. Everyday
> browsing without the debugger flag is unaffected. Quit
> the debugging browser after dev sessions.

**Docker already running?** If your compose service is
already up with the inspector published on 9229, the Docker
starting point attaches to it instead of failing on the port
collision, and Stop detaches only — the container keeps
running.

## Layout

- `packages/graph` — the VS Code extension.
- `packages/fence` — specs, rules, and performance goals for agent work (CLI + MCP, coming after the graph).
- `packages/shared` — indexing, types, and formats shared by both.

## Licence

AGPL-3.0-or-later. Copyright (C) 2027 the developurror.

## Try it

```bash
git clone https://github.com/developurror/Codecelot-Graph.git
cd Codecelot-Graph
git checkout develop
npm --prefix packages/graph install
npm --prefix packages/graph/webview install
npm run build
npm run package
code --install-extension packages/graph/codecelot-graph-0.1.0.vsix
```

Then open a JS/TS project in VS Code and run **Codecelot Graph: Open Graph**
from the command palette. The bundled fixture works well:
open `fixtures/palette-app`, open the graph, probe `exportPalette`, and
start live mode (default command runs the fixture demo through
`codecelotGraph.liveCommand` if you set it to `node scripts/demo.ts`).

Limits in this version: JS/TS indexing is heuristic with honest
resolved/guessed/unresolved labels; probe runs in a sandbox where
non-relative imports are stubbed and named; live lighting attaches to
Node apps through the inspector only.
