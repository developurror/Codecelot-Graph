// Live lighting for Node apps through the V8 inspector protocol (CDP).
// Two modes: spawn runs the user's command with --inspect; attach
// connects to an already-running Node process (for example in Docker
// with port 9229 published) and detaches without killing it.
// Breakpoints sit at indexed function bodies; hits light nodes and
// resume. Honest limits: Node only, breakpoints pause briefly,
// browser apps are not attached in this version, compiled JS line
// numbers may not match TypeScript source lines.

import { spawn, type ChildProcess } from "node:child_process";
import type { GraphIndex, GraphNode } from "../../shared/src/types.js";
import {
  attachErrorNote, inspectorListHasTarget, parseAttachUrl,
  parsePathMap, rewriteWsHost, scriptMatchesFile, spawnExitMessage,
} from "../../shared/src/liveAttach.ts";
import { appendNodeOptions } from "../../shared/src/liveRun.ts";

export interface LiveSession {
  stop: () => void;
}

type OnNode = (nodeId: string) => void;
type OnState = (running: boolean, note: string) => void;

const CONFIG = {
  // A function hit more than this many times inside the window is
  // hot: its breakpoint is removed for a cooldown so a tight loop
  // cannot freeze the target app one pause at a time.
  hotHitLimit: 20,
  hotWindowMillis: 1000,
  hotCooldownMillis: 5000,
  // Light events for one node are coalesced to at most this rate.
  lightCoalesceMillis: 100,
};

// Split a command line into arguments, honoring single and double
// quotes and backslash escapes: node "my app/server.js" --flag='a b'
export function parseCommand(command: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | undefined;
  let hasCurrent = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += command[++i];
      } else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasCurrent = true;
    } else if (ch === "\\" && i + 1 < command.length) {
      current += command[++i];
      hasCurrent = true;
    } else if (/\s/.test(ch)) {
      if (hasCurrent || current) {
        parts.push(current);
        current = "";
        hasCurrent = false;
      }
    } else {
      current += ch;
      hasCurrent = true;
    }
  }
  if (hasCurrent || current) parts.push(current);
  return parts;
}

interface ArmedBreakpoint {
  nodeId: string;
  scriptId: string;
  lineNumber: number;
  columnNumber: number;
  breakpointId?: string;
  hitTimes: number[];
  cooldownTimer?: ReturnType<typeof setTimeout>;
  // Resolved outside the node for now (lazy parsing can move it
  // once the function is first called); hits are verified against
  // the top call frame before lighting.
  suspect?: boolean;
}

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
  onNote: (note: string) => void,
): { detach: () => void } {
  const socket = new WebSocket(wsUrl);
  let nextId = 1;
  const breakpoints = new Map<string, ArmedBreakpoint>(); // breakpointId -> armed
  const pendingRequests = new Map<number, ArmedBreakpoint>();
  const armedScripts = new Set<string>();
  const functionNodes = index.nodes.filter(
    (node) => node.kind === "function" || node.kind === "method");
  const nodeById = new Map(functionNodes.map((node) => [node.id, node]));
  let droppedBreakpoints = 0;
  let closed = false;
  const lastLitAt = new Map<string, number>();

  const send = (method: string, params: Record<string, unknown> = {},
    armed?: ArmedBreakpoint) => {
    const id = nextId++;
    if (armed) pendingRequests.set(id, armed);
    try {
      socket.send(JSON.stringify({ id, method, params }));
    } catch {
      // Socket closing; the close handler reports state.
    }
  };

  const armBreakpoint = (armed: ArmedBreakpoint) => {
    send("Debugger.setBreakpoint", {
      location: {
        scriptId: armed.scriptId,
        lineNumber: armed.lineNumber,
        columnNumber: armed.columnNumber,
      },
    }, armed);
  };

  const lightNode = (nodeId: string) => {
    const now = Date.now();
    if (now - (lastLitAt.get(nodeId) ?? 0) < CONFIG.lightCoalesceMillis) return;
    lastLitAt.set(nodeId, now);
    onNode(nodeId);
  };

  // Hot function: remove its breakpoint for a cooldown, then re-arm.
  const coolDown = (armed: ArmedBreakpoint) => {
    if (armed.breakpointId) {
      send("Debugger.removeBreakpoint", { breakpointId: armed.breakpointId });
      breakpoints.delete(armed.breakpointId);
      armed.breakpointId = undefined;
    }
    armed.hitTimes = [];
    const node = nodeById.get(armed.nodeId);
    onNote(
      `Live: ${node?.name ?? armed.nodeId} is hot (over ` +
      `${CONFIG.hotHitLimit} hits/second); its breakpoint is paused ` +
      `for ${CONFIG.hotCooldownMillis / 1000}s so the app stays responsive.`);
    armed.cooldownTimer = setTimeout(() => {
      if (!closed) armBreakpoint(armed);
    }, CONFIG.hotCooldownMillis);
  };

  socket.onopen = () => {
    send("Debugger.enable");
    send("Runtime.enable");
    // In case the process waits for a debugger (spawn --inspect-brk
    // style, or attach to a paused container), let it run.
    send("Runtime.runIfWaitingForDebugger");
    onOpen();
  };
  socket.onclose = () => { closed = true; onClose(); };
  socket.onerror = () => { closed = true; onClose(); };
  socket.onmessage = (event) => {
    let message: {
      id?: number;
      result?: {
        breakpointId?: string;
        actualLocation?: { lineNumber?: number; columnNumber?: number };
      };
      method?: string;
      params?: {
        hitBreakpoints?: string[];
        scriptId?: string;
        url?: string;
        breakpointId?: string;
        location?: { lineNumber?: number };
        callFrames?: Array<{ location?: { lineNumber?: number } }>;
      };
    };
    try {
      message = JSON.parse(String(event.data)) as typeof message;
    } catch {
      return; // A malformed frame must not break the session.
    }
    try {
      if (message.id !== undefined && message.result?.breakpointId) {
        const armed = pendingRequests.get(message.id);
        pendingRequests.delete(message.id);
        if (armed) {
          const node = nodeById.get(armed.nodeId);
          const actualLine = message.result.actualLocation?.lineNumber;
          // V8 resolves a breakpoint to the nearest breakpointable
          // position, which can land in a neighbouring function
          // (the classic arrow-function false light). Outside the
          // node's own range, drop it and say so.
          armed.breakpointId = message.result.breakpointId;
          breakpoints.set(armed.breakpointId, armed);
          if (node && actualLine !== undefined
            && (actualLine < node.range.startLine - 1
              || actualLine > node.range.endLine - 1)) {
            // Keep it but verify hits: lazy parsing often resolves
            // an uncalled function to the next statement, then
            // re-resolves inside once the function is called. A hit
            // whose top frame is outside the node never lights.
            armed.suspect = true;
            droppedBreakpoints++;
            onNote(
              `Live: breakpoint for ${node.name} resolved outside its ` +
              "node for now (lazy parsing or compiled lines); hits " +
              "outside the node will not light it " +
              `(${droppedBreakpoints} suspect so far).`);
          }
        }
      }
      if (message.method === "Debugger.scriptParsed"
        && message.params?.scriptId && message.params.url) {
        const { scriptId, url } = message.params;
        if (armedScripts.has(scriptId)) return;
        armedScripts.add(scriptId);
        for (const node of functionNodes) {
          if (!scriptMatchesFile(url, node.range.file, pathMap)) continue;
          // Break at the body, not the declaration line: column 0
          // of "const f = () => {" resolves to module load or the
          // previous function, never to f itself.
          armBreakpoint({
            nodeId: node.id,
            scriptId,
            lineNumber: (node.range.bodyStartLine ?? node.range.startLine) - 1,
            columnNumber: node.range.bodyStartColumn
              ?? node.range.startColumn ?? 0,
            hitTimes: [],
          });
        }
      }
      if (message.method === "Debugger.breakpointResolved"
        && message.params?.breakpointId) {
        const armed = breakpoints.get(message.params.breakpointId);
        const node = armed ? nodeById.get(armed.nodeId) : undefined;
        const line = message.params.location?.lineNumber;
        if (armed && node && line !== undefined) {
          armed.suspect = line < node.range.startLine - 1
            || line > node.range.endLine - 1;
        }
      }
      if (message.method === "Debugger.paused") {
        // Resume first, whatever the lighting callback does: a
        // throw in our code must never leave the target frozen.
        send("Debugger.resume");
        const now = Date.now();
        const frameLine =
          message.params?.callFrames?.[0]?.location?.lineNumber;
        for (const breakpointId of message.params?.hitBreakpoints ?? []) {
          const armed = breakpoints.get(breakpointId);
          if (!armed) continue;
          if (armed.suspect && frameLine !== undefined) {
            const node = nodeById.get(armed.nodeId);
            if (node && (frameLine < node.range.startLine - 1
              || frameLine > node.range.endLine - 1)) {
              // False neighbour hit: drop the breakpoint so it
              // stops pausing the app for the wrong node.
              send("Debugger.removeBreakpoint", { breakpointId });
              breakpoints.delete(breakpointId);
              continue;
            }
            armed.suspect = false;
          }
          armed.hitTimes = armed.hitTimes
            .filter((at) => now - at < CONFIG.hotWindowMillis);
          armed.hitTimes.push(now);
          lightNode(armed.nodeId);
          if (armed.hitTimes.length > CONFIG.hotHitLimit) coolDown(armed);
        }
      }
    } catch {
      // Lighting failures stay inside the session; if the target
      // is paused, make sure it resumes.
      try {
        send("Debugger.resume");
      } catch {
        // Socket already gone.
      }
    }
  };

  return {
    detach: () => {
      closed = true;
      for (const armed of breakpoints.values()) {
        if (armed.cooldownTimer) clearTimeout(armed.cooldownTimer);
      }
      try {
        socket.close();
      } catch {
        // Already closed; detaching is best-effort.
      }
    },
  };
}

// Kill a spawned process and, on POSIX, its whole process group,
// so children the app started do not outlive the live session.
// SIGTERM first, then SIGKILL after a grace period for processes
// that ignore termination; Stop/reset must not leave a stuck app
// holding the inspector port.
function killTree(child: ChildProcess): void {
  const signalGroup = (signal: NodeJS.Signals): boolean => {
    if (!child.pid || process.platform === "win32") return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      return false;
    }
  };
  if (!signalGroup("SIGTERM")) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Already exited.
    }
  }
  // Escalate against the group even if the shell leader exited:
  // its children keep the process-group id and may be the ones
  // ignoring SIGTERM.
  const timer = setTimeout(() => {
    if (!signalGroup("SIGKILL")
      && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }, 2000);
  timer.unref?.();
}

export interface StartLiveOptions {
  // Inject the inspector through NODE_OPTIONS instead of rewriting
  // the command, so package scripts and watchers (tsx watch,
  // nodemon, vite) run exactly as written and restarts keep the
  // inspector. The session then polls 127.0.0.1:9229 and attaches.
  nodeOptionsInspect?: boolean;
  inspectPort?: number;
}

// Spawn mode: run the command with the inspector attached.
export function startLive(
  command: string,
  cwd: string,
  index: GraphIndex,
  onNode: OnNode,
  onState: OnState,
  options: StartLiveOptions = {},
): LiveSession {
  const parts = parseCommand(command);
  if (parts.length === 0) {
    onState(false,
      "Live command is empty. Set codecelotGraph.liveCommand to the " +
      "command that starts your app, for example \"node src/server.ts\".");
    return { stop: () => {} };
  }
  // Leading VAR=value assignments belong to the environment.
  const envAssignments: Record<string, string> = {};
  while (parts.length > 1 && /^[A-Za-z_][\w]*=/.test(parts[0])) {
    const [name, ...rest] = parts.shift()?.split("=") ?? [];
    if (name) envAssignments[name] = rest.join("=");
  }
  const isNode = parts[0] === "node" || parts[0].endsWith("/node");
  const inspectPort = options.inspectPort ?? 9229;
  const env: NodeJS.ProcessEnv = { ...process.env, ...envAssignments };
  if (options.nodeOptionsInspect) {
    env.NODE_OPTIONS = appendNodeOptions(
      envAssignments.NODE_OPTIONS ?? process.env.NODE_OPTIONS,
      `--inspect=127.0.0.1:${inspectPort}`);
  }
  // --inspect-brk pauses the app until the inspector connects and
  // breakpoints are armed, so one-shot scripts still light nodes
  // instead of finishing before the session attaches. Plain node
  // commands keep that; NODE_OPTIONS mode leaves the command alone.
  const args = isNode && !options.nodeOptionsInspect
    ? ["--inspect-brk=127.0.0.1:0", ...parts.slice(1)]
    : parts.slice(1);
  const child: ChildProcess = isNode && !options.nodeOptionsInspect
    ? spawn(parts[0], args, {
        cwd,
        detached: process.platform !== "win32",
        env,
      })
    : spawn(command, {
        cwd,
        shell: true,
        detached: process.platform !== "win32",
        env,
      });
  let session: { detach: () => void } | null = null;
  let stopped = false;
  let stderrHead = "";

  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    if (stderrHead.length < 4000) {
      stderrHead = (stderrHead + text).slice(0, 4000);
    }
    if (/Waiting for the debugger to disconnect/.test(text)) {
      // The spawned process ended while the inspector held it
      // open. Say what ran and how it ended, then let it go.
      if (!stopped) {
        stopped = true;
        session?.detach();
        killTree(child);
        onState(false, spawnExitMessage({
          command, code: child.exitCode,
          stderrLines: stderrHead.split("\n"),
          waitingForDebugger: true,
          inspectorAttached: session !== null,
        }));
      }
      return;
    }
    const match = text.match(/ws:\/\/[^\s]+/);
    if (match && !session && isNode) {
      session = connectInspector(match[0], index, [], onNode,
        () => onState(true,
          "Live: Node inspector attached, breakpoints armed."),
        () => {},
        (note) => onState(true, note));
    }
  });
  child.on("exit", (code) => {
    if (!stopped) {
      stopped = true;
      onState(false, spawnExitMessage({
        command, code,
        stderrLines: stderrHead.split("\n"),
        waitingForDebugger: false,
        inspectorAttached: session !== null,
      }));
    }
  });
  child.on("error", (error) => {
    if (!stopped) {
      stopped = true;
      onState(false,
        `Live spawn could not run "${command}": ${error.message}. ` +
        "Check codecelotGraph.liveCommand, or choose Attach if the " +
        "app already runs in Docker (publish 127.0.0.1:9229:9229, " +
        "Node with --inspect=0.0.0.0:9229).");
    }
  });
  if (options.nodeOptionsInspect) {
    // The command runs as written; poll the inspector it opens
    // through NODE_OPTIONS and attach when a target appears.
    onState(true,
      `Live: ran "${command}" with NODE_OPTIONS inspector on ` +
      `${inspectPort}; waiting for the app to answer...`);
    const deadline = Date.now() + 30000;
    const poll = async (): Promise<void> => {
      while (!stopped && !session && Date.now() < deadline) {
        try {
          const response = await fetch(
            `http://127.0.0.1:${inspectPort}/json/list`,
            { signal: AbortSignal.timeout(1000) });
          if (response.ok) {
            const targets = await response.json() as Array<{
              type?: string; webSocketDebuggerUrl?: string;
            }>;
            if (inspectorListHasTarget(targets)) {
              const target = targets.find((candidate) =>
                candidate.webSocketDebuggerUrl
                && (candidate.type === "node"
                  || candidate.type === undefined))
                ?? targets.find((c) => c.webSocketDebuggerUrl);
              if (target?.webSocketDebuggerUrl && !stopped) {
                session = connectInspector(
                  rewriteWsHost(target.webSocketDebuggerUrl,
                    "127.0.0.1", inspectPort),
                  index, [], onNode,
                  () => onState(true,
                    "Live: Node inspector attached, breakpoints armed."),
                  () => {},
                  (note) => onState(true, note));
                return;
              }
            }
          }
        } catch {
          // App not up yet; keep polling until the deadline.
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!stopped && !session) {
        onState(true,
          `Live: "${command}" is running but no inspector answered ` +
          `on ${inspectPort} within 30s. If the script is not a ` +
          "Node app (or sets its own NODE_OPTIONS without " +
          "--inspect), lighting stays off; Stop live ends it.");
      }
    };
    void poll();
  } else if (!isNode) {
    onState(true,
      "Live: command started without inspector; lighting unavailable. " +
      "Use a node command (or attach mode) for live lighting.");
  }

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      session?.detach();
      killTree(child);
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
      },
      (note) => onState(true, note));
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
      if (stopped) return;
      stopped = true;
      session?.detach();
      session = null;
      onState(false, "Live detached. The process keeps running.");
    },
  };
}
