// Live lighting for Node apps through the V8 inspector protocol (CDP).
// Two modes: spawn runs the user's command with --inspect; attach
// connects to an already-running Node process (for example in Docker
// with port 9229 published) and detaches without killing it.
// Breakpoints sit at indexed function bodies; hits light nodes and
// resume. Honest limits: Node only, breakpoints pause briefly,
// browser apps are not attached in this version, compiled JS line
// numbers may not match TypeScript source lines.

import { spawn, type ChildProcess } from "node:child_process";
import { connect } from "node:net";
import type { GraphIndex, GraphNode } from "../../shared/src/types.js";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  attachErrorNote, compiledScriptMatchesFile, findCompiledDefinition,
  inspectorListHasTarget, parseAttachUrl, parsePathMap, rewriteWsHost,
  scriptMatchesFile, scriptPathOf, spawnExitMessage,
} from "../../shared/src/liveAttach.ts";
import {
  decodeInlineSourceMap, decodeSourceMap, generatedPositionFor,
  sourceIndexForFile, type DecodedSourceMap,
} from "../../shared/src/sourceMap.ts";
import {
  resolveNodeOptionsInspect,
} from "../../shared/src/liveRun.ts";
import {
  clientArmableNodes, pickBrowserTarget, viteScriptMatchesFile,
} from "../../shared/src/browserLive.ts";
import { sanitizeTrackedValues } from "../../shared/src/timeline.ts";
import { redactSecrets } from "../../shared/src/redact.ts";

export interface LiveSession {
  stop: () => void;
}

// Tracked values captured at a hit: primitive frame locals,
// capped and redacted in shared timeline sanitization.
export type LiveHitValues = Record<string, string>;
type OnNode = (nodeId: string, values?: LiveHitValues) => void;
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
  // How the position was found: source lines, source map, or by
  // name in compiled text.
  via: "source" | "map" | "name";
  // Generated-line range for compiled arms, used to verify hits
  // instead of the TypeScript source range.
  generatedStartLine?: number;
  generatedEndLine?: number;
}

// Find .map files under the workspace (bounded walk, dependencies
// skipped) so compiled scripts can resolve source maps that live
// beside dist output on the host even when the container only
// serves the JS.
function collectMapFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || found.length > 2000) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, depth + 1);
      else if (entry.name.endsWith(".map")) found.push(path);
    }
  };
  walk(root, 0);
  return found;
}

// Shared CDP session: arm breakpoints as scripts load, light on hit.
// Scripts are matched to indexed files by path mapping, then suffix,
// so container paths (/app/server/src/db.ts) find workspace nodes
// (server/src/db.ts). Compiled scripts (server/dist/routes/feed.js)
// arm through source maps when available, else by definition name
// in the script text. The banner reports armed/total so a silent
// no-light session is diagnosable. Returns a detach function.
function connectInspector(
  wsUrl: string,
  index: GraphIndex,
  pathMap: Array<[string, string]>,
  onNode: OnNode,
  onOpen: () => void,
  onClose: () => void,
  onNote: (note: string) => void,
  workspaceRoot?: string,
  options: {
    frontendWebRoot?: string;
    // Only our own --inspect-brk spawn may be released this
    // way. On attach, runIfWaitingForDebugger would resume a
    // process someone else deliberately paused at startup.
    runIfWaitingForDebugger?: boolean;
  } = {},
): { detach: () => void } {
  const socket = new WebSocket(wsUrl);
  let nextId = 1;
  const breakpoints = new Map<string, ArmedBreakpoint>();
  const pendingRequests = new Map<number, ArmedBreakpoint>();
  const pendingCallbacks = new Map<
    number, (result: Record<string, unknown>) => void>();
  const armedScripts = new Set<string>();
  // Backend arms functions/methods/routes outside .vue files;
  // frontend arms client functions/methods (Vue SFC handlers,
  // store actions, api helpers) inside the web root.
  const armableNodes = options.frontendWebRoot !== undefined
    ? clientArmableNodes(index, options.frontendWebRoot)
    : index.nodes.filter(
      (node) => (node.kind === "function" || node.kind === "method"
        || node.kind === "route")
        && !node.range.file.endsWith(".vue"));
  const nodeById = new Map(armableNodes.map((node) => [node.id, node]));
  const armedNodeIds = new Set<string>();
  const viaCounts = { source: 0, map: 0, name: 0 };
  const unarmedReasons = new Map<string, string>();
  let droppedBreakpoints = 0;
  let closed = false;
  let handlingOurPause = false;
  // Our own --inspect-brk spawn starts paused before user
  // code; that first pause is ours to release. Later foreign
  // pauses are not.
  let initialPausePending = !!options.runIfWaitingForDebugger;
  let bannerTimer: ReturnType<typeof setTimeout> | undefined;
  let lastBanner = "";
  const lastLitAt = new Map<string, number>();
  let mapFiles: string[] | undefined;
  const decodedMaps = new Map<string, DecodedSourceMap | undefined>();

  const send = (method: string, params: Record<string, unknown> = {},
    armed?: ArmedBreakpoint,
    callback?: (result: Record<string, unknown>) => void) => {
    const id = nextId++;
    if (armed) pendingRequests.set(id, armed);
    if (callback) pendingCallbacks.set(id, callback);
    try {
      socket.send(JSON.stringify({ id, method, params }));
    } catch {
      // Socket closing; the close handler reports state.
    }
  };

  const scheduleBanner = () => {
    if (bannerTimer) clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => {
      if (closed) return;
      const unarmed = armableNodes.length - armedNodeIds.size;
      const reasons = new Map<string, number>();
      for (const node of armableNodes) {
        if (armedNodeIds.has(node.id)) continue;
        const reason = unarmedReasons.get(node.id)
          ?? "no matching script loaded yet";
        reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
      }
      const reasonText = [...reasons.entries()]
        .map(([reason, count]) => `${count} ${reason}`).join(", ");
      const banner =
        `Live: ${armedNodeIds.size}/${armableNodes.length} nodes armed ` +
        `(${viaCounts.source} source, ${viaCounts.map} source map, ` +
        `${viaCounts.name} by name` +
        (unarmed > 0 ? `; ${unarmed} unarmed: ${reasonText}` : "") +
        "). Use the app; hit nodes light in order.";
      if (banner !== lastBanner) {
        lastBanner = banner;
        onNote(banner);
      }
    }, 700);
  };

  const armBreakpoint = (armed: ArmedBreakpoint) => {
    if (!armedNodeIds.has(armed.nodeId)) {
      armedNodeIds.add(armed.nodeId);
      viaCounts[armed.via]++;
      unarmedReasons.delete(armed.nodeId);
      scheduleBanner();
    }
    send("Debugger.setBreakpoint", {
      location: {
        scriptId: armed.scriptId,
        lineNumber: armed.lineNumber,
        columnNumber: armed.columnNumber,
      },
    }, armed);
  };

  const lightNode = (nodeId: string, values?: LiveHitValues): boolean => {
    const now = Date.now();
    if (now - (lastLitAt.get(nodeId) ?? 0) < CONFIG.lightCoalesceMillis) {
      return false;
    }
    lastLitAt.set(nodeId, now);
    onNode(nodeId, values);
    return true;
  };
  const lastCaptureAt = new Map<string, number>();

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

  // Source map for a script: inline data URI first, then a .map
  // file in the workspace whose path aligns with the script path.
  const mapForScript = (
    scriptUrl: string,
    sourceMapUrl: string | undefined,
  ): DecodedSourceMap | undefined => {
    const inline = decodeInlineSourceMap(sourceMapUrl);
    if (inline) return inline;
    if (!workspaceRoot) return undefined;
    const scriptBase = scriptPathOf(scriptUrl).split("/").pop() ?? "";
    if (!scriptBase) return undefined;
    mapFiles ??= collectMapFiles(workspaceRoot);
    const candidates = mapFiles.filter(
      (path) => path.endsWith(`/${scriptBase}.map`)
        || path.endsWith(`\\${scriptBase}.map`));
    // Prefer the candidate whose folder tail aligns with the script.
    const scriptParts = scriptPathOf(scriptUrl).split("/").filter(Boolean);
    candidates.sort((a, b) => {
      const score = (path: string) => {
        const parts = path.split(/[\\/]/);
        let matched = 0;
        for (let i = 1; i <= Math.min(parts.length, scriptParts.length); i++) {
          if (parts[parts.length - i].replace(/\.map$/, "")
            === scriptParts[scriptParts.length - i]) matched++;
          else break;
        }
        return matched;
      };
      return score(b) - score(a);
    });
    for (const candidate of candidates) {
      if (!decodedMaps.has(candidate)) {
        try {
          decodedMaps.set(candidate, decodeSourceMap(
            JSON.parse(readFileSync(candidate, "utf8")) as unknown));
        } catch {
          decodedMaps.set(candidate, undefined);
        }
      }
      const map = decodedMaps.get(candidate);
      if (map) return map;
    }
    return undefined;
  };

  const armViaMap = (
    node: GraphNode, scriptId: string, map: DecodedSourceMap,
  ): boolean => {
    const sourceIndex = sourceIndexForFile(map, node.range.file);
    if (sourceIndex === undefined) return false;
    const bodyLine = (node.range.bodyStartLine ?? node.range.startLine) - 1;
    const position = generatedPositionFor(map, bodyLine, 3, sourceIndex);
    if (!position) {
      unarmedReasons.set(node.id, "source map has no mapping for the body");
      return false;
    }
    const span = Math.max(0, node.range.endLine - node.range.startLine);
    armBreakpoint({
      nodeId: node.id,
      scriptId,
      lineNumber: position.line,
      columnNumber: position.column,
      hitTimes: [],
      via: "map",
      generatedStartLine: position.line,
      generatedEndLine: position.line + span + 2,
    });
    return true;
  };

  const armCompiled = (
    scriptId: string,
    scriptUrl: string,
    sourceMapUrl: string | undefined,
    candidates: GraphNode[],
  ) => {
    const map = mapForScript(scriptUrl, sourceMapUrl);
    const remaining: GraphNode[] = [];
    for (const node of candidates) {
      if (armedNodeIds.has(node.id)) continue;
      if (map && armViaMap(node, scriptId, map)) continue;
      remaining.push(node);
    }
    if (!remaining.length) return;
    // Name fallback needs the script text once.
    send("Debugger.getScriptSource", { scriptId }, undefined, (result) => {
      const source = typeof result.scriptSource === "string"
        ? result.scriptSource : "";
      for (const node of remaining) {
        if (armedNodeIds.has(node.id)) continue;
        const found = source
          ? findCompiledDefinition(source, node.name) : undefined;
        if (!found) {
          unarmedReasons.set(node.id,
            "definition not found by name in compiled script");
          scheduleBanner();
          continue;
        }
        const span = Math.max(0, node.range.endLine - node.range.startLine);
        armBreakpoint({
          nodeId: node.id,
          scriptId,
          lineNumber: found.line,
          columnNumber: found.column,
          hitTimes: [],
          via: "name",
          generatedStartLine: found.line,
          generatedEndLine: found.line + span + 2,
        });
      }
    });
  };

  socket.onopen = () => {
    send("Debugger.enable");
    send("Runtime.enable");
    if (options.runIfWaitingForDebugger) {
      send("Runtime.runIfWaitingForDebugger");
    }
    onOpen();
    scheduleBanner();
  };
  socket.onclose = () => { closed = true; onClose(); };
  socket.onerror = () => { closed = true; onClose(); };
  socket.onmessage = (event) => {
    let message: {
      id?: number;
      error?: { message?: string };
      result?: Record<string, unknown> & {
        breakpointId?: string;
        actualLocation?: { lineNumber?: number; columnNumber?: number };
      };
      method?: string;
      params?: {
        hitBreakpoints?: string[];
        scriptId?: string;
        url?: string;
        sourceMapURL?: string;
        breakpointId?: string;
        location?: { lineNumber?: number };
        callFrames?: Array<{
          functionName?: string;
          location?: { lineNumber?: number };
          scopeChain?: Array<{
            type?: string;
            object?: { objectId?: string };
          }>;
        }>;
      };
    };
    try {
      message = JSON.parse(String(event.data)) as typeof message;
    } catch {
      return;
    }
    try {
      if (message.id !== undefined && message.error) {
        // A rejected setBreakpoint was never armed: uncount it
        // so the banner does not claim nodes that cannot light.
        const armed = pendingRequests.get(message.id);
        pendingRequests.delete(message.id);
        if (armed && armedNodeIds.has(armed.nodeId)
          && !armed.breakpointId) {
          armedNodeIds.delete(armed.nodeId);
          viaCounts[armed.via] = Math.max(0, viaCounts[armed.via] - 1);
          unarmedReasons.set(armed.nodeId,
            "breakpoint rejected by the inspector" +
            (message.error.message
              ? `: ${redactSecrets(message.error.message)}` : ""));
          scheduleBanner();
        }
        const callback = pendingCallbacks.get(message.id);
        if (callback) {
          pendingCallbacks.delete(message.id);
          callback({});
        }
      }
      if (message.id !== undefined && message.result) {
        const callback = pendingCallbacks.get(message.id);
        if (callback) {
          pendingCallbacks.delete(message.id);
          callback(message.result);
        }
      }
      if (message.id !== undefined && message.result?.breakpointId) {
        const armed = pendingRequests.get(message.id);
        pendingRequests.delete(message.id);
        if (armed) {
          const node = nodeById.get(armed.nodeId);
          const actualLine = message.result.actualLocation?.lineNumber;
          armed.breakpointId = message.result.breakpointId;
          breakpoints.set(armed.breakpointId, armed);
          const rangeStart = armed.generatedStartLine
            ?? (node ? node.range.startLine - 1 : undefined);
          const rangeEnd = armed.generatedEndLine
            ?? (node ? node.range.endLine - 1 : undefined);
          if (node && actualLine !== undefined
            && rangeStart !== undefined && rangeEnd !== undefined
            && (actualLine < rangeStart || actualLine > rangeEnd)) {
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
        const { scriptId, url, sourceMapURL } = message.params;
        if (armedScripts.has(scriptId)) return;
        armedScripts.add(scriptId);
        const exact: GraphNode[] = [];
        const compiled: GraphNode[] = [];
        for (const node of armableNodes) {
          if (armedNodeIds.has(node.id)) continue;
          if (options.frontendWebRoot !== undefined) {
            // Served modules are transformed (SFC script blocks,
            // esbuild output): arm through the inline source map
            // first, definition name as fallback, never raw
            // source lines against compiled text.
            if (viteScriptMatchesFile(url, node.range.file)) {
              compiled.push(node);
            }
          } else if (scriptMatchesFile(url, node.range.file, pathMap)) {
            exact.push(node);
          } else if (compiledScriptMatchesFile(url, node.range.file, pathMap)) {
            compiled.push(node);
          }
        }
        for (const node of exact) {
          armBreakpoint({
            nodeId: node.id,
            scriptId,
            lineNumber: (node.range.bodyStartLine ?? node.range.startLine) - 1,
            columnNumber: node.range.bodyStartColumn
              ?? node.range.startColumn ?? 0,
            hitTimes: [],
            via: "source",
          });
        }
        if (compiled.length) {
          armCompiled(scriptId, url, sourceMapURL, compiled);
        } else if (!exact.length) {
          // Flattened build output (dist/feed.js for
          // server/src/routes/feed.ts) matches no path; a source
          // map naming the source file still identifies its nodes.
          const map = mapForScript(url, sourceMapURL);
          if (map) {
            const byMap = armableNodes.filter((node) =>
              !armedNodeIds.has(node.id)
              && sourceIndexForFile(map, node.range.file) !== undefined);
            for (const node of byMap) armViaMap(node, scriptId, map);
          }
        }
        scheduleBanner();
      }
      if (message.method === "Debugger.breakpointResolved"
        && message.params?.breakpointId) {
        const armed = breakpoints.get(message.params.breakpointId);
        const node = armed ? nodeById.get(armed.nodeId) : undefined;
        const line = message.params.location?.lineNumber;
        if (armed && node && line !== undefined) {
          const rangeStart = armed.generatedStartLine
            ?? node.range.startLine - 1;
          const rangeEnd = armed.generatedEndLine
            ?? node.range.endLine - 1;
          armed.suspect = line < rangeStart || line > rangeEnd;
        }
      }
      if (message.method === "Debugger.paused") {
        // Only pauses from our own breakpoints are ours to
        // resume. A foreign pause (the user's breakpoint,
        // debugger statement, exception, another client) stays
        // paused exactly as its owner left it.
        const hitIds = message.params?.hitBreakpoints ?? [];
        // Resume only when every hit breakpoint is ours: a
        // pause that also hit someone else's breakpoint (even
        // at the same location) belongs to them.
        if (!hitIds.length
          || hitIds.some((id) => !breakpoints.has(id))) {
          if (initialPausePending) {
            initialPausePending = false;
            send("Debugger.resume");
          }
          return;
        }
        initialPausePending = false;
        handlingOurPause = true;
        const now = Date.now();
        const frame = message.params?.callFrames?.[0];
        const frameLine = frame?.location?.lineNumber;
        const validHits: ArmedBreakpoint[] = [];
        for (const breakpointId of hitIds) {
          const armed = breakpoints.get(breakpointId);
          if (!armed) continue;
          const node = nodeById.get(armed.nodeId);
          // Name-armed breakpoints verify the frame really is the
          // named function; anonymous frames (route handlers,
          // arrows) pass on position alone.
          if (armed.via === "name" && node && node.kind !== "route"
            && frame?.functionName
            && frame.functionName !== node.name) {
            send("Debugger.removeBreakpoint", { breakpointId });
            breakpoints.delete(breakpointId);
            armedNodeIds.delete(armed.nodeId);
            viaCounts.name = Math.max(0, viaCounts.name - 1);
            unarmedReasons.set(armed.nodeId,
              "name match hit a different function");
            scheduleBanner();
            continue;
          }
          if (armed.suspect && frameLine !== undefined && node) {
            const rangeStart = armed.generatedStartLine
              ?? node.range.startLine - 1;
            const rangeEnd = armed.generatedEndLine
              ?? node.range.endLine - 1;
            if (frameLine < rangeStart || frameLine > rangeEnd) {
              send("Debugger.removeBreakpoint", { breakpointId });
              breakpoints.delete(breakpointId);
              continue;
            }
            armed.suspect = false;
          }
          armed.hitTimes = armed.hitTimes
            .filter((at) => now - at < CONFIG.hotWindowMillis);
          armed.hitTimes.push(now);
          validHits.push(armed);
        }
        const finishHits = (values?: LiveHitValues) => {
          for (const armed of validHits) {
            lightNode(armed.nodeId, values);
            if (armed.hitTimes.length > CONFIG.hotHitLimit) coolDown(armed);
          }
        };
        // Capture primitive locals from the top frame for the
        // timeline, at most a few times a second per node so a hot
        // function is not held paused on every hit. Resume happens
        // after capture, or on a short deadline, whichever first.
        const captureNode = validHits[0]?.nodeId;
        const localScope = frame?.scopeChain?.find(
          (scope) => scope.type === "local" && scope.object?.objectId);
        const captureDue = captureNode !== undefined
          && now - (lastCaptureAt.get(captureNode) ?? 0) >= 250;
        if (localScope?.object?.objectId && captureDue && !closed) {
          lastCaptureAt.set(captureNode, now);
          let resumed = false;
          const resume = (values?: LiveHitValues) => {
            if (resumed) return;
            resumed = true;
            send("Debugger.resume");
            finishHits(values);
          };
          const deadline = setTimeout(() => resume(undefined), 150);
          send("Runtime.getProperties", {
            objectId: localScope.object.objectId,
            ownProperties: true,
            generatePreview: false,
          }, undefined, (result) => {
            clearTimeout(deadline);
            const raw: Record<string, unknown> = {};
            const properties = Array.isArray(result.result)
              ? result.result as Array<{
                name?: string;
                value?: { type?: string; value?: unknown; description?: string };
              }>
              : [];
            for (const property of properties) {
              if (!property.name || !property.value) continue;
              const { type, value, description } = property.value;
              if (type === "string" || type === "number"
                || type === "boolean") {
                raw[property.name] = value;
              } else if (type === "undefined") {
                raw[property.name] = "undefined";
              } else if (description && type !== "function") {
                raw[property.name] = description;
              }
            }
            resume(sanitizeTrackedValues(raw));
          });
        } else {
          send("Debugger.resume");
          finishHits(undefined);
        }
        handlingOurPause = false;
      }
    } catch {
      // Resume only a pause we own; an error while handling a
      // foreign pause or another event must not release it.
      if (handlingOurPause) {
        handlingOurPause = false;
        try {
          send("Debugger.resume");
        } catch {
          // Socket already gone.
        }
      }
    }
  };

  return {
    detach: () => {
      closed = true;
      if (bannerTimer) clearTimeout(bannerTimer);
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
  // Spawn this argv directly, no shell: package scripts pass
  // ["npm", "run", scriptName] so a script name containing
  // shell syntax is one argument, never shell code.
  argv?: string[];
  // Inject the inspector through NODE_OPTIONS instead of rewriting
  // the command, so package scripts and watchers (tsx watch,
  // nodemon, vite) run exactly as written and restarts keep the
  // inspector. The session then polls 127.0.0.1:9229 and attaches.
  nodeOptionsInspect?: boolean;
  inspectPort?: number;
}

// True when something already listens on host:port. Used
// before spawning with NODE_OPTIONS: an inspector answering
// there before our process exists belongs to someone else,
// and polling must never attach to that foreign process.
function inspectorPortOccupied(
  host: string, port: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (occupied: boolean) => {
      socket.destroy();
      resolve(occupied);
    };
    socket.setTimeout(400, () => done(false));
    socket.on("connect", () => done(true));
    socket.on("error", () => done(false));
  });
}

// True when pid is the spawned child or one of its
// descendants (npm run spawns the real Node app below it),
// read from /proc where available. Undefined when the
// platform cannot answer; the port precheck is the guard
// there.
function isSpawnedDescendant(
  pid: number, childPid: number | undefined,
): boolean | undefined {
  if (!childPid) return undefined;
  if (pid === childPid) return true;
  let current = pid;
  for (let depth = 0; depth < 32; depth++) {
    let status: string;
    try {
      status = readFileSync(`/proc/${current}/status`, "utf8");
    } catch {
      return undefined;
    }
    const parent = Number(status.match(/^PPid:\s*(\d+)$/m)?.[1]);
    if (!parent || parent === current) return false;
    if (parent === childPid) return true;
    current = parent;
  }
  return false;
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
  const reportState = onState;
  onState = (running, note) => reportState(running, redactSecrets(note));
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
  const requestedPort = options.inspectPort ?? 9229;
  const env: NodeJS.ProcessEnv = { ...process.env, ...envAssignments };
  // Existing NODE_OPTIONS inspect flags win: their port is the
  // attach target, --inspect-brk/-wait pauses are ours to
  // release, and a --require ./--inspect-hook value is not an
  // inspect flag at all.
  const resolvedInspect = options.nodeOptionsInspect
    ? resolveNodeOptionsInspect(
      envAssignments.NODE_OPTIONS ?? process.env.NODE_OPTIONS,
      requestedPort)
    : undefined;
  if (resolvedInspect) env.NODE_OPTIONS = resolvedInspect.nodeOptions;
  const inspectPort = resolvedInspect?.port ?? requestedPort;
  const inspectHost = resolvedInspect
    && !["0.0.0.0", "::", "*"].includes(resolvedInspect.host)
    ? resolvedInspect.host : "127.0.0.1";
  const breakAtStart = resolvedInspect?.breakAtStart ?? false;
  // --inspect-brk pauses the app until the inspector connects and
  // breakpoints are armed, so one-shot scripts still light nodes
  // instead of finishing before the session attaches. Plain node
  // commands keep that; NODE_OPTIONS mode leaves the command alone.
  const args = isNode && !options.nodeOptionsInspect
    ? ["--inspect-brk=127.0.0.1:0", ...parts.slice(1)]
    : parts.slice(1);

  let child: ChildProcess | undefined;
  let session: { detach: () => void } | null = null;
  let stopped = false;
  let stderrHead = "";
  // Inspector ids our own child's stderr announced. A poll
  // target with a different id is a foreign process.
  const ownInspectorIds = new Set<string>();

  const connectOwnInspector = (wsUrl: string) => {
    if (session || stopped) return;
    session = connectInspector(wsUrl, index, [], onNode,
      () => onState(true,
        "Live: Node inspector attached, breakpoints armed."),
      () => {},
      (note) => onState(true, note), cwd,
      // This socket came from our own spawn, so an
      // --inspect-brk/-wait initial pause is ours to release.
      // Plain --inspect keeps foreign pauses foreign.
      { runIfWaitingForDebugger:
          breakAtStart || (isNode && !options.nodeOptionsInspect) });
  };

  const begin = () => {
    if (stopped) return;
    child = options.argv?.length
      ? spawn(options.argv[0], options.argv.slice(1), {
          cwd,
          detached: process.platform !== "win32",
          env,
        })
      : isNode && !options.nodeOptionsInspect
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
    const spawned = child;
    spawned.stderr?.on("data", (chunk: Buffer) => {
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
          killTree(spawned);
          onState(false, spawnExitMessage({
            command, code: spawned.exitCode,
            stderrLines: stderrHead.split("\n"),
            waitingForDebugger: true,
            inspectorAttached: session !== null,
          }));
        }
        return;
      }
      const match = text.match(/ws:\/\/[^\s]+/);
      if (match) {
        try {
          ownInspectorIds.add(new URL(match[0]).pathname.slice(1));
        } catch { /* banner shape only */ }
        if (isNode || options.nodeOptionsInspect) {
          // Our child's own banner names its inspector exactly,
          // custom/random port included.
          let wsUrl = match[0];
          try {
            const parsed = new URL(match[0]);
            wsUrl = rewriteWsHost(match[0], inspectHost,
              Number(parsed.port) || inspectPort);
          } catch { /* keep the banner url */ }
          connectOwnInspector(wsUrl);
        }
      }
    });
    spawned.on("exit", (code) => {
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
    spawned.on("error", (error) => {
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
      // through NODE_OPTIONS and attach when our target appears.
      onState(true,
        `Live: ran "${command}" with NODE_OPTIONS inspector on ` +
        `${inspectPort}; waiting for the app to answer...`);
      const deadline = Date.now() + 30000;
      const poll = async (): Promise<void> => {
        while (!stopped && !session && Date.now() < deadline) {
          // A random port (0) is only named by the stderr
          // banner, which connects directly above.
          if (inspectPort > 0) {
            try {
              const response = await fetch(
                `http://${inspectHost}:${inspectPort}/json/list`,
                { signal: AbortSignal.timeout(1000) });
              if (response.ok) {
                const payload: unknown = await response.json();
                const targets = (Array.isArray(payload) ? payload : [])
                  .filter((target): target is {
                    id?: string;
                    title?: string;
                    type?: string;
                    webSocketDebuggerUrl?: string;
                  } => target !== null && typeof target === "object");
                if (inspectorListHasTarget(targets)) {
                  const target = targets.find((candidate) =>
                    candidate.webSocketDebuggerUrl
                    && (candidate.type === "node"
                      || candidate.type === undefined))
                    ?? targets.find((c) => c.webSocketDebuggerUrl);
                  if (target?.webSocketDebuggerUrl && !stopped) {
                    // Identity: the banner id when we have one,
                    // else the target pid (node[pid] title)
                    // must be our child or its descendant.
                    const bannerKnown = ownInspectorIds.size > 0;
                    const bannerMatches = target.id !== undefined
                      && ownInspectorIds.has(target.id);
                    const pid = Number(
                      target.title?.match(/\[(\d+)\]/)?.[1]);
                    const descendant = pid
                      ? isSpawnedDescendant(pid, spawned.pid)
                      : undefined;
                    const foreign = (bannerKnown && !bannerMatches)
                      || descendant === false;
                    if (!foreign) {
                      session = connectInspector(
                        rewriteWsHost(target.webSocketDebuggerUrl,
                          inspectHost, inspectPort),
                        index, [], onNode,
                        () => onState(true,
                          "Live: Node inspector attached, " +
                          "breakpoints armed."),
                        () => {},
                        (note) => onState(true, note), cwd,
                        { runIfWaitingForDebugger: breakAtStart });
                      return;
                    }
                  }
                }
              }
            } catch {
              // App not up yet; keep polling until the deadline.
            }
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
  };

  if (options.nodeOptionsInspect && inspectPort > 0) {
    // Port precheck: never spawn into a port a foreign
    // inspector already holds, and never attach to it.
    void (async () => {
      if (await inspectorPortOccupied(inspectHost, inspectPort)) {
        if (!stopped) {
          stopped = true;
          onState(false,
            `Live: port ${inspectPort} is already in use, so ` +
            "the inspector cannot bind there and nothing was " +
            "started. Stop whatever holds it, or choose Attach " +
            "if that is your app already running.");
        }
        return;
      }
      begin();
    })();
  } else {
    begin();
  }

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      session?.detach();
      if (child) killTree(child);
      onState(false, "Live stopped.");
    },
  };
}

export interface AttachOptions {
  attachUrl: string;
  pathMap?: Record<string, string> | string;
  // Workspace root, used to find dist .map files for compiled
  // scripts whose source maps are not inline.
  workspaceRoot?: string;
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
  const reportState = onState;
  onState = (running, note) => reportState(running, redactSecrets(note));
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
      (note) => onState(true, note), options.workspaceRoot);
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
        const payload: unknown = await response.json();
        targets = (Array.isArray(payload) ? payload : [])
          .filter((target): target is typeof targets[number] =>
            target !== null && typeof target === "object");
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

export interface BrowserAttachOptions {
  // Chrome remote debugging address, e.g. http://127.0.0.1:9222.
  cdpUrl: string;
  // App URL used to pick the right page target.
  appUrl: string;
  // Workspace-relative web root ("" for root) scoping client nodes.
  webRoot: string;
  workspaceRoot?: string;
}

// Frontend CDP fallback: attach directly to a Chrome/Chromium
// page started with --remote-debugging-port. The preferred path
// is the VS Code debugger (js-debug owns source maps, stepping,
// variables); this exists for forks without a working chrome
// debug type and for browsers already running. Stop detaches;
// the page keeps running.
export function startLiveBrowserAttach(
  options: BrowserAttachOptions,
  index: GraphIndex,
  onNode: OnNode,
  onState: OnState,
): LiveSession {
  const reportState = onState;
  onState = (running, note) => reportState(running, redactSecrets(note));
  let session: { detach: () => void } | null = null;
  let stopped = false;
  const target = parseAttachUrl(options.cdpUrl);
  if (!target) {
    onState(false,
      `Browser CDP URL "${options.cdpUrl}" is not a debugging address. ` +
      "Use something like http://127.0.0.1:9222 in the " +
      "codecelotGraph.liveBrowserCdpUrl setting.");
    return { stop: () => {} };
  }
  const instructions =
    "Start a Chromium-family browser (Chrome/Edge/Opera/Brave/" +
    "Chromium; Firefox cannot use CDP) with " +
    "--remote-debugging-port=9222 " +
    "(a separate profile avoids clashing with your main browser: " +
    "--user-data-dir=/tmp/codecelot-chrome), open " +
    `${options.appUrl} there, then Start live and choose ` +
    "Browser CDP attach again. Or use Browser (frontend) with " +
    "your configured browser, which launches through the VS " +
    "Code debugger and needs no flags.";
  void (async () => {
    let targets: unknown;
    try {
      const response = await fetch(`${target.httpBase}/json/list`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      targets = await response.json() as unknown;
    } catch (error) {
      if (!stopped) {
        onState(false,
          `Live browser CDP could not reach a Chromium browser at ${target.httpBase} ` +
          `(${error instanceof Error ? error.message : String(error)}). ` +
          instructions);
      }
      return;
    }
    const page = pickBrowserTarget(targets, options.appUrl);
    if (!page) {
      if (!stopped) {
        onState(false,
          `Live browser CDP: the browser answered at ${target.httpBase} but ` +
          "listed no page target. " + instructions);
      }
      return;
    }
    if (stopped) return;
    session = connectInspector(
      rewriteWsHost(page.webSocketDebuggerUrl, target.host, target.port),
      index, [], onNode,
      () => onState(true,
        `Live browser: attached to ${page.url || options.appUrl} ` +
        "over CDP, client breakpoints arming. Click around the " +
        "app; hit nodes light. Stop live detaches; the page " +
        "keeps running."),
      () => {
        if (!stopped) {
          onState(false,
            "Live browser: CDP connection closed (page or browser " +
            "closed?). Start live to reattach.");
        }
      },
      (note) => onState(true, note), options.workspaceRoot,
      { frontendWebRoot: options.webRoot });
  })();
  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      session?.detach();
      session = null;
      onState(false, "Live browser detached. The page keeps running.");
    },
  };
}
