// Live lighting for Node apps through the V8 inspector protocol (CDP).
// Two modes: spawn runs the user's command with --inspect; attach
// connects to an already-running Node process (for example in Docker
// with port 9229 published) and detaches without killing it.
// Breakpoints sit at indexed functions; hits light nodes and resume.
// Honest limits: Node only, breakpoints pause briefly, browser apps
// are not attached in this version, compiled JS line numbers may not
// match TypeScript source lines.

import { spawn, type ChildProcess } from "node:child_process";
import type { GraphIndex, GraphNode } from "../../shared/src/types.js";
import {
  attachErrorNote, parseAttachUrl, parsePathMap, rewriteWsHost,
  scriptMatchesFile,
} from "../../shared/src/liveAttach.ts";

export interface LiveSession {
  stop: () => void;
}

type OnNode = (nodeId: string) => void;
type OnState = (running: boolean, note: string) => void;

// Shared CDP session: arm breakpoints as scripts load, light on hit.
// Scripts are matched to indexed files by path mapping, then suffix,
// so container paths (/app/server/src/db.ts) find workspace nodes
// (server/src/db.ts). Returns a detach function.
function connectInspector(
  wsUrl: string,
  index: GraphIndex,
  pathMap: Array<[string, string]>,
  onNode: OnNode,
  onOpen: () => void,
  onClose: () => void,
): { detach: () => void } {
  const socket = new WebSocket(wsUrl);
  let nextId = 1;
  const breakpointNodes = new Map<string, string>();
  const pendingRequests = new Map<number, string>();
  const armedScripts = new Set<string>();
  const functionNodes = index.nodes.filter(
    (node) => node.kind === "function" || node.kind === "method");

  const send = (method: string, params: Record<string, unknown> = {},
    nodeId?: string) => {
    const id = nextId++;
    if (nodeId) pendingRequests.set(id, nodeId);
    socket.send(JSON.stringify({ id, method, params }));
  };

  socket.onopen = () => {
    send("Debugger.enable");
    send("Runtime.enable");
    // In case the process waits for a debugger (spawn --inspect-brk
    // style, or attach to a paused container), let it run.
    send("Runtime.runIfWaitingForDebugger");
    onOpen();
  };
  socket.onclose = () => onClose();
  socket.onerror = () => onClose();
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number;
      result?: { breakpointId?: string };
      method?: string;
      params?: {
        hitBreakpoints?: string[];
        scriptId?: string;
        url?: string;
      };
    };
    if (message.id !== undefined && message.result?.breakpointId) {
      const nodeId = pendingRequests.get(message.id);
      if (nodeId) breakpointNodes.set(message.result.breakpointId, nodeId);
      pendingRequests.delete(message.id);
    }
    if (message.method === "Debugger.scriptParsed"
      && message.params?.scriptId && message.params.url) {
      const { scriptId, url } = message.params;
      if (armedScripts.has(scriptId)) return;
      armedScripts.add(scriptId);
      for (const node of functionNodes) {
        if (!scriptMatchesFile(url, node.range.file, pathMap)) continue;
        send("Debugger.setBreakpoint", {
          location: {
            scriptId,
            lineNumber: node.range.startLine - 1,
            columnNumber: 0,
          },
        }, node.id);
      }
    }
    if (message.method === "Debugger.paused") {
      for (const breakpointId of message.params?.hitBreakpoints ?? []) {
        const nodeId = breakpointNodes.get(breakpointId);
        if (nodeId) onNode(nodeId);
      }
      send("Debugger.resume");
    }
  };

  return {
    detach: () => {
      try {
        socket.close();
      } catch {
        // Already closed; detaching is best-effort.
      }
    },
  };
}

// Spawn mode: run the command with the inspector attached.
export function startLive(
  command: string,
  cwd: string,
  index: GraphIndex,
  onNode: OnNode,
  onState: OnState,
): LiveSession {
  const parts = command.split(/\s+/).filter(Boolean);
  const isNode = parts[0] === "node";
  const args = isNode
    ? ["--inspect=127.0.0.1:0", ...parts.slice(1)]
    : parts.slice(1);
  const child: ChildProcess = spawn(parts[0], args, { cwd, shell: !isNode });
  let session: { detach: () => void } | null = null;
  let stopped = false;

  child.stderr?.on("data", (chunk: Buffer) => {
    const match = chunk.toString().match(/ws:\/\/[^\s]+/);
    if (match && !session) {
      session = connectInspector(match[0], index, [], onNode,
        () => onState(true,
          "Live: Node inspector attached, breakpoints armed."),
        () => {});
    }
  });
  child.on("exit", (code) => {
    if (!stopped) onState(false, `Live app exited (code ${code ?? "?"}).`);
  });
  child.on("error", (error) =>
    onState(false, `Could not start live app: ${error.message}`));
  if (!isNode) {
    onState(true,
      "Live: command started without inspector; lighting unavailable.");
  }

  return {
    stop: () => {
      stopped = true;
      session?.detach();
      child.kill();
      onState(false, "Live stopped.");
    },
  };
}

export interface AttachOptions {
  attachUrl: string;
  pathMap?: Record<string, string> | string;
}

// Attach mode: connect to an existing Node inspector, for example a
// Docker container publishing 9229. Stop detaches only; the process
// keeps running.
export function startLiveAttach(
  options: AttachOptions,
  index: GraphIndex,
  onNode: OnNode,
  onState: OnState,
): LiveSession {
  let session: { detach: () => void } | null = null;
  let stopped = false;
  const pathMap = parsePathMap(options.pathMap);
  const target = parseAttachUrl(options.attachUrl);

  if (!target) {
    onState(false,
      `Live attach URL "${options.attachUrl}" is not an inspector address. ` +
      "Use something like http://127.0.0.1:9229 in the " +
      "codecelotGraph.liveAttachUrl setting.");
    return { stop: () => {} };
  }

  const connect = (wsUrl: string) => {
    if (stopped) return;
    session = connectInspector(wsUrl, index, pathMap, onNode,
      () => onState(true,
        `Live attach: connected to the Node process at ${target.httpBase}, ` +
        "breakpoints armed. Stop live detaches; the process keeps running."),
      () => {
        if (!stopped) {
          onState(false,
            "Live attach: inspector connection closed. " +
            "The process may have restarted; Start live to reattach.");
        }
      });
  };

  if (target.webSocketUrl) {
    connect(target.webSocketUrl);
  } else {
    void (async () => {
      let targets: Array<{ type?: string; webSocketDebuggerUrl?: string }>;
      try {
        const response = await fetch(`${target.httpBase}/json/list`, {
          signal: AbortSignal.timeout(3000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        targets = await response.json() as typeof targets;
      } catch (error) {
        if (!stopped) {
          onState(false, attachErrorNote(target.httpBase,
            error instanceof Error ? error.message : String(error)));
        }
        return;
      }
      const nodeTarget = targets.find((candidate) =>
        candidate.webSocketDebuggerUrl
        && (candidate.type === "node" || candidate.type === undefined))
        ?? targets.find((candidate) => candidate.webSocketDebuggerUrl);
      if (!nodeTarget?.webSocketDebuggerUrl) {
        if (!stopped) {
          onState(false, attachErrorNote(target.httpBase,
            "inspector answered but listed no debuggable Node target"));
        }
        return;
      }
      connect(rewriteWsHost(
        nodeTarget.webSocketDebuggerUrl, target.host, target.port));
    })();
  }

  return {
    stop: () => {
      stopped = true;
      session?.detach();
      session = null;
      onState(false, "Live detached. The process keeps running.");
    },
  };
}
