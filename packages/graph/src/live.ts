// Live lighting for Node apps through the V8 inspector protocol (CDP).
// Spawns the user's command with --inspect, sets a breakpoint at each
// indexed function, lights the node when hit, and resumes right away.
// Honest limits: Node only, breakpoints pause briefly, browser apps and
// other runtimes are not attached in this version.

import { spawn, type ChildProcess } from "node:child_process";
import type { GraphIndex } from "../../shared/src/types.js";

export interface LiveSession {
  stop: () => void;
}

// Start a live session. onNode fires in hit order; onState reports status.
export function startLive(
  command: string,
  cwd: string,
  index: GraphIndex,
  onNode: (nodeId: string) => void,
  onState: (running: boolean, note: string) => void,
): LiveSession {
  const parts = command.split(/\s+/).filter(Boolean);
  const isNode = parts[0] === "node";
  const args = isNode
    ? ["--inspect=127.0.0.1:0", ...parts.slice(1)]
    : parts.slice(1);
  const child: ChildProcess = spawn(parts[0], args, { cwd, shell: !isNode });
  let socket: WebSocket | null = null;
  let stopped = false;
  let nextId = 1;
  const breakpointNodes = new Map<string, string>();

  const send = (method: string, params: Record<string, unknown> = {}) => {
    socket?.send(JSON.stringify({ id: nextId++, method, params }));
  };

  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    const match = text.match(/ws:\/\/[^\s]+/);
    if (match && !socket) connect(match[0]);
  });
  child.on("exit", (code) => {
    if (!stopped) onState(false, `Live app exited (code ${code ?? "?"}).`);
  });
  child.on("error", (error) => onState(false, `Could not start live app: ${error.message}`));

  // Connect to the inspector and arm breakpoints at indexed functions.
  function connect(url: string): void {
    socket = new WebSocket(url);
    socket.onopen = () => {
      send("Debugger.enable");
      send("Runtime.enable");
      for (const node of index.nodes) {
        if (node.kind === "external") continue;
        send("Debugger.setBreakpointByUrl", {
          lineNumber: node.range.startLine - 1,
          urlRegex: escapeRegex(node.range.file.split("/").pop() ?? node.range.file),
        });
      }
      send("Runtime.runIfWaitingForDebugger");
      onState(true, isNode
        ? "Live: Node inspector attached, breakpoints armed."
        : "Live: command started without inspector; lighting unavailable.");
    };
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number;
        result?: { breakpointId?: string };
        method?: string;
        params?: { hitBreakpoints?: string[] };
      };
      if (message.method === "Debugger.paused") {
        for (const breakpointId of message.params?.hitBreakpoints ?? []) {
          const nodeId = breakpointNodes.get(breakpointId);
          if (nodeId) onNode(nodeId);
        }
        send("Debugger.resume");
      }
    };
    // Map breakpoint ids back to nodes in request order.
    const pendingNodes = index.nodes.filter((node) => node.kind !== "external");
    let answered = 0;
    const originalOnMessage = socket.onmessage;
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as {
        result?: { breakpointId?: string };
      };
      if (message.result?.breakpointId && answered < pendingNodes.length) {
        breakpointNodes.set(message.result.breakpointId, pendingNodes[answered].id);
        answered++;
      }
      originalOnMessage?.call(socket as WebSocket, event);
    };
  }

  return {
    stop: () => {
      stopped = true;
      socket?.close();
      child.kill();
      onState(false, "Live stopped.");
    },
  };
}

// Escape a file name for use inside a regular expression.
function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
