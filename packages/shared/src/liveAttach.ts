// Pure helpers for live attach mode: inspector URL parsing, path
// mapping between container and workspace, script-to-node matching.
// Kept separate from the CDP session so tests can cover them directly.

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
        const [from, to] = pair.split("=").map((part) => part.trim());
        return [from, to] as [string, string];
      })
    : Object.entries(raw);
  return entries
    .filter(([from, to]) => Boolean(from) && to !== undefined)
    .map(([from, to]) => [trimSlash(from), trimSlash(to ?? "")] as [string, string])
    // Longest container prefix first, so specific mappings win.
    .sort((a, b) => b[0].length - a[0].length);
}

function trimSlash(path: string): string {
  return path.replace(/\/+$/, "");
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
    if (scriptPath === containerPrefix
      || scriptPath.startsWith(`${containerPrefix}/`)) {
      const rest = scriptPath.slice(containerPrefix.length).replace(/^\//, "");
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
  return `Live attach could not reach the Node inspector at ${httpBase} (${reason}). ` +
    "Check the container publishes port 9229 and Node runs with " +
    "--inspect=0.0.0.0:9229, then try Start live again.";
}
