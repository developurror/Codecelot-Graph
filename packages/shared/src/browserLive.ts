// Frontend live lighting: browser debug configuration, web root
// detection, Vite-served script matching, and which client nodes
// can be armed. Pure helpers; the host owns vscode.debug calls
// and the CDP socket. See docs/VSCODE_DEBUGGER.md for the choice
// of VS Code debugger first, direct CDP as fallback.

import type { GraphIndex, GraphNode } from "./types.js";

export const BROWSER_SESSION_NAME = "Codecelot Graph: Browser (frontend)";

export type BrowserKind =
  "chrome" | "edge" | "opera" | "brave" | "chromium" | "firefox";

export const BROWSER_KIND_LABELS: Record<BrowserKind, string> = {
  chrome: "Chrome", edge: "Edge", opera: "Opera", brave: "Brave",
  chromium: "Chromium", firefox: "Firefox",
};

// Default executable names for Chromium-family kinds js-debug
// does not know by name; liveBrowserExecutable overrides.
const BROWSER_EXECUTABLES: Partial<Record<BrowserKind, string>> = {
  opera: "opera", brave: "brave-browser", chromium: "chromium",
};

export interface BrowserDebugConfig {
  name: string;
  type: string;
  request: "launch" | "attach";
  url: string;
  webRoot: string;
  // Attach mode: debugger server port of the running browser
  // (Firefox 6000, Chromium family 9222 by default).
  port?: number;
  sourceMaps?: boolean;
  pauseForSourceMap?: boolean;
  runtimeExecutable?: string;
  firefoxExecutable?: string;
  // Firefox adapter: directory for its temporary profile.
  tmpDir?: string;
  // Firefox adapter (Debugger for Firefox) fields.
  reAttach?: boolean;
  pathMappings?: { url: string; path: string }[];
  // js-debug (Chromium family) equivalent: URL path -> local path.
  pathMapping?: Record<string, string>;
}

// Launch configuration per browser kind. Chromium family rides
// js-debug ("chrome", "msedge" for Edge, runtimeExecutable for
// Opera/Brave/Chromium). Firefox rides the Debugger for Firefox
// extension (type "firefox"); without it VS Code cannot start
// the session and the host names the extension to install.
// liveBrowserDebugType stays an advanced override for forks
// (pwa-chrome/pwa-msedge); Firefox ignores it.
export function buildBrowserDebugConfig(options: {
  url: string;
  webRoot: string;
  debugType?: string;
  kind?: BrowserKind;
  executable?: string;
  tmpDir?: string;
}): BrowserDebugConfig {
  const kind = options.kind ?? "chrome";
  const executable = options.executable?.trim() || undefined;
  const base = {
    name: BROWSER_SESSION_NAME,
    request: "launch" as const,
    url: options.url.trim() || "http://localhost:3000",
    webRoot: options.webRoot,
  };
  if (kind === "firefox") {
    // reAttach + pathMappings are what the adapter needs when the
    // app is a production bundle served by a backend on its
    // own port, not a Vite dev server: the root mapping binds
    // bundle frames to the web root, the /src/ mapping covers
    // dev-server module URLs when they appear.
    return {
      ...base, type: "firefox", sourceMaps: true, reAttach: true,
      pathMappings: firefoxPathMappings(base.url, options.webRoot),
      ...(executable ? { firefoxExecutable: executable } : {}),
      ...(options.tmpDir ? { tmpDir: options.tmpDir } : {}),
    };
  }
  const override = options.debugType?.trim();
  const type = kind === "edge"
    ? (override === "pwa-msedge" ? override : "msedge")
    : (override || "chrome");
  const runtimeExecutable = executable ?? BROWSER_EXECUTABLES[kind];
  return {
    ...base, type, sourceMaps: true, pauseForSourceMap: true,
    // js-debug supports pathMapping (URL path -> local path);
    // webRoot alone is shorthand for the "/" entry, spelling it
    // out plus /src/ helps production bundles served by a backend.
    pathMapping: {
      "/": options.webRoot,
      "/src": `${options.webRoot.replace(/\/+$/, "")}/src`,
    },
    ...(runtimeExecutable ? { runtimeExecutable } : {}),
  };
}

// Default debugger port per browser family. The
// liveBrowserAttachPort setting defaults to 6000 (Firefox);
// Chromium attach uses 9222 unless the setting was changed to
// something else, so one setting serves both families.
export function resolveBrowserAttachPort(
  kind: BrowserKind,
  configuredPort?: number,
): number {
  const configured = configuredPort !== undefined
    && Number.isFinite(configuredPort) && configuredPort > 0
    ? Math.round(configuredPort) : undefined;
  if (kind === "firefox") return configured ?? 6000;
  return configured !== undefined && configured !== 6000
    ? configured : 9222;
}

// Attach configuration for a browser that is already running:
// no new window, no controlled profile. Firefox speaks to its
// debugger server (started with -start-debugger-server) through
// the Debugger for Firefox adapter; Chromium family attaches
// through js-debug to the remote-debugging port. Stop detaches
// only; the browser keeps running.
export function buildBrowserAttachConfig(options: {
  url: string;
  webRoot: string;
  debugType?: string;
  kind?: BrowserKind;
  attachPort?: number;
}): BrowserDebugConfig {
  const kind = options.kind ?? "chrome";
  const base = {
    name: BROWSER_SESSION_NAME,
    request: "attach" as const,
    url: options.url.trim() || "http://localhost:3000",
    webRoot: options.webRoot,
    port: resolveBrowserAttachPort(kind, options.attachPort),
  };
  if (kind === "firefox") {
    return {
      ...base, type: "firefox", sourceMaps: true,
      pathMappings: firefoxPathMappings(base.url, options.webRoot),
    };
  }
  const override = options.debugType?.trim();
  const type = kind === "edge"
    ? (override === "pwa-msedge" ? override : "msedge")
    : (override || "chrome");
  return {
    ...base, type, sourceMaps: true, pauseForSourceMap: true,
    pathMapping: {
      "/": options.webRoot,
      "/src": `${options.webRoot.replace(/\/+$/, "")}/src`,
    },
  };
}

// Exact steps when the attach preflight finds nothing listening
// on the browser debugger port. Named per family because the
// one-time setup differs completely.
export function browserAttachFailureGuidance(options: {
  kind: BrowserKind;
  port: number;
  url: string;
}): string {
  if (options.kind === "firefox") {
    return "Live browser attach: could not reach a Firefox " +
      `debugger server on 127.0.0.1:${options.port} (connection ` +
      "refused), so nothing was armed. One-time setup: in " +
      "Firefox open about:config and set " +
      "devtools.debugger.remote-enabled = true and " +
      "devtools.chrome.enabled = true, quit Firefox completely, " +
      "relaunch it with `firefox -start-debugger-server` " +
      "(the snap build takes the same command), open " +
      `${options.url}, then Start live again. Stop live later ` +
      "detaches only; Firefox keeps running. The backend side " +
      "is unaffected.";
  }
  const label = BROWSER_KIND_LABELS[options.kind];
  return "Live browser attach: could not reach a Chromium " +
    `debugger on 127.0.0.1:${options.port} (connection ` +
    `refused), so nothing was armed. Start ${label} with ` +
    `\`--remote-debugging-port=${options.port}\` (a separate ` +
    "--user-data-dir profile avoids clashing with your main " +
    `browser), open ${options.url}, then Start live again. ` +
    "Stop live later detaches only; the browser keeps " +
    "running. The backend side is unaffected.";
}

export interface WebRootCandidate {
  // Workspace-relative directory, "" for the workspace root.
  dir: string;
  files: string[];
}

// Pick the folder Vite (or a similar dev server) serves from.
// A vite.config.* plus index.html is the strong signal; plain
// index.html next; a src/ folder with .vue/.tsx entry files is
// the weak fallback. Subfolders like client/ beat the root when
// the root itself has no frontend signals, which is the
// split layout (frontend/ + server/ + compose at root).
export function detectWebRoot(
  candidates: WebRootCandidate[],
): string | undefined {
  const score = (candidate: WebRootCandidate): number => {
    const names = candidate.files.map((file) => file.toLowerCase());
    let value = 0;
    if (names.some((name) => /^vite\.config\.(ts|js|mjs|cjs)$/.test(name))) {
      value += 4;
    }
    if (names.includes("index.html")) value += 3;
    if (names.includes("package.json")) value += 1;
    if (names.some((name) => /\.(vue|tsx|jsx)$/.test(name))) value += 1;
    return value;
  };
  let best: WebRootCandidate | undefined;
  let bestScore = 0;
  for (const candidate of candidates) {
    const value = score(candidate);
    // Root wins ties: a single-app workspace serves from root.
    if (value > bestScore
      || (value === bestScore && value > 0 && candidate.dir === "")) {
      best = candidate;
      bestScore = value;
    }
  }
  return bestScore >= 3 ? best?.dir : undefined;
}

// Client nodes that can carry a breakpoint: functions and methods
// (Vue SFC script functions, component handlers, Pinia store
// actions, api.ts helpers) inside the web root. Component and
// store container nodes have no single body line; user-action
// circles are template lines and light through their handler.
export function clientArmableNodes(
  index: GraphIndex,
  webRoot: string,
): GraphNode[] {
  const prefix = webRoot ? `${webRoot.replace(/\/+$/, "")}/` : "";
  const seenLocations = new Set<string>();
  const nodes: GraphNode[] = [];
  for (const node of index.nodes) {
    if (node.kind !== "function" && node.kind !== "method") continue;
    if (prefix && !node.range.file.startsWith(prefix)) continue;
    if (!/\.(vue|ts|tsx|js|jsx|mjs)$/.test(node.range.file)) continue;
    const line = node.range.bodyStartLine ?? node.range.startLine;
    const location = `${node.range.file}:${line}`;
    if (seenLocations.has(location)) continue;
    seenLocations.add(location);
    nodes.push(node);
  }
  return nodes;
}

// Does a browser-loaded script correspond to an indexed client
// file? Vite dev serves modules by URL path:
//   http://localhost:3000/src/views/Feed.vue?vue&type=script&lang.ts
//   http://localhost:5173/src/api.ts
//   http://localhost:5173/@fs/home/user/app/client/src/api.ts
// The workspace file is client/src/views/Feed.vue, so matching is
// segment-suffix alignment (script segments are the tail of the
// file path, or the file path is the tail of an @fs absolute
// path), with extension equivalence for compiled variants.
// Dependency bundles and hashed build assets never match: their
// source maps do the identifying instead.
export function viteScriptMatchesFile(
  scriptUrl: string,
  workspaceFile: string,
): boolean {
  let path = scriptUrl;
  try {
    path = decodeURIComponent(new URL(scriptUrl).pathname);
  } catch {
    path = scriptUrl.split(/[?#]/)[0];
  }
  if (path.includes("/node_modules/") || path.includes("/.vite/")) {
    return false;
  }
  const stem = (segment: string) =>
    segment.replace(/\.(mjs|cjs|js|jsx|ts|tsx|vue)$/, "");
  const scriptParts = path.split("/").filter(Boolean)
    .filter((part) => part !== "@fs");
  const fileParts = workspaceFile.replace(/^\//, "").split("/")
    .filter(Boolean);
  if (!scriptParts.length || !fileParts.length) return false;
  if (stem(scriptParts[scriptParts.length - 1])
    !== stem(fileParts[fileParts.length - 1])) return false;
  // Align from the end; one side may run out (served path lacks
  // the client/ prefix, or @fs carries an absolute prefix).
  let i = scriptParts.length - 2;
  let j = fileParts.length - 2;
  let matched = 0;
  while (i >= 0 && j >= 0) {
    if (scriptParts[i] !== fileParts[j]) return false;
    matched++;
    i--; j--;
  }
  // Require at least the file name plus one folder, or an exact
  // whole-path match, so a stray /api.ts cannot claim every
  // api.ts in the workspace.
  return matched >= 1 || i < 0 && j < 0;
}

// User-action circles wired to a handler node. When the handler
// fires live, the circle lights with it: the click is the cause.
export function userActionNodesFor(
  index: GraphIndex,
  nodeId: string,
): GraphNode[] {
  const byId = new Map(index.nodes.map((node) => [node.id, node]));
  const actions: GraphNode[] = [];
  for (const wire of index.wires) {
    if (wire.toId !== nodeId) continue;
    const from = byId.get(wire.fromId);
    if (from?.kind === "external" && from.name === "User action") {
      actions.push(from);
    }
  }
  return actions;
}

// Auto-continue decision for the browser session we started:
// our own armed breakpoints pause only long enough to light the
// node and capture locals, then the page keeps running, exactly
// like the CDP live mode resume. The user's own breakpoints,
// steps, and exceptions stay paused in the Run and Debug view.
export function shouldAutoContinue(options: {
  sessionIsOurs: boolean;
  reason: string;
  topNodeId: string | undefined;
  armedNodeIds: ReadonlySet<string>;
}): boolean {
  return options.sessionIsOurs
    && options.reason === "breakpoint"
    && options.topNodeId !== undefined
    && options.armedNodeIds.has(options.topNodeId);
}

// Pick the page target from a Chrome /json/list answer: a page
// whose URL matches the configured app URL origin wins, then any
// page, never a service worker or extension background page.
export function pickBrowserTarget(
  targets: unknown,
  appUrl: string,
): { webSocketDebuggerUrl: string; url: string } | undefined {
  if (!Array.isArray(targets)) return undefined;
  let origin = "";
  try {
    origin = new URL(appUrl).origin;
  } catch {
    origin = "";
  }
  const pages = targets.filter((target): target is {
    type?: string; url?: string; webSocketDebuggerUrl?: string;
  } => target !== null && typeof target === "object"
    && typeof (target as { webSocketDebuggerUrl?: unknown })
      .webSocketDebuggerUrl === "string"
    && ((target as { type?: unknown }).type === "page"
      || (target as { type?: unknown }).type === undefined));
  const match = pages.find((page) =>
    origin && page.url?.startsWith(origin)) ?? pages[0];
  return match?.webSocketDebuggerUrl
    ? { webSocketDebuggerUrl: match.webSocketDebuggerUrl, url: match.url ?? "" }
    : undefined;
}

// Firefox pathMappings for an app URL and local web root. The
// root entry maps the served bundle back to the web root folder;
// the src entry maps Vite dev-server module URLs
// (http://localhost:5173/src/...) to webRoot/src.
export function firefoxPathMappings(
  appUrl: string,
  webRoot: string,
): { url: string; path: string }[] {
  let origin = appUrl.replace(/\/+$/, "");
  let basePath = "/";
  try {
    const parsed = new URL(appUrl);
    origin = parsed.origin;
    basePath = parsed.pathname.endsWith("/")
      ? parsed.pathname : `${parsed.pathname}/`;
  } catch { /* keep the raw string as origin */ }
  const root = webRoot.replace(/\/+$/, "");
  return [
    { url: `${origin}${basePath}`, path: `${root}/` },
    { url: `${origin}${basePath}src/`, path: `${root}/src/` },
  ];
}

// --- Source-map preflight -------------------------------------
// A backend serving a production Vite bundle on its own
// port ships hashed /assets/*.js with no source maps unless
// build.sourcemap is on, and then no breakpoint can bind. The
// host fetches the app HTML and the main bundle tail before
// frontend start; these pure helpers judge what came back.

export interface FrontendPreflight {
  status: "dev" | "mapped" | "unmapped" | "unknown";
  bundleUrl?: string;
  warning?: string;
}

export const SOURCE_MAP_FIX =
  "add build: { sourcemap: true } to vite.config, rebuild the " +
  "app/container, then Start live again";

export function frontendScriptUrls(
  html: string,
  appUrl: string,
): string[] {
  const urls: string[] = [];
  for (const match of html.matchAll(
    /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) {
    try {
      urls.push(new URL(match[1], appUrl).toString());
    } catch { /* skip unparseable src */ }
  }
  return urls;
}

// The main production bundle: an /assets/*.js script, index-*
// first. Dev-server module scripts (/src/..., /@vite/client)
// are not bundles.
export function pickMainBundle(scriptUrls: string[]): string | undefined {
  const bundles = scriptUrls.filter((url) => {
    try {
      return /\/assets\/[^/]+\.m?js$/.test(new URL(url).pathname);
    } catch {
      return false;
    }
  });
  return bundles.find((url) => /\/index-[^/]+\.m?js$/.test(url))
    ?? bundles[0];
}

export function assessSourceMaps(
  html: string,
  appUrl: string,
  bundleTail?: string,
): FrontendPreflight {
  const scripts = frontendScriptUrls(html, appUrl);
  const bundleUrl = pickMainBundle(scripts);
  if (!bundleUrl) {
    const dev = scripts.some((url) =>
      url.includes("/@vite/client") || /\/src\//.test(url));
    return { status: dev ? "dev" : "unknown" };
  }
  if (bundleTail === undefined) return { status: "unknown", bundleUrl };
  if (/sourceMappingURL=/.test(bundleTail)) {
    return { status: "mapped", bundleUrl };
  }
  return {
    status: "unmapped",
    bundleUrl,
    warning:
      "Frontend preflight: the served production bundle has no " +
      "source map, so client breakpoints likely will not bind " +
      "and few or no client nodes will light. Fix: " +
      SOURCE_MAP_FIX + ". Starting anyway.",
  };
}

// --- Firefox launch on Linux ----------------------------------
// The Debugger for Firefox adapter launches Firefox with a
// temporary profile and connects to its debugger server on
// port 6000. Ubuntu's snap Firefox is confined: it cannot use
// a profile under /tmp or a hidden home directory (~/.config,
// ~/.cache), so the debugger server never starts and VS Code
// shows "connect ECONNREFUSED 127.0.0.1:6000". A non-hidden
// folder directly under $HOME works with the snap.

export type FirefoxInstallKind = "native" | "snap" | "flatpak";

export interface FirefoxCandidate {
  path: string;
  exists: boolean;
  // Resolved symlink target, when the host could read it.
  realPath?: string;
}

export function classifyFirefoxExecutable(
  candidate: FirefoxCandidate,
): FirefoxInstallKind {
  const target = candidate.realPath ?? candidate.path;
  if (target.startsWith("/snap/") || candidate.path.startsWith("/snap/")
    || target.includes("/snap/firefox/")) return "snap";
  if (target.includes("flatpak") || candidate.path.includes("flatpak")) {
    return "flatpak";
  }
  return "native";
}

// Preference order: a native install beats snap/flatpak (no
// confinement surprises), snap beats flatpak. The Ubuntu
// /usr/bin/firefox shim resolves into the snap, so classify by
// real path, not by the shim's own location.
export function pickFirefoxExecutable(
  candidates: FirefoxCandidate[],
): { path: string; kind: FirefoxInstallKind } | undefined {
  const rank: Record<FirefoxInstallKind, number> = {
    native: 0, snap: 1, flatpak: 2,
  };
  const found = candidates.filter((c) => c.exists)
    .map((c) => ({ path: c.path, kind: classifyFirefoxExecutable(c) }))
    .sort((a, b) => rank[a.kind] - rank[b.kind]);
  return found[0];
}

export const FIREFOX_EXECUTABLE_CANDIDATES = [
  "/usr/bin/firefox",
  "/usr/lib/firefox/firefox",
  "/opt/firefox/firefox",
  "/snap/bin/firefox",
  "/var/lib/flatpak/exports/bin/org.mozilla.firefox",
];

// Where the adapter may put its temporary profile. Native
// installs use extension global storage; snap/flatpak need a
// non-hidden folder under $HOME or confinement blocks the
// profile and port 6000 never opens.
export function firefoxTmpDir(options: {
  kind: FirefoxInstallKind | undefined;
  globalStorageDir: string;
  homeDir: string;
}): string {
  const home = options.homeDir.replace(/\/+$/, "");
  if (options.kind === "snap") {
    // The snap's own common folder: always inside its
    // confinement, unlike /tmp or hidden home folders.
    return `${home}/snap/firefox/common/codecelot-graph-firefox`;
  }
  if (options.kind === "flatpak") {
    return `${home}/codecelot-graph-firefox`;
  }
  return `${options.globalStorageDir.replace(/\/+$/, "")}` +
    "/firefox-profile";
}

export function firefoxLaunchFailureGuidance(options: {
  executable?: string;
  kind?: FirefoxInstallKind;
}): string {
  const snapNote = options.kind === "snap"
    ? " The detected Firefox is the Ubuntu snap build" +
      (options.executable ? ` (${options.executable})` : "") +
      ": snap confinement can stop its debugger server " +
      "(port 6000) from starting when the temporary profile " +
      "sits somewhere the snap cannot read. We already point " +
      "the profile inside the snap's own folder " +
      "(~/snap/firefox/common); if it still fails, " +
      "install the non-snap " +
      "Firefox build (Mozilla apt repository / tarball) and " +
      "set Frontend browser executable to its path."
    : " If Firefox is the Ubuntu snap build, its confinement " +
      "can stop the debugger server (port 6000) from " +
      "starting; a non-snap Firefox build avoids that.";
  return "Live browser: the Firefox debug session ended before " +
    "connecting (VS Code may show connect ECONNREFUSED " +
    "127.0.0.1:6000, the Firefox debugger port)." + snapNote +
    " Also check: Debugger for Firefox extension enabled, " +
    "Frontend browser executable points at a real Firefox, " +
    "and no other process holds port 6000. Armed breakpoints " +
    "were removed; the backend side is unaffected.";
}
