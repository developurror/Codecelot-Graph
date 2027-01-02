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
  request: "launch";
  url: string;
  webRoot: string;
  sourceMaps?: boolean;
  pauseForSourceMap?: boolean;
  runtimeExecutable?: string;
  firefoxExecutable?: string;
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
    return {
      ...base, type: "firefox", sourceMaps: true,
      ...(executable ? { firefoxExecutable: executable } : {}),
    };
  }
  const override = options.debugType?.trim();
  const type = kind === "edge"
    ? (override === "pwa-msedge" ? override : "msedge")
    : (override || "chrome");
  const runtimeExecutable = executable ?? BROWSER_EXECUTABLES[kind];
  return {
    ...base, type, sourceMaps: true, pauseForSourceMap: true,
    ...(runtimeExecutable ? { runtimeExecutable } : {}),
  };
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
// palette-app layout (client/ + server/ + compose at root).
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
