// Pure helpers for live attach mode: inspector URL parsing, path
// mapping between container and workspace, script-to-node matching.
// Kept separate from the CDP session so tests can cover them directly.

import { redactSecrets } from "./redact.ts";

export interface AttachTarget {
  httpBase: string; // e.g. http://127.0.0.1:9229
  host: string;
  port: number;
  // Set when the user gave a full ws:// debugger URL directly.
  webSocketUrl?: string;
}

// Parse the liveAttachUrl setting. Accepts "http://127.0.0.1:9229",
// "127.0.0.1:9229", "localhost:9229", or a full ws:// debugger URL.
// Returns undefined for text that cannot be an inspector address.
export function parseAttachUrl(raw: string): AttachTarget | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return undefined;
  }
  if (!url.hostname) return undefined;
  const port = url.port ? Number(url.port) : 9229;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const host = url.hostname;
  if (url.protocol === "ws:" || url.protocol === "wss:") {
    url.username = "";
    url.password = "";
    return {
      httpBase: `http://${host}:${port}`,
      host,
      port,
      webSocketUrl: url.toString(),
    };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  return { httpBase: `${url.protocol}//${host}:${port}`, host, port };
}

// The inspector sometimes reports a ws URL with the container's own
// hostname or IP, unreachable from the host. Rewrite host and port
// to the address the user configured, keep the debugger path.
export function rewriteWsHost(wsUrl: string, host: string, port: number): string {
  try {
    const url = new URL(wsUrl);
    url.hostname = host;
    url.port = String(port);
    return url.toString();
  } catch {
    return wsUrl;
  }
}

// Path map setting: container prefix -> workspace prefix.
// Accepts an object from settings, or "container=workspace" pairs
// separated by commas, for hand-edited config.
export function parsePathMap(
  raw: Record<string, string> | string | undefined,
): Array<[string, string]> {
  if (!raw) return [];
  const entries = typeof raw === "string"
    ? raw.split(",").map((pair) => {
        // Split on the first = only: a=b=c maps a -> "b=c".
        const equals = pair.indexOf("=");
        if (equals === -1) return [pair.trim(), undefined] as unknown as [string, string];
        return [pair.slice(0, equals).trim(),
          pair.slice(equals + 1).trim()] as [string, string];
      })
    : Object.entries(raw);
  return entries
    .filter(([from, to]) => Boolean(from) && to !== undefined)
    .map(([from, to]) => [trimSlash(from), trimSlash(to ?? "")] as [string, string])
    // Longest container prefix first, so specific mappings win.
    .sort((a, b) => b[0].length - a[0].length);
}

function trimSlash(path: string): string {
  // "/" alone is a real prefix (container root); trimming it to ""
  // would make the mapping match nothing (or everything).
  const trimmed = path.replace(/\/+$/, "");
  return trimmed === "" && path.startsWith("/") ? "/" : trimmed;
}

// Script path from a CDP script URL: file:///app/src/db.ts -> /app/src/db.ts
export function scriptPathOf(scriptUrl: string): string {
  let path = scriptUrl;
  if (path.startsWith("file://")) {
    try {
      path = decodeURIComponent(new URL(path).pathname);
    } catch {
      path = path.slice("file://".length);
    }
  }
  return path.split(/[?#]/)[0];
}

// Apply the path map to a container script path.
export function mapContainerPath(
  scriptPath: string,
  pathMap: Array<[string, string]>,
): string {
  for (const [containerPrefix, workspacePrefix] of pathMap) {
    if (containerPrefix === "/") {
      // Container root maps onto the workspace prefix (or itself).
      const rest = scriptPath.replace(/^\//, "");
      if (workspacePrefix === "/") return scriptPath;
      return workspacePrefix ? `${workspacePrefix}/${rest}` : rest;
    }
    if (scriptPath === containerPrefix
      || scriptPath.startsWith(`${containerPrefix}/`)) {
      const rest = scriptPath.slice(containerPrefix.length).replace(/^\//, "");
      if (workspacePrefix === "/") return `/${rest}`;
      return workspacePrefix ? `${workspacePrefix}/${rest}` : rest;
    }
  }
  return scriptPath;
}

// Does a loaded script correspond to an indexed workspace file?
// Exact after path mapping, else suffix match (container /app/server/
// src/db.ts against workspace server/src/db.ts), else same folder tail
// and file stem (compiled dist/db.js against src/db.ts is NOT matched:
// folder differs, so that stays unmatched and honest).
export function scriptMatchesFile(
  scriptUrl: string,
  workspaceFile: string,
  pathMap: Array<[string, string]>,
): boolean {
  const mapped = mapContainerPath(scriptPathOf(scriptUrl), pathMap)
    .replace(/^\//, "");
  const target = workspaceFile.replace(/^\//, "");
  if (mapped === target) return true;
  if (mapped.endsWith(`/${target}`)) return true;
  // Same path with a compiled extension: server/src/db.js ~ .ts
  const stem = (path: string) => path.replace(/\.(mjs|cjs|js|jsx|ts|tsx)$/, "");
  return stem(mapped) === stem(target)
    || stem(mapped).endsWith(`/${stem(target)}`);
}

// Plain instructions shown when the inspector cannot be reached.
export function attachErrorNote(httpBase: string, reason: string): string {
  return `Live attach could not reach the Node inspector at ` +
    `${redactSecrets(httpBase)} (${redactSecrets(reason)}). ` +
    "If the app runs in Docker: publish the port with " +
    "-p 127.0.0.1:9229:9229 (or ports: [\"127.0.0.1:9229:9229\"] in compose), " +
    "start Node with --inspect=0.0.0.0:9229 inside the container, " +
    "make sure the container is running, then Start live and choose Attach again.";
}

// --- Start live mode choice and spawn failure wording ---

export type LiveMode = "spawn" | "attach";

// Decide how Start live proceeds. An explicit liveMode setting
// wins, then the remembered picker choice; otherwise the user
// picks, with attach suggested first when an inspector already
// answers on 9229 (the Docker case spawn cannot reach).
export function decideLiveMode(options: {
  explicitMode?: string;
  rememberedMode?: string;
  inspectorListening: boolean;
}): { action: LiveMode | "pick" | "invalid"; suggest?: LiveMode } {
  const valid = (value?: string): LiveMode | undefined =>
    value === "spawn" || value === "attach" ? value : undefined;
  if (options.explicitMode !== undefined) {
    const explicit = valid(options.explicitMode);
    return explicit ? { action: explicit } : { action: "invalid" };
  }
  const remembered = valid(options.rememberedMode);
  if (remembered) return { action: remembered };
  return {
    action: "pick",
    suggest: options.inspectorListening ? "attach" : "spawn",
  };
}

// True when a /json/list answer holds a debuggable Node target.
export function inspectorListHasTarget(payload: unknown): boolean {
  if (!Array.isArray(payload)) return false;
  return payload.some((target) =>
    target !== null && typeof target === "object"
    && typeof (target as { webSocketDebuggerUrl?: unknown })
      .webSocketDebuggerUrl === "string");
}

// Plain spawn failure: what ran, how it ended, its first output,
// and the Docker/attach way out. The old "waiting for the debugger
// to disconnect" wording blamed the app when the real problem was
// often that spawn ran the wrong command while the app sat in
// Docker, unreachable.
export function spawnExitMessage(options: {
  command: string;
  code: number | null;
  stderrLines: string[];
  waitingForDebugger: boolean;
  inspectorAttached: boolean;
}): string {
  const lines = options.stderrLines
    .map((line) => redactSecrets(line.trim()))
    .filter((line) => line
      && !line.startsWith("Debugger listening")
      && !line.startsWith("For help, see:")
      && !line.startsWith("Waiting for the debugger"))
    .slice(0, 5);
  const ended = options.waitingForDebugger
    ? "ended while the inspector held it open"
    : `exited (code ${options.code ?? "?"})`;
  if (options.inspectorAttached
    && (options.waitingForDebugger || options.code === 0)) {
    // Attached and ran, then ended: a one-shot script finishing
    // is normal, not a Docker mode mismatch.
    return `Live app ran "${redactSecrets(options.command)}" and ended. ` +
      "Start live again to relight nodes.";
  }
  const attached = options.inspectorAttached
    ? ""
    : " It never attached to a running app.";
  const output = lines.length
    ? ` First output: ${lines.join(" | ")}`
    : " It printed nothing on stderr.";
  return `Live spawn ran "${redactSecrets(options.command)}" ` +
    `and the process ${ended}.` +
    `${attached}${output} If your app runs in Docker, spawn cannot ` +
    "reach it: choose Attach when starting live, publish " +
    "127.0.0.1:9229:9229, and run Node with " +
    "--inspect=0.0.0.0:9229 in the container. Otherwise check " +
    "codecelotGraph.liveCommand starts the app from this workspace.";
}

// --- Compiled output matching (dist JS against src TS) ---

const BUILD_DIRS = new Set(["dist", "build", "out", "lib", ".next", "esm", "cjs"]);
const SOURCE_DIRS = new Set(["src", "source", "sources"]);

// Does a compiled script correspond to an indexed source file?
// server/dist/routes/feed.js ~ server/src/routes/feed.ts: segments
// align from the end, build folder may stand in for source folder,
// extra container prefix segments are fine. A different folder
// tail (dist/other/feed.js) does not match.
export function compiledScriptMatchesFile(
  scriptUrl: string,
  workspaceFile: string,
  pathMap: Array<[string, string]>,
): boolean {
  if (scriptMatchesFile(scriptUrl, workspaceFile, pathMap)) return true;
  const mapped = mapContainerPath(scriptPathOf(scriptUrl), pathMap)
    .replace(/^\//, "");
  const stem = (path: string) =>
    path.replace(/\.(mjs|cjs|js|jsx|ts|tsx|vue)$/, "");
  const scriptParts = stem(mapped).split("/").filter(Boolean);
  const targetParts = stem(workspaceFile.replace(/^\//, ""))
    .split("/").filter(Boolean);
  if (!scriptParts.length || !targetParts.length) return false;
  if (scriptParts[scriptParts.length - 1]
    !== targetParts[targetParts.length - 1]) return false;
  let i = scriptParts.length - 2;
  let j = targetParts.length - 2;
  let sawBuildDir = false;
  while (i >= 0 && j >= 0) {
    const scriptPart = scriptParts[i];
    const targetPart = targetParts[j];
    if (scriptPart === targetPart) {
      i--; j--; continue;
    }
    if (BUILD_DIRS.has(scriptPart) && SOURCE_DIRS.has(targetPart)) {
      sawBuildDir = true;
      i--; j--; continue;
    }
    return false;
  }
  // One side may run out: container prefix on the script side, or
  // package prefix (server/) on the workspace side when the build
  // root was the package folder.
  return sawBuildDir;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function lineColumnAt(
  source: string, offset: number,
): { line: number; column: number } {
  const before = source.slice(0, offset);
  const line = before.split("\n").length - 1;
  return { line, column: offset - (before.lastIndexOf("\n") + 1) };
}

// Body opening brace at or after offset, within a sane window.
function bodyPositionAfter(
  source: string, offset: number,
): { line: number; column: number } {
  const window = source.slice(offset, offset + 600);
  const brace = window.indexOf("{");
  return lineColumnAt(source, brace === -1 ? offset : offset + brace + 1);
}

// Name-based fallback: find a function/method/route-handler
// definition in compiled JS text. Returns 0-based line/column at
// the body start, or undefined when the name is not defined there
// (minified/renamed code honestly stays unarmed).
export function findCompiledDefinition(
  source: string,
  nodeName: string,
): { line: number; column: number } | undefined {
  const route = nodeName.match(
    /^(GET|POST|PUT|PATCH|DELETE|ALL)\s+(\/\S*)$/i);
  if (route) {
    const path = route[2];
    const quoted = new RegExp(
      `(['"\`])${escapeRegExp(path)}\\1`, "g");
    let match: RegExpExecArray | null;
    while ((match = quoted.exec(source)) !== null) {
      const after = source.slice(match.index, match.index + 800);
      const handler = after.search(/=>|function\s*\(/);
      if (handler !== -1) {
        return bodyPositionAfter(source, match.index + handler);
      }
    }
    return undefined;
  }
  const name = escapeRegExp(nodeName);
  const patterns = [
    // function name(...) { / async function name
    new RegExp(`\\b(?:async\\s+)?function\\s*\\*?\\s*${name}\\s*\\(`),
    // const name = (...) => / name = async (...) =>
    new RegExp(`\\b${name}\\s*=\\s*(?:async\\s*)?(?:function\\s*)?\\(`),
    // name: (...) => / name: function
    new RegExp(`\\b${name}\\s*:\\s*(?:async\\s*)?(?:function\\s*)?\\(`),
    // method shorthand at line start: name(args) {
    new RegExp(`^\\s*(?:async\\s+)?${name}\\s*\\([^)]*\\)\\s*\\{`, "m"),
    // exports.name = name / exports.name = (...) =>
    new RegExp(`\\bexports\\.${name}\\s*=`),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(source);
    if (match) return bodyPositionAfter(source, match.index);
  }
  return undefined;
}
