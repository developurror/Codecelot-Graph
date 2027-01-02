// Frontend live lighting: browser debug configuration, web root
// detection, Vite-served script matching, and which client nodes
// can be armed. Pure helpers; the host owns vscode.debug calls
// and the CDP socket. See docs/VSCODE_DEBUGGER.md for the choice
// of VS Code debugger first, direct CDP as fallback.

import type { GraphIndex, GraphNode } from "./types.js";
import { redactSecrets } from "./redact.ts";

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
  // VS Code core launch options: our session exists to light
  // the graph, so it must never yank the user into the Run
  // and Debug view or pop the debug console open on a hit.
  suppressDebugView?: boolean;
  internalConsoleOptions?: "neverOpen";
}

// Validate the configured app URL before it reaches a browser
// command line or debug config: a value like
// "--remote-debugging-port=0" or "-P other-profile" would be
// parsed as a browser flag (flag injection through settings).
// Only plain http/https URLs without credentials pass; the
// caller reports the error instead of launching anything.
export function validateBrowserUrl(
  raw: string,
): { url: string } | { error: string } {
  const text = raw.trim();
  if (!text) return { url: "http://localhost:3000" };
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return { error: `"${redactSecrets(text)}" is not a valid URL` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      error: `"${redactSecrets(text)}" is not an http/https URL`,
    };
  }
  if (!parsed.hostname) {
    return { error: `"${redactSecrets(text)}" has no host` };
  }
  if (parsed.username || parsed.password) {
    return {
      error: "the app URL must not carry credentials " +
        "(user:password@host); remove them from " +
        "codecelotGraph.liveBrowserUrl",
    };
  }
  return { url: text };
}

function safeBrowserUrl(raw: string): string {
  const validated = validateBrowserUrl(raw);
  return "url" in validated ? validated.url : "http://localhost:3000";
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
    url: safeBrowserUrl(options.url),
    webRoot: options.webRoot,
    suppressDebugView: true,
    internalConsoleOptions: "neverOpen" as const,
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
    url: safeBrowserUrl(options.url),
    webRoot: options.webRoot,
    port: resolveBrowserAttachPort(kind, options.attachPort),
    suppressDebugView: true,
    internalConsoleOptions: "neverOpen" as const,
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

// --- Attach auto-launch ---------------------------------------
// Attach mode should not send the user to a terminal: when
// nothing listens on the debugger port, the extension starts
// the browser itself with its debugger server flag, waits for
// the port, then attaches as usual. The one thing it cannot
// do is add a debugger server to a browser instance that is
// already running without one (Firefox is single-instance:
// the launch just opens a tab in the running window), and the
// failure guidance says exactly that.

export interface BrowserAutoLaunchCommand {
  command: string;
  args: string[];
}

// Default executable names for auto-launch when the user has
// not configured one. Firefox detection (snap/native) happens
// in the host and passes its pick as `executable`.
const AUTO_LAUNCH_EXECUTABLES: Record<BrowserKind, string> = {
  chrome: "google-chrome",
  edge: "microsoft-edge",
  opera: "opera",
  brave: "brave-browser",
  chromium: "chromium",
  firefox: "firefox",
};

export function buildBrowserAutoLaunchCommand(options: {
  kind: BrowserKind;
  url: string;
  port: number;
  executable?: string;
  // Chromium family only: separate profile so the debugging
  // instance never clashes with the user's main browser.
  userDataDir?: string;
  // Firefox only: dedicated dev profile directory. With
  // --new-instance it runs beside the user's normal Firefox
  // window instead of forwarding into it, like a compose
  // override beside the base file: same browser, separate
  // configured instance, user's own window untouched.
  // (-no-remote was removed in Firefox 131 and is ignored;
  // remoting is profile-scoped now, --new-instance remains.)
  profileDir?: string;
  // Firefox only: registered profile name (-P). Preferred
  // for snap/flatpak: Firefox itself created and registered
  // the profile inside its confinement (profiles.ini), so no
  // absolute --profile path has to survive snap path
  // translation, which is what made the snap build fall back
  // to the locked default profile ("already running" dialog).
  profileName?: string;
}): BrowserAutoLaunchCommand {
  const command = options.executable?.trim()
    || AUTO_LAUNCH_EXECUTABLES[options.kind];
  const url = safeBrowserUrl(options.url);
  if (options.kind === "firefox") {
    return {
      command,
      args: [
        ...(options.profileName
          ? ["-P", options.profileName, "--new-instance"]
          : options.profileDir
            ? ["--profile", options.profileDir, "--new-instance"]
            : []),
        "-start-debugger-server", String(options.port), url,
      ],
    };
  }
  return {
    command,
    args: [
      `--remote-debugging-port=${options.port}`,
      ...(options.userDataDir
        ? [`--user-data-dir=${options.userDataDir}`] : []),
      "--no-first-run",
      url,
    ],
  };
}

// Poll until the debugger port listens or the deadline passes.
// Check/sleep are injected so tests run without sockets or
// real waiting; the host passes its TCP probe.
export async function waitForPortListening(options: {
  check: () => Promise<boolean>;
  timeoutMs?: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  isCancelled?: () => boolean;
}): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const intervalMs = options.intervalMs ?? 400;
  const sleep = options.sleep
    ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (options.isCancelled?.()) return false;
    if (await options.check()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(intervalMs);
  }
}

// Guidance when auto-launch ran but the port never opened. For
// Firefox the usual cause is an instance already running
// without the debugger server: single-instance forwarding
// swallowed the launch. The about:config flags are the other
// one-time requirement.
export function browserAutoLaunchFailureGuidance(options: {
  kind: BrowserKind;
  port: number;
  url: string;
  executable?: string;
  spawnError?: string;
  stderrTail?: string;
  // Exact paths used (profiles.ini, HOME, executable), so a
  // failure screenshot carries the evidence.
  diagnostic?: string;
}): string {
  const label = BROWSER_KIND_LABELS[options.kind];
  if (options.spawnError) {
    return `Live browser attach: could not start ${label}` +
      (options.executable ? ` (${options.executable})` : "") +
      `: ${redactSecrets(options.spawnError)}. Set Frontend browser ` +
      "executable in Settings to the browser's real path, " +
      "then Start live again. The backend side is unaffected.";
  }
  if (options.kind === "firefox") {
    const stderr = options.stderrTail?.trim()
      ? ` Firefox said: ${redactSecrets(
        options.stderrTail.trim().slice(-300))}`
      : "";
    return "Live browser attach: started Firefox (separate " +
      "dev profile, --new-instance) with " +
      "-start-debugger-server, but no debugger server " +
      `answered on 127.0.0.1:${options.port}. Your normal ` +
      "Firefox window should not need quitting: the dev " +
      "profile runs beside it. If a 'Firefox is already " +
      "running' dialog appeared, dismiss it; that means this " +
      "build fell back to a locked profile. The fallback is: " +
      "quit Firefox completely, then Start live again (the " +
      "dev profile then launches cleanly on its own). Also " +
      `check no other process holds port ${options.port}, ` +
      "and Frontend browser executable points at a real " +
      "Firefox. Nothing was armed; the backend side is " +
      `unaffected.${stderr}` +
      (options.diagnostic
        ? ` ${redactSecrets(options.diagnostic)}` : "");
  }
  return `Live browser attach: started ${label} with ` +
    `--remote-debugging-port=${options.port}, but nothing ` +
    `answered on 127.0.0.1:${options.port}. A ${label} ` +
    "instance may already be running with the same profile, " +
    "or the executable in Settings is not a Chromium-family " +
    "browser. Quit the browser (or fix the executable), " +
    "then Start live again. Nothing was armed; the backend " +
    "side is unaffected.";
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
      `${redactSecrets(options.url)}, then Start live again. (Or turn on ` +
      "Browser attach auto-launch in Settings and the " +
      "extension starts Firefox itself; the flags above are " +
      "still one-time.) Stop live later detaches only; " +
      "Firefox keeps running. The backend side is unaffected.";
  }
  const label = BROWSER_KIND_LABELS[options.kind];
  return "Live browser attach: could not reach a Chromium " +
    `debugger on 127.0.0.1:${options.port} (connection ` +
    `refused), so nothing was armed. Start ${label} with ` +
    `\`--remote-debugging-port=${options.port}\` (a separate ` +
    "--user-data-dir profile avoids clashing with your main " +
    `browser), open ${redactSecrets(options.url)}, then Start live again. ` +
    "(Or turn on Browser attach auto-launch in Settings and " +
    "the extension starts it itself.) Stop live later " +
    "detaches only; the browser keeps running. The backend " +
    "side is unaffected.";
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

// Armed client nodes are logpoints, not pausing breakpoints:
// a logpoint never stops the page, so VS Code never reveals
// the file or swaps to the Run and Debug view on a hit (the
// flashing-files complaint). The adapter evaluates the log
// message and sends it as a DAP output event; the marker
// carries the node id back to the tracker, which lights the
// graph and records the timeline. Adapters without logpoint
// support fall back to a pause, and shouldAutoContinue above
// resumes those immediately. The user's own breakpoints at
// the same locations are never armed over, so they still
// pause normally.
export const ARMED_LOG_PREFIX = "codecelot-graph-hit:";

// The node id travels inside a logpoint message, which adapters
// treat as a template: {expr} inside it would be evaluated in
// the page, and spaces would truncate the id on the way back.
// Base64url keeps the payload inert ([A-Za-z0-9_-] only).
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZ" +
  "abcdefghijklmnopqrstuvwxyz0123456789-_";

export function armedLogMessage(nodeId: string): string {
  const bytes = new TextEncoder().encode(nodeId);
  let encoded = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const chunk = bytes.subarray(i, i + 3);
    const value = (chunk[0] << 16)
      | ((chunk[1] ?? 0) << 8) | (chunk[2] ?? 0);
    encoded += BASE64URL[(value >> 18) & 63]
      + BASE64URL[(value >> 12) & 63]
      + (chunk.length > 1 ? BASE64URL[(value >> 6) & 63] : "")
      + (chunk.length > 2 ? BASE64URL[value & 63] : "");
  }
  return `${ARMED_LOG_PREFIX}${encoded}`;
}

function decodeArmedNodeId(payload: string): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(payload)) return undefined;
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of payload) {
    buffer = (buffer << 6) | BASE64URL.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true })
      .decode(new Uint8Array(bytes)) || undefined;
  } catch {
    return undefined;
  }
}

// Node id from a DAP output event carrying our logpoint
// marker, or undefined for every other message. Adapters may
// append a newline or wrap the text; the marker is searched,
// not anchored, and the payload runs to the first whitespace.
export function parseArmedLogOutput(
  message: unknown,
): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const record = message as Record<string, unknown>;
  if (record.type !== "event" || record.event !== "output") {
    return undefined;
  }
  const body = record.body as Record<string, unknown> | undefined;
  const output = body?.output;
  if (typeof output !== "string") return undefined;
  const at = output.indexOf(ARMED_LOG_PREFIX);
  if (at < 0) return undefined;
  const rest = output.slice(at + ARMED_LOG_PREFIX.length);
  const payload = rest.split(/\s/, 1)[0]?.trim();
  return payload ? decodeArmedNodeId(payload) : undefined;
}

// Per-node hit cooldown: a hot node (render loop, api helper
// on every keystroke) lights at most once per window, so the
// timeline and webview are not flooded. Same spirit as the
// CDP live mode's 4 hits/s/node cap.
export const ARMED_HIT_COOLDOWN_MILLIS = 250;

export function isWithinHitCooldown(
  lastHitMillis: number | undefined,
  nowMillis: number,
  cooldownMillis: number = ARMED_HIT_COOLDOWN_MILLIS,
): boolean {
  return lastHitMillis !== undefined
    && nowMillis - lastHitMillis < cooldownMillis;
}

// Is this log message one of our armed logpoints?
export function isArmedLogMessage(
  logMessage: string | undefined,
): boolean {
  return !!logMessage && logMessage.startsWith(ARMED_LOG_PREFIX);
}

// Arming plan vs breakpoints already at the target locations.
// The old rule skipped any location with an existing breakpoint
// and still counted the node armed: after a restart, our own
// just-removed logpoints still listed (breakpoint removal is
// eventually consistent) or orphaned by a window reload /
// reinstall, so 76 "armed" added 0 logpoints and no frontend
// hit ever arrived. Ours get replaced with fresh logpoints;
// the user's own breakpoint stays theirs and the node is
// honestly NOT armed.
export interface ArmingPlan<T> {
  add: T[];
  replace: T[];
  skippedUser: T[];
}

export function planArming<T extends { locationKey: string }>(
  targets: readonly T[],
  existing: readonly {
    locationKey: string; logMessage?: string;
  }[],
): ArmingPlan<T> {
  const byLocation = new Map<string, { logMessage?: string }[]>();
  for (const bp of existing) {
    const list = byLocation.get(bp.locationKey) ?? [];
    list.push(bp);
    byLocation.set(bp.locationKey, list);
  }
  const plan: ArmingPlan<T> = { add: [], replace: [], skippedUser: [] };
  for (const target of targets) {
    const at = byLocation.get(target.locationKey) ?? [];
    if (!at.length) plan.add.push(target);
    else if (at.every((bp) => isArmedLogMessage(bp.logMessage))) {
      plan.replace.push(target);
    } else plan.skippedUser.push(target);
  }
  return plan;
}

// Logpoint cleanup: ours are exactly the breakpoints carrying
// our log-message prefix. A user breakpoint (no log message, or
// their own logpoint text) is never a cleanup target, even at
// an armed location or if it was once in a tracked list and
// the user edited its message.
export function ourArmedLogpoints<T extends { logMessage?: string }>(
  breakpoints: readonly T[],
): T[] {
  return breakpoints.filter((bp) => isArmedLogMessage(bp.logMessage));
}

// Breakpoint removal in VS Code is eventually consistent: a
// removed logpoint can still list for a beat (the linger Semy
// saw after Stop). Cleanup therefore verifies and retries on
// a short schedule instead of trusting one removeBreakpoints
// call. Retries match by object identity, so a newer session's
// fresh logpoints (same messages, new objects) are never
// swept by an older session's cleanup.
export const LOGPOINT_CLEANUP_RETRY_MS = [150, 500, 1500] as const;

export function cleanupRetryTargets<T>(
  removed: readonly T[],
  currentlyListed: readonly T[],
): T[] {
  const removedSet = new Set(removed);
  return currentlyListed.filter((bp) => removedSet.has(bp));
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
  // Exact origin by URL parsing: a startsWith check would let
  // http://localhost:3000.evil.example claim the app origin.
  const match = pages.find((page) => {
    if (!origin || !page.url) return false;
    try {
      return new URL(page.url).origin === origin;
    } catch {
      return false;
    }
  }) ?? pages[0];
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
  // Host read the file head and found a snap launcher script
  // (Ubuntu's /usr/bin/firefox -> /usr/lib/firefox/firefox.sh,
  // which execs `snap run firefox`). Without this the shim
  // classified "native", profile registration was skipped
  // entirely, and the launch fell back to the locked default
  // profile -- no profiles.ini entry ever appeared.
  isSnapShim?: boolean;
}

export function classifyFirefoxExecutable(
  candidate: FirefoxCandidate,
): FirefoxInstallKind {
  const target = candidate.realPath ?? candidate.path;
  if (candidate.isSnapShim
    || target.endsWith("/firefox.sh")) return "snap";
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
    .sort((a, b) => rank[a.kind] - rank[b.kind]
      // Among snap picks prefer the real snap binary over the
      // /usr/bin shim script.
      || Number(b.path.startsWith("/snap/"))
        - Number(a.path.startsWith("/snap/")));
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

// Dedicated dev profile for attach auto-launch, same
// confinement rules as the adapter tmpDir: snap gets a folder
// inside its own common dir, flatpak a non-hidden home folder,
// native extension global storage.
export function firefoxDevProfileDir(options: {
  kind: FirefoxInstallKind | undefined;
  globalStorageDir: string;
  homeDir: string;
}): string {
  const home = options.homeDir.replace(/\/+$/, "");
  if (options.kind === "snap") {
    return `${home}/snap/firefox/common/codecelot-graph-dev-profile`;
  }
  if (options.kind === "flatpak") {
    return `${home}/codecelot-graph-dev-profile`;
  }
  return `${options.globalStorageDir.replace(/\/+$/, "")}` +
    "/firefox-dev-profile";
}

// about:config flags are per-profile, so the dev profile gets
// them seeded in prefs.js before first launch: the user never
// sets them by hand for the auto-launched instance. The
// prompt-connection pref stops Firefox asking "allow
// connection?" on every attach. Host writes this only when
// the profile has no prefs.js yet, so later user changes in
// that profile stick.
export const FIREFOX_DEV_PROFILE_PREFS = [
  'user_pref("devtools.debugger.remote-enabled", true);',
  'user_pref("devtools.chrome.enabled", true);',
  'user_pref("devtools.debugger.prompt-connection", false);',
  "",
].join("\n");


// Registered dev profile for confined installs (snap/flatpak),
// launched by name (-P) so no absolute path crosses snap/flatpak
// path translation. Registration is done by editing
// profiles.ini directly: asking Firefox to create it
// (-CreateProfile) silently does nothing while Firefox is
// already running (the request forwards to the running
// instance), and an unregistered --profile path made the snap
// build fall back to the locked default profile: "Firefox is
// already running, but is not responding", no debugger server.
export const FIREFOX_DEV_PROFILE_NAME = "codecelot-graph-dev";
export const FIREFOX_DEV_PROFILE_PATH =
  "codecelot-graph-dev.default";

export interface FirefoxProfileRegistration {
  // Full profiles.ini text to write (unchanged input when the
  // profile was already registered).
  text: string;
  changed: boolean;
  // Path entry for the dev profile, relative to profiles.ini.
  profilePath: string;
}

// Add the dev profile to profiles.ini text, preserving every
// existing section byte-for-byte (default profile, [General],
// [Install...] dedicated-profile sections, Profile Groups
// metadata): append one [ProfileN] section, never mark it
// Default, never touch installs.ini. Idempotent when the
// profile is already registered; repairs a same-name section
// that is missing its Path. A desired Path already used by a
// different profile gets a numeric suffix instead of stealing
// that profile's folder.
export function registerFirefoxProfileInIni(
  profilesIni: string,
  profileName: string = FIREFOX_DEV_PROFILE_NAME,
  desiredPath: string = FIREFOX_DEV_PROFILE_PATH,
): FirefoxProfileRegistration {
  const newline = profilesIni.includes("\r\n") ? "\r\n" : "\n";
  const lines = profilesIni.split(/\r?\n/);
  let maxProfileIndex = -1;
  const usedPaths = new Set<string>();
  let nameSectionStart = -1;
  let nameLine = -1;
  let sectionStart = -1;
  let sectionName: string | undefined;
  let sectionPath: string | undefined;
  let registeredPath: string | undefined;
  const flush = () => {
    if (sectionPath) usedPaths.add(sectionPath);
    if (sectionName === profileName) {
      nameSectionStart = sectionStart;
      if (sectionPath) registeredPath = sectionPath;
    }
  };
  let inProfileSection = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const header = /^\[Profile(\d+)\]$/.exec(line);
    if (line.startsWith("[")) {
      flush();
      sectionStart = i;
      sectionName = undefined;
      sectionPath = undefined;
      inProfileSection = header !== null;
      if (header) {
        maxProfileIndex = Math.max(
          maxProfileIndex, Number(header[1]));
      }
      continue;
    }
    if (!inProfileSection) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === "Name") {
      sectionName = value;
      if (value === profileName) nameLine = i;
    } else if (key === "Path") sectionPath = value;
  }
  flush();
  if (registeredPath) {
    // Already registered: caller writes nothing.
    return {
      text: profilesIni, changed: false,
      profilePath: registeredPath,
    };
  }
  let profilePath = desiredPath;
  for (let suffix = 1; usedPaths.has(profilePath); suffix++) {
    profilePath = desiredPath.replace(
      /\.default$/, `-${suffix}.default`);
    if (profilePath === desiredPath) {
      profilePath = `${desiredPath}-${suffix}`;
    }
  }
  if (nameSectionStart >= 0) {
    // Same-name section without a Path: repair it in place.
    const insertAt = nameLine >= 0
      ? nameLine + 1 : nameSectionStart + 1;
    lines.splice(insertAt, 0,
      "IsRelative=1", `Path=${profilePath}`);
    return {
      text: lines.join(newline), changed: true, profilePath,
    };
  }
  let text = profilesIni;
  if (text && !text.endsWith("\n")) text += newline;
  if (text && !/\n\s*\n$/.test(text.replace(/\r\n/g, "\n"))) {
    text += newline;
  }
  if (!text) {
    text = ["[General]", "StartWithLastProfile=1", "Version=2",
      "", ""].join(newline);
  }
  text += [
    `[Profile${maxProfileIndex + 1}]`,
    `Name=${profileName}`,
    "IsRelative=1",
    `Path=${profilePath}`,
    "",
  ].join(newline);
  return { text, changed: true, profilePath };
}

// Where profiles.ini lives per install kind (host side).
export function firefoxProfilesIniPath(options: {
  kind: FirefoxInstallKind | undefined;
  homeDir: string;
}): string {
  const home = options.homeDir.replace(/\/+$/, "");
  if (options.kind === "snap") {
    return `${home}/snap/firefox/common/.mozilla/firefox/profiles.ini`;
  }
  if (options.kind === "flatpak") {
    return `${home}/.var/app/org.mozilla.firefox/.mozilla/firefox/` +
      "profiles.ini";
  }
  return `${home}/.mozilla/firefox/profiles.ini`;
}

// Find a named profile in profiles.ini text. Only [ProfileN]
// sections count: a [General] or [Install...] section carrying
// Name=/Path= lines must not pose as a profile. IsRelative=1
// means Path is relative to the profiles.ini folder; 0 means
// Path is absolute as written.
export function parseFirefoxProfileEntry(
  profilesIni: string,
  profileName: string,
): { path: string; isRelative: boolean } | undefined {
  let inProfile = false;
  let name: string | undefined;
  let profilePath: string | undefined;
  let isRelative = true;
  const flush = () =>
    inProfile && name === profileName && profilePath
      ? { path: profilePath, isRelative } : undefined;
  for (const rawLine of profilesIni.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      const found = flush();
      if (found) return found;
      inProfile = /^\[Profile\d+\]$/.test(line);
      name = undefined; profilePath = undefined; isRelative = true;
      continue;
    }
    if (!inProfile) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === "Name") name = value;
    else if (key === "Path") profilePath = value;
    else if (key === "IsRelative") isRelative = value !== "0";
  }
  return flush();
}

export function parseFirefoxProfilePath(
  profilesIni: string,
  profileName: string,
): string | undefined {
  return parseFirefoxProfileEntry(profilesIni, profileName)?.path;
}

// Resolve a profiles.ini Path entry to a host directory,
// respecting IsRelative: absolute entries stay as written,
// relative entries join the profiles.ini folder.
export function resolveFirefoxProfileDir(
  profilesIniPath: string,
  profilePath: string,
  isRelative = true,
): string {
  if (!isRelative || profilePath.startsWith("/")) return profilePath;
  const dir = profilesIniPath.replace(/\/[^/]*$/, "");
  return `${dir}/${profilePath}`;
}

// Normalize a POSIX path's . and .. segments without touching
// the filesystem (the profile folder may not exist yet, and a
// symlink check needs the lexical answer first).
function normalizePosixPath(path: string): string {
  const absolute = path.startsWith("/");
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `${absolute ? "/" : ""}${parts.join("/")}`;
}

// The dev profile folder we may create, seed, and recursively
// delete: inside the profiles.ini folder, with the expected
// dev-profile folder name. A profiles.ini Path pointing
// elsewhere (../../.., /home/user, another profile) is
// refused, so a tampered or hand-edited ini can never turn
// stale-lock repair into a recursive delete of arbitrary
// folders. Returns the confined directory or undefined.
export function confinedFirefoxProfileDir(
  profilesIniPath: string,
  profilePath: string,
  isRelative = true,
): string | undefined {
  if (!profilePath || profilePath.includes("\0")) return undefined;
  const iniDir = normalizePosixPath(
    profilesIniPath.replace(/\\/g, "/").replace(/\/[^/]*$/, ""));
  const entry = profilePath.replace(/\\/g, "/");
  const candidate = normalizePosixPath(
    !isRelative || entry.startsWith("/") || /^[A-Za-z]:\//.test(entry)
      ? entry : `${iniDir}/${entry}`);
  if (!candidate.startsWith(`${iniDir}/`)) return undefined;
  const base = candidate.slice(candidate.lastIndexOf("/") + 1);
  if (!/^codecelot-graph-dev(?:-\d+)?\.default$/.test(base)) {
    return undefined;
  }
  return candidate;
}

// Folder names repair/seed may touch: the registered dev
// profile, the legacy snap/flatpak dev folder, and the native
// global-storage dev folder. Anything else is hands off.
export function isFirefoxDevProfileDirName(dir: string): boolean {
  const base = dir.replace(/\/+$/, "").split("/").pop() ?? "";
  return /^codecelot-graph-dev(?:-\d+)?\.default$/.test(base)
    || base === "codecelot-graph-dev-profile"
    || base === "firefox-dev-profile";
}

// Realpath confinement for the dev profile folder, checked by
// the host before seeding prefs or recursively deleting: the
// lexical path can carry the right name while a symlink (the
// folder itself, or a parent component like Profiles/) points
// the real folder somewhere else entirely. The real folder
// must be exactly where the lexical path says, allowing only
// the anchor directory itself to resolve through a symlink
// (a symlinked home folder is legitimate).
export function confinedRealFirefoxProfileDir(options: {
  profileDir: string;
  // realpath(profileDir) when it exists.
  realProfileDir?: string;
  // Directory the profile path is anchored to (the
  // profiles.ini folder, or the profile's parent).
  anchorDir?: string;
  // realpath(anchorDir) when it exists.
  realAnchorDir?: string;
}): boolean {
  const lexical = normalizePosixPath(
    options.profileDir.replace(/\\/g, "/"));
  if (!isFirefoxDevProfileDirName(lexical)) return false;
  if (!options.realProfileDir) return true;
  const real = normalizePosixPath(
    options.realProfileDir.replace(/\\/g, "/"));
  const base = lexical.slice(lexical.lastIndexOf("/") + 1);
  if (real.slice(real.lastIndexOf("/") + 1) !== base) return false;
  const anchorDir = options.anchorDir
    ? normalizePosixPath(options.anchorDir.replace(/\\/g, "/"))
    : lexical.slice(0, lexical.lastIndexOf("/"));
  const realAnchor = options.realAnchorDir
    ? normalizePosixPath(options.realAnchorDir.replace(/\\/g, "/"))
    : anchorDir;
  if (!lexical.startsWith(`${anchorDir}/`)) return false;
  const relative = lexical.slice(anchorDir.length + 1);
  return real === `${realAnchor}/${relative}`;
}

// .parentlock on Linux is a symlink like "127.0.1.1:+12345";
// the pid says whether a dev-profile instance still holds it.
// A lock whose pid is dead is stale (failed launch) and safe
// to remove before relaunching; a live pid means hands off.
export function parseParentLockPid(target: string): number | undefined {
  const match = /:\+(\d+)$/.exec(target.trim());
  return match ? Number(match[1]) : undefined;
}

export const FIREFOX_PROFILE_LOCK_FILES = [
  ".parentlock", "lock", "parent.lock",
];

// What a dev-profile lock means for relaunch. "stale": lock
// present but its pid is dead/unreadable -- a failed launch
// left it, and Firefox shows "already running, but is not
// responding" instead of starting. Safe to delete the lock,
// and (when no Firefox process runs at all) the whole dev
// profile directory: it is ours, disposable, and may also be
// half-created/invalid under snap confinement. "live": a real
// instance holds it, hands off.
export type FirefoxLockState = "none" | "stale" | "live";

export function classifyFirefoxLock(options: {
  lockPresent: boolean;
  pid?: number;
  pidAlive?: boolean;
}): FirefoxLockState {
  if (!options.lockPresent) return "none";
  if (options.pid !== undefined && options.pidAlive) return "live";
  return "stale";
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

// Real home directory for Firefox profile paths. When VS Code
// itself runs as a snap/flatpak, the extension host HOME is
// rewritten into that app's data folder
// (~/snap/code/common, ~/.var/app/com.visualstudio.code), so
// ~/snap/firefox/common/... built from it lands in a place
// Firefox never sees -- mkdir "succeeds" in the wrong tree or
// fails silently, and Firefox falls back to its default
// profile. Strip the confinement suffix back to the real home.
export function resolveRealHomeDir(homeDir: string): string {
  const home = homeDir.replace(/\/+$/, "");
  // Snap VS Code rewrites HOME to ~/snap/code/common (also
  // seen: ~/snap/code/current, ~/snap/code/<revision>).
  const snap = /^(.+?)\/snap\/[^/]+\/(?:common|current|\d+)$/
    .exec(home);
  if (snap) return snap[1];
  const flatpak = /^(.+?)\/\.var\/app\/[^/]+(?:\/.*)?$/.exec(home);
  if (flatpak && home.includes("/.var/app/")) return flatpak[1];
  return home;
}

// Anchor Firefox profile paths to the passwd home
// (os.userInfo().homedir), not env HOME: a snap/flatpak
// VS Code extension host can carry a rewritten HOME, and
// registration then lands -- and verifies -- in the wrong
// tree while Firefox reads the real one. Passwd home wins
// when present; env HOME is only a fallback.
export function resolveHomeDir(options: {
  envHome?: string;
  passwdHome?: string;
}): string {
  const passwd = options.passwdHome?.trim();
  if (passwd) return resolveRealHomeDir(passwd);
  return resolveRealHomeDir(options.envHome?.trim() ?? "");
}

// One-line path diagnostic for toasts/logs: exact profiles.ini
// written, the HOME values seen, and the executable/kind
// detected. A screenshot of a failure then shows whether
// registration targeted the tree Firefox actually reads.
export function firefoxPathDiagnostic(options: {
  profilesIniPath?: string;
  profileDir?: string;
  envHome?: string;
  passwdHome?: string;
  executable?: string;
  kind?: FirefoxInstallKind;
}): string {
  const parts = [
    options.profilesIniPath
      ? `profiles.ini: ${options.profilesIniPath}` : undefined,
    options.profileDir
      ? `dev profile: ${options.profileDir}` : undefined,
    `HOME=${options.envHome || "(unset)"}`,
    `passwd home=${options.passwdHome || "(unknown)"}`,
    options.executable
      ? `firefox: ${options.executable}` +
        (options.kind ? ` (${options.kind})` : "")
      : undefined,
  ].filter(Boolean);
  return `Paths used -- ${parts.join("; ")}.`;
}
