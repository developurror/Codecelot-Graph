// Codecelot Graph webview: header, scope bar, graph canvas, probe
// panel, footer. Talks to the extension host with postMessage; demo
// data outside VS Code.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DiffState,
  GraphIndex,
  GraphMode,
  GraphSettings,
  HostMessage,
  NodeRunResult,
  ProbeResult,
  WebviewDiagnostics,
  SavedLayouts,
} from "../../../shared/src/types";
import {
  breadcrumbs, buildScopeView, scopeKey,
  type DisplayNode, type Scope,
} from "../../../shared/src/scope";
import { NodeCard } from "./components/NodeCard";
import { SidePanel } from "./components/SidePanel";
import { TimelineBar } from "./components/TimelineBar";
import { memberDiffSummary } from "../../../shared/src/diff";
import { scmSummaryText } from "../../../shared/src/surfaces";
import type { NodeDiagnostics, ScmSummary } from "../../../shared/src/types";
import {
  appendTimelineEvent, clampScrubIndex, crossBoundarySource,
  filterTimeline,
  sanitizeTrackedValues, trackedValuesAt, type TimelineEvent,
} from "../../../shared/src/timeline";
import { SettingsPanel } from "./components/SettingsPanel";
import { DEFAULT_SETTINGS } from "../../../shared/src/settings";
import type { MockEditorSync } from "./components/ProbePanel";
import { demoBudgets, demoDiff, demoIndex, demoProbeResult } from "./demo";
import {
  GRID_SIZE, NODE_HEIGHT, callOrder, cardWidthFor, chainOf,
  layoutHierarchy, snapToGrid, wirePath,
} from "./layout";
import {
  enqueueLitEntries, litDisplayState, litNodeIdSet, liveSideStatus,
  liveVisualReset, pruneLitEntries, type LitEntry,
} from "../../../shared/src/liveSessions";
import {
  searchIndex, type SearchResult,
} from "../../../shared/src/search";
import { clampHighlightDurationMs } from "../../../shared/src/settings";
import { getVsCodeApi, postToHost } from "./vscode";

// One colour per tab, from the standalone Codecelot tab palette:
// icon and title carry it, the active tab fills with it.
const MODES: { id: GraphMode; label: string; icon: string; color: string }[] = [
  { id: "edition", label: "Edition", icon: "codicon-edit", color: "#82b4e0" },
  { id: "debug", label: "Debug", icon: "codicon-debug-alt", color: "#e06c6c" },
  { id: "performance", label: "Performance", icon: "codicon-pulse", color: "#e0a83e" },
  { id: "diff", label: "Diff", icon: "codicon-diff", color: "#8b7cf6" },
];

const MIN_ZOOM = 0.15;
const MAX_ZOOM = 2;
const DRAG_THRESHOLD = 4; // px before a press becomes a node drag

type Positions = Record<string, { x: number; y: number }>;

export default function App() {
  const isDemo = getVsCodeApi() === null;
  const [index, setIndex] = useState<GraphIndex | null>(isDemo ? demoIndex : null);
  const [budgets, setBudgets] = useState<Record<string, number>>(isDemo ? demoBudgets : {});
  const [layouts, setLayouts] = useState<SavedLayouts>({});
  const [scope, setScope] = useState<Scope>({ level: "app" });
  const [mode, setMode] = useState<GraphMode>("edition");
  // Settings is a tab on the same hierarchy as the graph modes;
  // it replaces the canvas, the mode underneath stays selected.
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<GraphSettings>(DEFAULT_SETTINGS);
  const settingsRef = useRef(settings);
  useEffect(() => { settingsRef.current = settings; }, [settings]);
  const highlightMillis = clampHighlightDurationMs(
    settings.highlightDurationMs);
  const [search, setSearch] = useState("");
  // Global search: whole-project jump-to, beside the filter.
  const [globalQuery, setGlobalQuery] = useState("");
  const [globalOpen, setGlobalOpen] = useState(false);
  const [globalActive, setGlobalActive] = useState(0);
  const [hideFiltered, setHideFiltered] = useState(true);
  const [gridOn, setGridOn] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedDisplayId, setSelectedDisplayId] = useState<string | null>(null);
  // Live hits per node this session, for route/performance panels.
  const [liveHits, setLiveHits] = useState<Record<string, number>>({});
  const [breakpointCounts, setBreakpointCounts] =
    useState<Record<string, number>>({});
  const [diagnosticCounts, setDiagnosticCounts] =
    useState<Record<string, NodeDiagnostics>>({});
  const [scmSummary, setScmSummary] = useState<ScmSummary | undefined>(
    undefined);
  const [semantic, setSemantic] = useState<Record<string, {
    calls: { name: string; nodeId?: string; detail: string }[];
    note?: string;
  }>>({});
  // Debug timeline: recorded hits, scrub position (null follows
  // live), replay, and the shift-click multi-selection filtering it.
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [timelineDropped, setTimelineDropped] = useState(0);
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);
  const [replaying, setReplaying] = useState(false);
  const [multiSelected, setMultiSelected] = useState<ReadonlySet<string>>(
    new Set());
  const timelineSeq = useRef(0);
  const indexRef = useRef<GraphIndex | null>(null);
  useEffect(() => { indexRef.current = index; }, [index]);
  const scrubRef = useRef<number | null>(null);
  useEffect(() => { scrubRef.current = scrubIndex; }, [scrubIndex]);
  const recordTimeline = useCallback((
    nodeId: string, kind: TimelineEvent["kind"],
    values?: Record<string, string>, error?: boolean, label?: string,
    side?: TimelineEvent["side"],
  ) => {
    timelineSeq.current += 1;
    const event: TimelineEvent = {
      id: timelineSeq.current, nodeId, atMillis: Date.now(), kind,
      values: sanitizeTrackedValues(values), error, label, side,
    };
    setTimeline((old) => {
      const appended = appendTimelineEvent(old, event);
      if (appended.dropped) {
        setTimelineDropped((count) => count + appended.dropped);
      }
      return appended.events;
    });
  }, []);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [probeResult, setProbeResult] = useState<ProbeResult | undefined>(undefined);
  const [diffState, setDiffState] = useState<DiffState | undefined>(
    isDemo ? demoDiff : undefined);
  const [liveRunning, setLiveRunning] = useState(false);
  const [liveSessions, setLiveSessions] = useState<
    Record<"backend" | "frontend",
    { running: boolean; failed?: boolean; note: string }>
  >({
    backend: { running: false, note: "" },
    frontend: { running: false, note: "" },
  });
  // Last frontend hit, for cross-boundary wire pulses.
  const lastFrontendHit = useRef<{ nodeId: string; at: number } | null>(null);
  const [crossWire, setCrossWire] = useState<string | null>(null);
  // Feedback toast: latest message only, never a stack. Info
  // auto-expires; errors stay until dismissed or replaced. Live
  // armed-count updates rewrite the same toast.
  const [toast, setToast] = useState<
    { kind: "info" | "error"; text: string; seq: number } | null>(null);
  const toastSeq = useRef(0);
  const showToast = useCallback((kind: "info" | "error", text: string) => {
    if (!text) return;
    if (kind === "error") {
      diagErrors.current = [...diagErrors.current, text].slice(-10);
    }
    toastSeq.current += 1;
    setToast({ kind, text, seq: toastSeq.current });
  }, []);
  useEffect(() => {
    if (!toast || toast.kind !== "info") return;
    const timer = window.setTimeout(
      () => setToast((old) => (old?.seq === toast.seq ? null : old)), 8000);
    return () => window.clearTimeout(timer);
  }, [toast]);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  // Mirrors for the native wheel listener, which lives outside
  // React renders and must never read stale pan/zoom.
  const panRef = useRef(pan);
  const zoomRef = useRef(zoom);
  useEffect(() => { panRef.current = pan; }, [pan]);
  useEffect(() => { zoomRef.current = zoom; }, [zoom]);
  // Lit flashes overlap: every hit stays visible for the full
  // configured duration (Settings slider, 0.1-1.0s). The old
  // one-at-a-time 180ms queue dropped most of a reload burst.
  const [litEntries, setLitEntries] = useState<LitEntry[]>([]);
  const litSeq = useRef(0);
  const litTimers = useRef(new Map<string, number>());
  const crossWireTimer = useRef<number | undefined>(undefined);
  // Scrub position lights its node persistently, separate from
  // expiring live flashes.
  const [scrubLitId, setScrubLitId] = useState<string | null>(null);
  const [mockSync, setMockSync] = useState<MockEditorSync | null>(null);
  const mockSyncSeq = useRef(0);
  // Diagnostics: render/ack/flash-mount counters so Copy
  // diagnostics shows which stage (host post, webview receipt,
  // lit entry, overlay mount) a dud flash stopped at.
  const renderCount = useRef(0);
  renderCount.current += 1;
  const ackCount = useRef(0);
  const receivedBySide = useRef<Record<string, number>>({});
  const unknownHitIds = useRef(new Set<string>());
  const flashMounts = useRef(0);
  const flashMountLatest = useRef("");
  const diagErrors = useRef<string[]>([]);
  const ackTimer = useRef<number | undefined>(undefined);
  const diagSnapshot = useRef<() => WebviewDiagnostics>(() => ({
    mode: "?", scope: "?", settingsOpen: false, highlightDurationMs: 0,
    liveRunning: false, scrubIndex: null, viewport: "?", hidden: false,
    renderCount: 0, ackCount: 0, indexNodes: 0, indexWires: 0,
    timelineTotal: 0, timelineBySide: {}, liveHitTotal: 0,
    liveHitNodes: 0, unknownHitIds: [], litEntries: [],
    flashMounts: 0, flashMountLatest: "", visibleDisplays: [],
    errors: [],
  }));
  const scheduleAck = useCallback(() => {
    if (isDemo || ackTimer.current !== undefined) return;
    ackTimer.current = window.setTimeout(() => {
      ackTimer.current = undefined;
      ackCount.current += 1;
      postToHost({
        type: "diagnosticsAck",
        receivedBySide: { ...receivedBySide.current },
        unknownHitIds: [...unknownHitIds.current],
        flashMounts: flashMounts.current,
        flashMountLatest: flashMountLatest.current,
        renderCount: renderCount.current,
        litNow: diagSnapshot.current().litEntries.length,
      });
    }, 250);
  }, [isDemo]);
  const onFlashMount = useCallback((displayId: string, seq: number) => {
    flashMounts.current += 1;
    flashMountLatest.current = `${displayId}#${seq}`;
    scheduleAck();
  }, [scheduleAck]);

  const clearLitTimers = useCallback(() => {
    for (const timer of litTimers.current.values()) {
      window.clearTimeout(timer);
    }
    litTimers.current.clear();
    if (crossWireTimer.current !== undefined) {
      window.clearTimeout(crossWireTimer.current);
      crossWireTimer.current = undefined;
    }
  }, []);

  const enqueueLit = useCallback(
    (nodeIds: string[], millis?: number, staggerMillis = 0) => {
      const duration = clampHighlightDurationMs(
        millis ?? settingsRef.current.highlightDurationMs);
      nodeIds.forEach((nodeId, index) => {
        const start = () => {
          const now = Date.now();
          setLitEntries((old) => {
            const next = enqueueLitEntries(
              old, [nodeId], now, duration, litSeq.current);
            litSeq.current = next.nextSeq;
            return next.entries;
          });
          const oldTimer = litTimers.current.get(nodeId);
          if (oldTimer !== undefined) window.clearTimeout(oldTimer);
          litTimers.current.set(nodeId, window.setTimeout(() => {
            litTimers.current.delete(nodeId);
            setLitEntries((old) => pruneLitEntries(old, Date.now()));
          }, duration));
        };
        if (staggerMillis > 0 && index > 0) {
          window.setTimeout(start, index * staggerMillis);
        } else {
          start();
        }
      });
    },
    [],
  );

  const clearLiveVisuals = useCallback(() => {
    clearLitTimers();
    // Full visual reset: no green/yellow highlight, selected
    // chain, scrub position, or probe flash sticks between
    // sessions. Timeline events stay for inspection.
    const reset = liveVisualReset();
    setLitEntries(reset.litEntries);
    setScrubLitId(reset.litId);
    setCrossWire(reset.crossWire);
    lastFrontendHit.current = null;
    setHighlightedId(reset.highlightedId);
    setSelectedId(reset.selectedId);
    setSelectedDisplayId(reset.selectedDisplayId);
    setFocusId(reset.focusId);
    setMultiSelected(reset.multiSelected);
    setScrubIndex(reset.scrubIndex);
    setReplaying(reset.replaying);
    setProbeResult(reset.probeResult);
    setLiveHits(reset.liveHits);
    setHoverId(null);
    setLiveRunning(false);
    setLiveSessions({
      backend: { running: false, note: "" },
      frontend: { running: false, note: "" },
    });
    setToast(null);
  }, [clearLitTimers]);

  const applyProbeResult = useCallback(
    (result: ProbeResult) => {
      setProbeResult(result);
      for (const entry of result.results) {
        if (entry.status === "not-run") continue;
        recordTimeline(entry.nodeId, "probe",
          entry.status === "error"
            ? { error: entry.errorText ?? "error" }
            : { value: entry.valueText ?? "ok" },
          entry.status === "error");
      }
      enqueueLit(
        result.results.filter((entry) => entry.status !== "not-run").map((entry) => entry.nodeId),
        undefined, 120,
      );
    },
    [enqueueLit, recordTimeline],
  );

  // Host messages in, "ready" out. Demo mode needs neither.
  useEffect(() => {
    if (isDemo) return;
    const onMessage = (event: MessageEvent<HostMessage>) => {
      const message = event.data;
      switch (message.type) {
        case "index":
          setIndex(message.index);
          setBudgets(message.budgets);
          setLayouts(message.layouts);
          setGridOn(message.settings.gridOn);
          setSettings(message.settings);
          setHideFiltered(message.settings.hideFilteredDefault);
          break;
        case "settingsChanged":
          setSettings(message.settings);
          setGridOn(message.settings.gridOn);
          setHideFiltered(message.settings.hideFilteredDefault);
          break;
        case "gridChanged":
          setGridOn(message.gridOn);
          break;
        case "layoutSaved":
          setLayouts((old) => ({ ...old, [message.scopeKey]: message.positions }));
          break;
        case "highlightNode":
          setHighlightedId(message.nodeId);
          if (message.nodeId) setSelectedId(message.nodeId);
          break;
        case "probeResult":
          applyProbeResult(message.result);
          break;
        case "liveEvent": {
          const side = message.side ?? "unknown";
          receivedBySide.current[side] =
            (receivedBySide.current[side] ?? 0) + 1;
          if (indexRef.current && !indexRef.current.nodes
            .some((node) => node.id === message.nodeId)) {
            unknownHitIds.current.add(message.nodeId);
          }
          scheduleAck();
          setLiveHits((old) => ({
            ...old, [message.nodeId]: (old[message.nodeId] ?? 0) + 1,
          }));
          recordTimeline(message.nodeId,
            message.source === "debugger" ? "debugger" : "live",
            message.values, false, message.label, message.side);
          if (message.side === "frontend") {
            lastFrontendHit.current =
              { nodeId: message.nodeId, at: message.atMillis };
          }
          if (scrubRef.current === null) {
            enqueueLit([message.nodeId]);
            // Cross-boundary chain: backend hit right after a
            // wired frontend hit pulses the client->route wire.
            if (message.side === "backend" && lastFrontendHit.current) {
              const source = crossBoundarySource(
                [{
                  id: 0, nodeId: lastFrontendHit.current.nodeId,
                  atMillis: lastFrontendHit.current.at,
                  kind: "live", side: "frontend",
                }],
                {
                  id: 1, nodeId: message.nodeId,
                  atMillis: message.atMillis,
                  kind: "live", side: "backend",
                },
                indexRef.current?.wires ?? []);
              if (source) {
                setCrossWire(`${source}->${message.nodeId}`);
                if (crossWireTimer.current !== undefined) {
                  window.clearTimeout(crossWireTimer.current);
                }
                crossWireTimer.current = window.setTimeout(
                  () => setCrossWire(null),
                  clampHighlightDurationMs(
                    settingsRef.current.highlightDurationMs));
              }
            }
          }
          break;
        }
        case "requestDiagnostics":
          postToHost({
            type: "diagnosticsReport",
            requestId: message.requestId,
            report: diagSnapshot.current(),
          });
          break;
        case "liveState":
          if (message.reset) clearLiveVisuals();
          else if (!message.running) {
            // Session ended on its own: drop lit/cross state so
            // nothing stays green; selection/timeline remain.
            clearLitTimers();
            setLitEntries([]);
            setCrossWire(null);
          }
          setLiveRunning(message.running);
          if (message.sessions) setLiveSessions(message.sessions);
          // Failures read as errors and stay; progress notes are
          // info and expire. Armed-count updates land here too.
          showToast(message.failed
            || (!message.running
              && /fail|error|cancelled|cannot|already in use|not available|no services|no compose|no scripts/i
                .test(message.note))
            ? "error" : "info", message.note);
          break;
        case "error":
          showToast("error", message.message);
          break;
        case "diff":
          setDiffState(message.diff);
          break;
        case "breakpoints":
          setBreakpointCounts(message.counts);
          break;
        case "diagnostics":
          setDiagnosticCounts(message.counts);
          break;
        case "scm":
          setScmSummary(message.summary);
          break;
        case "semantic":
          setSemantic((old) => ({
            ...old,
            [message.nodeId]: { calls: message.calls, note: message.note },
          }));
          break;
        case "mockEditorSync":
          mockSyncSeq.current += 1;
          setMockSync({
            nodeId: message.nodeId,
            inputName: message.inputName,
            jsonText: message.jsonText,
            error: message.error,
            seq: mockSyncSeq.current,
          });
          break;
      }
    };
    window.addEventListener("message", onMessage);
    postToHost({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, [isDemo, applyProbeResult, enqueueLit, clearLiveVisuals, showToast,
    recordTimeline, clearLitTimers, scheduleAck]);

  // Demo live mode: walk the export chain on a timer.
  useEffect(() => {
    if (!isDemo || !liveRunning || !index) return;
    const entry = index.nodes.find((node) => node.entryPoint) ?? index.nodes[0];
    if (!entry) return;
    const order = callOrder(index, entry.id);
    let step = 0;
    const timer = window.setInterval(() => {
      const nodeId = order[step % order.length];
      recordTimeline(nodeId, "live", { step: String(step) });
      if (scrubRef.current === null) enqueueLit([nodeId]);
      step += 1;
    }, 700);
    return () => window.clearInterval(timer);
  }, [isDemo, liveRunning, index, enqueueLit, recordTimeline]);

  // Escape clears the focused chain.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFocusId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const nodeById = useMemo(
    () => new Map((index?.nodes ?? []).map((node) => [node.id, node])),
    [index],
  );
  const calleeNames = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const wire of index?.wires ?? []) {
      const list = map.get(wire.fromId) ?? [];
      list.push(nodeById.get(wire.toId)?.name ?? wire.toId);
      map.set(wire.fromId, list);
    }
    return map;
  }, [index, nodeById]);
  const runById = useMemo(() => {
    const map = new Map<string, NodeRunResult>();
    for (const entry of probeResult?.results ?? []) map.set(entry.nodeId, entry);
    return map;
  }, [probeResult]);
  const focusChain = useMemo(
    () => (index && focusId ? chainOf(index, focusId) : null),
    [index, focusId],
  );

  // The current scope as display nodes and aggregated wires.
  const view = useMemo(
    () => (index ? buildScopeView(index, scope) : null), [index, scope]);
  const currentScopeKey = scopeKey(scope);
  const manualPositions: Positions = layouts[currentScopeKey] ?? {};

  const query = search.trim().toLowerCase();
  // A display node is excluded when search or a focused chain leaves
  // all of its members out. Excluded nodes hide or dim per the switch.
  const isExcluded = useCallback(
    (display: DisplayNode) =>
      (query !== "" && !display.name.toLowerCase().includes(query)) ||
      (focusChain !== null &&
        !display.memberIds.some((id) => focusChain.has(id))),
    [query, focusChain],
  );
  const filtering = query !== "" || focusChain !== null;
  const visibleNodes = useMemo(() => {
    if (!view) return [];
    if (!hideFiltered || !filtering) return view.nodes;
    return view.nodes.filter((display) => !isExcluded(display));
  }, [view, hideFiltered, filtering, isExcluded]);
  const visibleIds = useMemo(
    () => new Set(visibleNodes.map((display) => display.id)), [visibleNodes]);
  const visibleWires = useMemo(
    () => (view?.wires ?? []).filter(
      (wire) => visibleIds.has(wire.fromId) && visibleIds.has(wire.toId)),
    [view, visibleIds]);

  // Reciprocal pairs (A->B and B->A) stay two separate wires; each
  // curve offsets sideways so both arrows stay readable.
  const wireKeys = useMemo(
    () => new Set(visibleWires.map((wire) => `${wire.fromId}->${wire.toId}`)),
    [visibleWires]);

  // Hierarchy layout, with dragged positions overriding their nodes.
  const layout = useMemo(
    () => layoutHierarchy(
      visibleNodes.map((display) => {
        const badges: string[] = [];
        const breakpointTotal = display.memberIds.reduce(
          (sum, id) => sum + (breakpointCounts[id] ?? 0), 0);
        if (breakpointTotal > 0) badges.push(`● ${breakpointTotal}`);
        const errors = display.memberIds.reduce(
          (sum, id) => sum + (diagnosticCounts[id]?.errors ?? 0), 0);
        const warnings = display.memberIds.reduce(
          (sum, id) => sum + (diagnosticCounts[id]?.warnings ?? 0), 0);
        if (errors > 0) badges.push(`✖ ${errors}`);
        if (warnings > 0) badges.push(`⚠ ${warnings}`);
        return { ...display, width: cardWidthFor({ ...display, badges }) };
      }),
      visibleWires),
    [visibleNodes, visibleWires, breakpointCounts, diagnosticCounts],
  );
  const placedById = useMemo(() => {
    const map = new Map<string, {
      display: DisplayNode; x: number; y: number; width: number;
    }>();
    for (const placed of layout.placed) {
      const manual = manualPositions[placed.node.id];
      map.set(placed.node.id, {
        display: placed.node,
        x: manual?.x ?? placed.x,
        y: manual?.y ?? placed.y,
        width: placed.width,
      });
    }
    return map;
  }, [layout, manualPositions]);
  const canvasSize = useMemo(() => {
    let width = layout.width;
    let height = layout.height;
    for (const placed of placedById.values()) {
      width = Math.max(width, placed.x + placed.width + 24);
      height = Math.max(height, placed.y + NODE_HEIGHT + 24);
    }
    return { width, height };
  }, [layout, placedById]);

  // Neighbours of the hovered or selected card, for wire highlighting
  // and dimming the rest.
  const activeId = hoverId ?? selectedId;
  const neighbourIds = useMemo(() => {
    if (!activeId) return null;
    const set = new Set<string>([activeId]);
    for (const wire of visibleWires) {
      if (wire.fromId === activeId) set.add(wire.toId);
      if (wire.toId === activeId) set.add(wire.fromId);
    }
    return set.size > 1 ? set : null;
  }, [activeId, visibleWires]);

  const changeScope = (next: Scope) => {
    setScope(next);
    setPan({ x: 0, y: 0 });
    setZoom(1);
    setFocusId(null);
  };

  const selectDisplay = (display: DisplayNode, shiftKey = false) => {
    if (dragMoved.current) return; // that press was a drag, not a click
    if (shiftKey) {
      // Multi-select for the timeline chain filter; groups toggle
      // all their members. No reveal, no drill.
      setMultiSelected((old) => {
        const next = new Set(old);
        const allIn = display.memberIds.every((id) => next.has(id));
        for (const id of display.memberIds) {
          if (allIn) next.delete(id);
          else next.add(id);
        }
        return next;
      });
      if (display.realNodeId) setSelectedId(display.realNodeId);
      setSelectedDisplayId(display.id);
      return;
    }
    // Containers and edge stubs select first so the side panel can
    // summarize them; double-click (or Open scope) drills in.
    setSelectedDisplayId(display.id);
    if (display.realNodeId) {
      setSelectedId(display.realNodeId);
      if (!display.edge) {
        if (mode === "diff") {
          if (!isDemo) postToHost({ type: "openDiff", nodeId: display.realNodeId });
        } else {
          postToHost({ type: "revealNode", nodeId: display.realNodeId });
        }
      }
    } else {
      setSelectedId(null);
    }
  };

  const focusDisplay = (display: DisplayNode) => {
    if (display.realNodeId) {
      setFocusId((current) =>
        current === display.realNodeId ? null : display.realNodeId ?? null);
    } else if (display.drill) {
      changeScope(display.drill);
    }
  };

  const changeMode = (next: GraphMode) => {
    setMode(next);
    if (next === "diff" && !isDemo) postToHost({ type: "requestDiff" });
  };

  // Jump from a global-search result: open the file scope that
  // contains the node, select it, reveal it in the editor. File
  // results open their file scope. Filter/focus clear so the
  // target is never hidden by the current view state.
  const jumpToResult = (result: SearchResult) => {
    setGlobalOpen(false);
    setGlobalQuery("");
    setSearch("");
    setFocusId(null);
    setSettingsOpen(false);
    changeScope({ level: "file", path: result.file });
    if (result.nodeId) {
      setSelectedId(result.nodeId);
      setSelectedDisplayId(result.nodeId);
      setHighlightedId(result.nodeId);
      if (!isDemo) postToHost({ type: "revealNode", nodeId: result.nodeId });
    } else {
      setSelectedId(null);
      setSelectedDisplayId(null);
    }
  };
  const globalResults = useMemo(
    () => (index ? searchIndex(index, globalQuery) : []),
    [index, globalQuery]);

  const runProbe = (nodeId: string, inputs: Record<string, string>) => {
    if (isDemo) {
      window.setTimeout(() => applyProbeResult(demoProbeResult(nodeId)), 150);
    } else {
      postToHost({ type: "probe", nodeId, inputs });
    }
  };

  const startLive = (mode: "picker" | "configured" = "configured") => {
    clearLiveVisuals();
    if (isDemo) {
      setLiveRunning(true);
      showToast("info", "Demo live events");
    } else {
      postToHost({ type: "startLive", mode });
    }
  };
  const stopLiveSide = (side: "backend" | "frontend") => {
    const other = side === "backend" ? "frontend" : "backend";
    if (!liveSessions[other].running) clearLiveVisuals();
    if (!isDemo) postToHost({ type: "stopLive", side });
  };

  // Always available, even from error or stuck states. Reset this
  // surface immediately; the host reset broadcast clears the other
  // surface and stops/detaches whatever is actually running.
  const stopLive = () => {
    clearLiveVisuals();
    if (!isDemo) postToHost({ type: "stopLive" });
    showToast("info",
      "Live stopped. State reset; temporary logpoints removed.");
  };

  const setBudget = (nodeId: string, budgetMillis: number) => {
    setBudgets((old) => ({ ...old, [nodeId]: budgetMillis }));
    postToHost({ type: "setBudget", nodeId, budgetMillis });
  };

  // Zoom keeping the world point under the anchor fixed on screen:
  // wheel passes the cursor, buttons pass the viewport centre.
  const zoomAt = useCallback((factor: number, anchorX: number, anchorY: number) => {
    const currentZoom = zoomRef.current;
    const nextZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, currentZoom * factor));
    if (nextZoom === currentZoom) return;
    const currentPan = panRef.current;
    const nextPan = {
      x: anchorX - ((anchorX - currentPan.x) / currentZoom) * nextZoom,
      y: anchorY - ((anchorY - currentPan.y) / currentZoom) * nextZoom,
    };
    zoomRef.current = nextZoom;
    panRef.current = nextPan;
    setZoom(nextZoom);
    setPan(nextPan);
  }, []);

  const changeZoom = (factor: number) => {
    const viewport = viewportRef.current;
    zoomAt(
      factor,
      viewport ? viewport.clientWidth / 2 : 0,
      viewport ? viewport.clientHeight / 2 : 0,
    );
  };

  // Fit the whole scope in the viewport, centred.
  const fitView = () => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const pad = 24;
    const nextZoom = Math.min(
      MAX_ZOOM,
      Math.max(MIN_ZOOM, Math.min(
        (viewport.clientWidth - pad * 2) / canvasSize.width,
        (viewport.clientHeight - pad * 2) / canvasSize.height,
      )),
    );
    setZoom(nextZoom);
    setPan({
      x: (viewport.clientWidth - canvasSize.width * nextZoom) / 2,
      y: (viewport.clientHeight - canvasSize.height * nextZoom) / 2,
    });
  };

  const updateSetting = (key: keyof GraphSettings, value: unknown) => {
    // Apply locally at once; the host writes workspace config and
    // broadcasts settingsChanged so both surfaces agree.
    setSettings((old) => ({ ...old, [key]: value }));
    if (key === "gridOn") setGridOn(value as boolean);
    if (key === "hideFilteredDefault") setHideFiltered(value as boolean);
    if (!isDemo) postToHost({ type: "updateSetting", key, value });
  };

  const savePositions = (positions: Positions) => {
    setLayouts((old) => ({ ...old, [currentScopeKey]: positions }));
    if (!isDemo) {
      postToHost({ type: "saveLayout", scopeKey: currentScopeKey, positions });
    }
  };

  // Pan by dragging the canvas background.
  const panDrag = useRef<
    { startX: number; startY: number; panX: number; panY: number } | null>(null);
  // Drag a node to move it; a plain click still selects or drills.
  const nodeDrag = useRef<{
    displayId: string;
    startX: number;
    startY: number;
    nodeX: number;
    nodeY: number;
  } | null>(null);
  const dragMoved = useRef(false);
  const dragPositions = useRef<Positions | null>(null);

  const onNodeDragStart = (display: DisplayNode, event: React.PointerEvent) => {
    if ((event.target as HTMLElement).closest("input, button, select, textarea")) return;
    const placed = placedById.get(display.id);
    if (!placed) return;
    dragMoved.current = false;
    nodeDrag.current = {
      displayId: display.id,
      startX: event.clientX,
      startY: event.clientY,
      nodeX: placed.x,
      nodeY: placed.y,
    };
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest(".node, button, input, select")) return;
    panDrag.current = {
      startX: event.clientX, startY: event.clientY, panX: pan.x, panY: pan.y,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (nodeDrag.current) {
      const deltaX = (event.clientX - nodeDrag.current.startX) / zoom;
      const deltaY = (event.clientY - nodeDrag.current.startY) / zoom;
      if (Math.hypot(deltaX, deltaY) * zoom > DRAG_THRESHOLD) {
        dragMoved.current = true;
      }
      if (dragMoved.current) {
        // Local only while moving; the host save happens on release.
        const positions = {
          ...manualPositions,
          [nodeDrag.current.displayId]: {
            x: gridOn
              ? snapToGrid(nodeDrag.current.nodeX + deltaX)
              : Math.round(nodeDrag.current.nodeX + deltaX),
            y: gridOn
              ? snapToGrid(nodeDrag.current.nodeY + deltaY)
              : Math.round(nodeDrag.current.nodeY + deltaY),
          },
        };
        dragPositions.current = positions;
        setLayouts((old) => ({ ...old, [currentScopeKey]: positions }));
      }
      return;
    }
    if (!panDrag.current) return;
    setPan({
      x: panDrag.current.panX + event.clientX - panDrag.current.startX,
      y: panDrag.current.panY + event.clientY - panDrag.current.startY,
    });
  };
  const endDrag = () => {
    if (nodeDrag.current && dragMoved.current) {
      // Persist the final positions once, on release.
      if (dragPositions.current) savePositions(dragPositions.current);
      dragPositions.current = null;
      window.setTimeout(() => {
        dragMoved.current = false;
      }, 0);
    }
    nodeDrag.current = null;
    panDrag.current = null;
  };

  // Wheel zoom toward the cursor. Attached natively (non-passive)
  // so the page itself does not scroll. A callback ref, not a
  // mount effect: the Settings tab unmounts the viewport, and the
  // listener must re-attach when the graph comes back.
  const viewportRef = useRef<HTMLDivElement>(null);
  const wheelCleanup = useRef<(() => void) | null>(null);
  const setViewport = useCallback((viewport: HTMLDivElement | null) => {
    wheelCleanup.current?.();
    wheelCleanup.current = null;
    viewportRef.current = viewport;
    if (!viewport) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      // Normalize line/page deltas to pixels; ctrl+wheel (trackpad
      // pinch) arrives with small deltas and needs a bigger step.
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
      const delta = event.deltaY * unit;
      if (delta === 0) return;
      const factor = Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.0015));
      const rect = viewport.getBoundingClientRect();
      zoomAt(factor, event.clientX - rect.left, event.clientY - rect.top);
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    wheelCleanup.current = () =>
      viewport.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  const selectedNode = selectedId ? nodeById.get(selectedId) : undefined;
  const selectedDisplay = view?.nodes.find(
    (display) => display.id === selectedDisplayId)
    ?? view?.nodes.find((display) => display.realNodeId === selectedId)
    ?? (selectedNode ? {
      id: selectedNode.id,
      name: selectedNode.name,
      kind: selectedNode.kind,
      subtitle: `${selectedNode.range.file}:${selectedNode.range.startLine}`,
      entryPoint: selectedNode.entryPoint,
      sideEffects: selectedNode.sideEffects,
      confidence: selectedNode.confidence,
      memberIds: [selectedNode.id],
      realNodeId: selectedNode.id,
    } satisfies DisplayNode : undefined);
  const callsOf = (nodeId: string | undefined) => !nodeId || !index
    ? []
    : index.wires.filter((wire) => wire.fromId === nodeId)
      .map((wire) => nodeById.get(wire.toId))
      .filter((node): node is NonNullable<typeof node> => node !== undefined);
  const callersOf = (nodeId: string | undefined) => !nodeId || !index
    ? []
    : index.wires.filter((wire) => wire.toId === nodeId)
      .map((wire) => nodeById.get(wire.fromId))
      .filter((node): node is NonNullable<typeof node> => node !== undefined);
  const firstComponent = index?.nodes.find((node) => node.kind === "component");
  const scopeButtons: { level: Scope["level"]; label: string; target: Scope | null }[] = [
    { level: "app", label: "App", target: { level: "app" } },
    {
      level: "folder",
      label: "Folder",
      target: {
        level: "folder",
        path: scope.level === "folder"
          ? scope.path
          : selectedNode
            ? selectedNode.range.file.split("/").slice(0, -1).join("/")
            : "",
      },
    },
    {
      level: "file",
      label: "File",
      target: selectedNode
        ? { level: "file", path: selectedNode.range.file }
        : index?.nodes[0]
          ? { level: "file", path: index.nodes[0].range.file }
          : null,
    },
    {
      level: "component",
      label: "Component",
      target: selectedNode?.kind === "component"
        ? { level: "component", nodeId: selectedNode.id }
        : firstComponent
          ? { level: "component", nodeId: firstComponent.id }
          : null,
    },
  ];

  const litIds = useMemo(() => {
    const ids = new Set(litNodeIdSet(litEntries, Date.now()));
    if (scrubLitId) ids.add(scrubLitId);
    return ids;
  }, [litEntries, scrubLitId]);
  // Per-card lit state with latest hit sequence, so group cards
  // re-pulse on every member hit in every mode (Edition too).
  const litDisplays = useMemo(
    () => litDisplayState(visibleNodes, litEntries, Date.now(), scrubLitId),
    [visibleNodes, litEntries, scrubLitId]);
  // Hits outside the current scope still need feedback: count
  // them and name the latest, instead of flashing nowhere.
  const outsideLit = useMemo(() => {
    const visibleMembers = new Set(
      visibleNodes.flatMap((display) => display.memberIds));
    const outside = litEntries
      .filter((entry) => !visibleMembers.has(entry.nodeId));
    return {
      count: outside.length,
      latest: outside.length
        ? nodeById.get(outside[outside.length - 1].nodeId) : undefined,
    };
  }, [litEntries, visibleNodes, nodeById]);

  const filteredTimeline = useMemo(
    () => filterTimeline(timeline, multiSelected),
    [timeline, multiSelected]);
  const effectiveScrub = clampScrubIndex(
    scrubIndex, filteredTimeline.length);
  const scrubEvent = filteredTimeline.length
    ? filteredTimeline[effectiveScrub ?? filteredTimeline.length - 1]
    : undefined;
  // Scrubbing lights the hit node and points the panel at it,
  // without revealing in the editor or re-running anything.
  useEffect(() => {
    if (effectiveScrub === null || !scrubEvent) return;
    setScrubLitId(scrubEvent.nodeId);
    setSelectedId(scrubEvent.nodeId);
  }, [effectiveScrub, scrubEvent]);
  useEffect(() => {
    if (!replaying) return;
    const timer = window.setInterval(() => {
      setScrubIndex((current) => {
        const at = current ?? 0;
        if (at >= filteredTimeline.length - 1) {
          setReplaying(false);
          return null;
        }
        return at + 1;
      });
    }, 650);
    return () => window.clearInterval(timer);
  }, [replaying, filteredTimeline.length]);
  // Fresh diagnostics snapshot every render; the host asks for
  // it on Copy diagnostics.
  diagSnapshot.current = () => {
    const now = Date.now();
    const timelineBySide: Record<string, number> = {};
    for (const event of timeline) {
      const side = event.side ?? event.kind;
      timelineBySide[side] = (timelineBySide[side] ?? 0) + 1;
    }
    return {
      mode, scope: scopeKey(scope), settingsOpen,
      highlightDurationMs: highlightMillis,
      liveRunning, scrubIndex,
      viewport: `${window.innerWidth}x${window.innerHeight}`,
      hidden: document.hidden,
      renderCount: renderCount.current,
      ackCount: ackCount.current,
      indexNodes: index?.nodes.length ?? 0,
      indexWires: index?.wires.length ?? 0,
      timelineTotal: timeline.length,
      timelineBySide,
      liveHitTotal: Object.values(liveHits)
        .reduce((sum, count) => sum + count, 0),
      liveHitNodes: Object.keys(liveHits).length,
      unknownHitIds: [...unknownHitIds.current],
      litEntries: litEntries.map((entry) => ({
        nodeId: entry.nodeId, seq: entry.seq,
        msLeft: Math.max(0, entry.expiresAt - now),
      })),
      flashMounts: flashMounts.current,
      flashMountLatest: flashMountLatest.current,
      visibleDisplays: visibleNodes.map((display) => ({
        id: display.id, name: display.name, kind: display.kind,
        members: display.memberIds.length,
        lit: litDisplays.get(display.id)?.lit ?? false,
        litSeq: litDisplays.get(display.id)?.latestSeq ?? -1,
        memberSample: display.memberIds.slice(0, 5),
      })),
      errors: [...diagErrors.current],
    };
  };
  const trackedAtScrub = useMemo(
    () => trackedValuesAt(
      filteredTimeline, [...multiSelected],
      effectiveScrub ?? filteredTimeline.length - 1),
    [filteredTimeline, multiSelected, effectiveScrub]);

  return (
    <div
      className="app"
      style={{ "--highlight-ms": `${highlightMillis}ms` } as React.CSSProperties}
    >
      <header className="header">
        <div className="header-controls">
          {/* No logo/title here: the VS Code host bar above
              already reads "Codecelot: Graph" and the activity
              icon is the ocelot logo. Custom logo/title in that
              host bar is not an extension API. One Start/Stop
              toggle on the left (Settings owns the starting
              point; the picker lives in the command palette),
              live indicators on the right. */}
          <button
            className={liveRunning
              ? "live-button live-button-stop" : "live-button"}
            title={liveRunning
              ? `Stop live (${[
                  liveSessions.backend.running ? "backend" : "",
                  liveSessions.frontend.running ? "frontend" : "",
                ].filter(Boolean).join(" + ") || "running"}) and reset live state`
              : "Start live with the Settings configuration (backend + frontend together)"}
            aria-pressed={liveRunning}
            onClick={() => (liveRunning ? stopLive() : startLive("configured"))}
          >
            <span
              className={`codicon ${liveRunning
                ? "codicon-debug-stop" : "codicon-debug-start"}`}
              aria-hidden="true"
            />{" "}
            {liveRunning ? "Stop" : "Start"}
          </button>
          <span className="header-spacer" />
          <span className="live-status" aria-label="Live connection status">
            {(["backend", "frontend"] as const).map((side) => {
              const status = liveSideStatus(side, liveSessions[side]);
              return (
                <span
                  key={side}
                  className={`live-status-pill live-status-${status.tone}`}
                  title={liveSessions[side].note || status.label}
                >
                  {status.tone === "live" ? "●"
                    : status.tone === "warn" ? "◐"
                    : status.tone === "error" ? "✖" : "○"}{" "}
                  {status.label}
                </span>
              );
            })}
          </span>
          <button
            className="live-button"
            title="Copy diagnostics: one sanitized blob (host hits, webview acks, flash mounts, group mapping) to paste when live lighting misbehaves"
            onClick={() => postToHost({ type: "copyDiagnostics" })}
          >
            <span className="codicon codicon-clippy" aria-hidden="true" />{" "}
            Copy diagnostics
          </button>
        </div>
        <div className="header-tabs">
        <nav className="mode-buttons" aria-label="Graph mode">
          {MODES.map((entry) => (
            <button
              key={entry.id}
              className={!settingsOpen && mode === entry.id
                ? "mode-button mode-button-active" : "mode-button"}
              title={`${entry.label} mode`}
              style={{ "--tabColor": entry.color } as React.CSSProperties}
              onClick={() => { setSettingsOpen(false); changeMode(entry.id); }}
            >
              <span className={`codicon ${entry.icon}`} aria-hidden="true" /> {entry.label}
            </button>
          ))}
          <button
            className={settingsOpen
              ? "mode-button mode-button-active" : "mode-button"}
            title="Settings"
            style={{ "--tabColor": "#f2a65a" } as React.CSSProperties}
            aria-pressed={settingsOpen}
            onClick={() => setSettingsOpen((open) => !open)}
          >
            <span className="codicon codicon-gear" aria-hidden="true" /> Settings
          </button>
        </nav>
        </div>
      </header>

      {!settingsOpen && (<>
      <div className="scope-bar">
        <nav className="scope-buttons" aria-label="Graph scope">
          {scopeButtons.map((entry) => (
            <button
              key={entry.level}
              className={scope.level === entry.level
                ? "mode-button mode-button-active"
                : "mode-button"}
              disabled={entry.target === null}
              title={entry.target === null
                ? `No ${entry.label.toLowerCase()} in this workspace`
                : `${entry.label} scope`}
              onClick={() => entry.target && changeScope(entry.target)}
            >
              {entry.label}
            </button>
          ))}
        </nav>
        <span className="header-spacer" />
        <nav className="breadcrumbs" aria-label="Scope breadcrumb history">
          <span className="breadcrumb-label" title="Where you are in the scope hierarchy">
            <span className="codicon codicon-history" aria-hidden="true" />
          </span>
          {index && breadcrumbs(index, scope).map((crumb, i, trail) => (
            <span key={`${crumb.label}-${i}`}>
              {i > 0 && <span className="breadcrumb-sep">›</span>}
              <button
                className={i === trail.length - 1 ? "breadcrumb breadcrumb-current" : "breadcrumb"}
                onClick={() => changeScope(crumb.scope)}
              >
                {crumb.label}
              </button>
            </span>
          ))}
        </nav>
      </div>

      <div className="toolbar">
        <label className="search-box" title="Filter nodes by name">
          <span className="codicon codicon-search" aria-hidden="true" />
          <input
            type="text"
            value={search}
            placeholder="Filter by name"
            onChange={(event) => setSearch(event.target.value)}
          />
          {search && (
            <button
              className="icon-button"
              title="Clear filter"
              aria-label="Clear filter"
              onClick={() => setSearch("")}
            >
              <span className="codicon codicon-close" aria-hidden="true" />
            </button>
          )}
        </label>
        <div className="global-search">
          <label
            className="search-box"
            title="Search the whole project: file, function, variable, event. Enter jumps to it in the graph."
          >
            <span className="codicon codicon-search" aria-hidden="true" />
            <input
              type="text"
              value={globalQuery}
              placeholder="Search project…"
              aria-label="Search project"
              onChange={(event) => {
                setGlobalQuery(event.target.value);
                setGlobalActive(0);
                setGlobalOpen(true);
              }}
              onFocus={() => setGlobalOpen(true)}
              onBlur={() => {
                // Delay so a result click lands before closing.
                window.setTimeout(() => setGlobalOpen(false), 150);
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setGlobalOpen(true);
                  setGlobalActive((at) => Math.min(
                    at + 1, Math.max(0, globalResults.length - 1)));
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setGlobalActive((at) => Math.max(0, at - 1));
                } else if (event.key === "Enter") {
                  const result = globalResults[globalActive]
                    ?? globalResults[0];
                  if (result) jumpToResult(result);
                } else if (event.key === "Escape") {
                  setGlobalOpen(false);
                  setGlobalQuery("");
                }
              }}
            />
            {globalQuery && (
              <button
                className="icon-button"
                title="Clear search"
                aria-label="Clear search"
                onClick={() => { setGlobalQuery(""); setGlobalOpen(false); }}
              >
                <span className="codicon codicon-close" aria-hidden="true" />
              </button>
            )}
          </label>
          {globalOpen && globalQuery.trim() !== "" && (
            <div className="global-search-results" role="listbox">
              {globalResults.length === 0 ? (
                <div className="global-search-empty">
                  No file, function, or variable matches.
                </div>
              ) : globalResults.map((result, at) => (
                <button
                  key={result.key}
                  role="option"
                  aria-selected={at === globalActive}
                  className={at === globalActive
                    ? "global-search-result global-search-active"
                    : "global-search-result"}
                  onMouseEnter={() => setGlobalActive(at)}
                  onClick={() => jumpToResult(result)}
                >
                  <span className="global-search-kind">{result.kind}</span>
                  <span className="global-search-label">{result.label}</span>
                  <span className="global-search-detail">{result.detail}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <button
          className={hideFiltered ? "toolbar-button toolbar-button-active" : "toolbar-button"}
          title={hideFiltered
            ? "Filtered-out nodes are hidden. Click to dim them instead."
            : "Filtered-out nodes are dimmed. Click to hide them."}
          aria-pressed={hideFiltered}
          onClick={() => setHideFiltered((current) => !current)}
        >
          <span
            className={`codicon ${hideFiltered ? "codicon-eye-closed" : "codicon-eye"}`}
            aria-hidden="true"
          />{" "}
          Hide filtered
        </button>
        {query && (
          <span className="toolbar-note">
            {visibleNodes.length}/{view?.nodes.length ?? 0}
          </span>
        )}
        {focusId && (
          <button
            className="toolbar-button"
            title="Show the whole scope again (Esc)"
            onClick={() => setFocusId(null)}
          >
            <span className="codicon codicon-clear-all" aria-hidden="true" /> Clear focus
          </button>
        )}
        <button
          className="toolbar-button"
          title="Sort nodes by hierarchy: entries and parents above children. Clears dragged positions in this scope."
          onClick={() => savePositions({})}
        >
          <span className="codicon codicon-type-hierarchy" aria-hidden="true" /> Auto-layout
        </button>
        {Object.keys(manualPositions).length > 0 && (
          <button
            className="toolbar-button"
            title="Forget dragged node positions in this scope"
            onClick={() => savePositions({})}
          >
            <span className="codicon codicon-discard" aria-hidden="true" /> Reset layout
          </button>
        )}
        {outsideLit.count > 0 && (
          <span
            className="outside-lit-chip"
            title="Live hits outside the current scope; open App scope to see them light"
          >
            ● {outsideLit.count} hit{outsideLit.count === 1 ? "" : "s"}
            {" "}outside scope
            {outsideLit.latest ? `: ${outsideLit.latest.name}` : ""}
          </span>
        )}
      </div>
      </>)}

      {settingsOpen ? (
        <div className="main">
          <SettingsPanel
              settings={settings}
              onUpdate={updateSetting}
              liveSessions={liveSessions}
              onStopSide={stopLiveSide}
            />
        </div>
      ) : (
      <div className="main">
        <div
          className={gridOn ? "viewport viewport-grid" : "viewport"}
          style={gridOn ? {
            backgroundSize: `${GRID_SIZE * zoom}px ${GRID_SIZE * zoom}px`,
            backgroundPosition: `${pan.x}px ${pan.y}px`,
          } : undefined}
          ref={setViewport}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          <div
            className="zoom-controls zoom-overlay"
            role="group"
            aria-label="Graph view controls"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <button className="icon-button" title="Zoom out" aria-label="Zoom out" onClick={() => changeZoom(0.85)}>
              <span className="codicon codicon-zoom-out" aria-hidden="true" />
            </button>
            <span className="zoom-label" aria-live="polite" title="Current zoom">{Math.round(zoom * 100)}%</span>
            <button className="icon-button" title="Zoom in" aria-label="Zoom in" onClick={() => changeZoom(1.18)}>
              <span className="codicon codicon-zoom-in" aria-hidden="true" />
            </button>
            <button
              className="toolbar-button zoom-fit"
              title="Fit the whole graph in the view"
              aria-label="Fit view"
              onClick={fitView}
            >
              <span className="codicon codicon-screen-full" aria-hidden="true" /> Fit view
            </button>
            <button
              className="icon-button"
              title="Reset pan and zoom"
              aria-label="Reset pan and zoom"
              onClick={() => {
                setPan({ x: 0, y: 0 });
                setZoom(1);
              }}
            >
              <span className="codicon codicon-screen-normal" aria-hidden="true" />
            </button>
          </div>
          {!index || !view ? (
            <div className="empty-state">Waiting for index…</div>
          ) : view.nodes.length === 0 ? (
            <div className="empty-state">No nodes in this scope.</div>
          ) : (
            <div
              className="canvas"
              style={{
                width: canvasSize.width,
                height: canvasSize.height,
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              }}
            >
              <svg className="wires" width={canvasSize.width} height={canvasSize.height}>
                <defs>
                  <marker
                    id="wire-arrow"
                    viewBox="0 0 12 10"
                    refX="11"
                    refY="5"
                    markerWidth="12"
                    markerHeight="10"
                    markerUnits="userSpaceOnUse"
                    orient="auto"
                  >
                    <path d="M 0 0 L 12 5 L 0 10 z" className="wire-arrow-head" />
                  </marker>
                </defs>
                {visibleWires.map((wire) => {
                  const from = placedById.get(wire.fromId);
                  const to = placedById.get(wire.toId);
                  if (!from || !to) return null;
                  // Vertical tree wires: out of the parent's bottom,
                  // into the child's top, curved. External circles
                  // connect at their centre height instead.
                  const fromExternal = from.display.kind === "external";
                  const toExternal = to.display.kind === "external";
                  const reciprocal = wireKeys.has(`${wire.toId}->${wire.fromId}`);
                  const sideOffset = reciprocal
                    ? (wire.fromId < wire.toId ? -16 : 16)
                    : 0;
                  const x1 = from.x + from.width / 2 + sideOffset;
                  const y1 = fromExternal ? from.y + 58 : from.y + NODE_HEIGHT;
                  const x2 = to.x + to.width / 2 + sideOffset;
                  const y2 = toExternal ? to.y + 2 : to.y;
                  // Line ends at the arrowhead base, approaching
                  // vertically; marker tip lands on the card edge.
                  const wireCurve = wirePath(x1, y1, x2, y2);
                  const dimmed =
                    (!hideFiltered && (isExcluded(from.display) || isExcluded(to.display))) ||
                    (neighbourIds !== null &&
                      wire.fromId !== activeId && wire.toId !== activeId);
                  const hot = neighbourIds !== null &&
                    (wire.fromId === activeId || wire.toId === activeId);
                  const lit = to.display.memberIds
                    .some((id) => litIds.has(id))
                    || (crossWire !== null && wire.fromId !== undefined
                      && crossWire.split("->")[1] !== undefined
                      && to.display.memberIds.includes(
                        crossWire.split("->")[1])
                      && from.display.memberIds.includes(
                        crossWire.split("->")[0]));
                  return (
                    <g key={`${wire.fromId}->${wire.toId}`}>
                      <path
                        className={[
                          "wire",
                          wire.confidence !== "resolved" ? "wire-guessed" : "",
                          dimmed ? "wire-dimmed" : "",
                          hot ? "wire-hot" : "",
                          lit ? "wire-lit" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        d={wireCurve.d}
                        markerEnd="url(#wire-arrow)"
                      />
                      {wire.count > 1 && (
                        <text
                          className="wire-count"
                          x={(x1 + x2) / 2 + 6}
                          y={(y1 + y2) / 2}
                        >
                          ×{wire.count}
                        </text>
                      )}
                    </g>
                  );
                })}
              </svg>
              {visibleNodes.map((display) => {
                const placed = placedById.get(display.id);
                if (!placed) return null;
                const realNode = display.realNodeId
                  ? nodeById.get(display.realNodeId)
                  : undefined;
                const litState = litDisplays.get(display.id);
                const litInside = litState?.lit ?? false;
                return (
                  <NodeCard
                    key={display.id}
                    display={display}
                    node={realNode}
                    x={placed.x}
                    y={placed.y}
                    width={placed.width}
                    mode={mode}
                    calleeNames={display.realNodeId
                      ? calleeNames.get(display.realNodeId) ?? []
                      : []}
                    run={display.realNodeId ? runById.get(display.realNodeId) : undefined}
                    diff={display.realNodeId ? diffState?.nodes[display.realNodeId] : undefined}
                    changedCount={display.memberIds.filter(
                      (id) => diffState?.nodes[id]?.changed).length}
                    changedFileCount={memberDiffSummary(
                      diffState,
                      display.memberIds
                        .map((id) => nodeById.get(id))
                        .filter((member) => member !== undefined),
                    ).changedFiles.length}
                    budgetMillis={display.realNodeId
                      ? budgets[display.realNodeId]
                      : undefined}
                    breakpointCount={display.memberIds.reduce(
                      (sum, id) => sum + (breakpointCounts[id] ?? 0), 0)}
                    diagnostics={display.memberIds.reduce(
                      (sum, id) => ({
                        errors: sum.errors
                          + (diagnosticCounts[id]?.errors ?? 0),
                        warnings: sum.warnings
                          + (diagnosticCounts[id]?.warnings ?? 0),
                      }), { errors: 0, warnings: 0 })}
                    selected={selectedDisplay?.id === display.id
                      || display.memberIds.some((id) => multiSelected.has(id))}
                    highlighted={highlightedId !== null &&
                      display.memberIds.includes(highlightedId)}
                    lit={litInside}
                    litSeq={litState?.latestSeq ?? -1}
                    memberHitCount={display.memberIds.reduce(
                      (sum, id) => sum + (liveHits[id] ?? 0), 0)}
                    liveInactive={mode === "debug" && !liveRunning}
                    liveBadge={litInside && !display.realNodeId}
                    dimmed={(!hideFiltered && isExcluded(display)) ||
                      (neighbourIds !== null && !neighbourIds.has(display.id))}
                    onSelect={selectDisplay}
                    onFocus={focusDisplay}
                    onBudget={setBudget}
                    onDragStart={onNodeDragStart}
                    onHover={setHoverId}
                    onFlashMount={onFlashMount}
                  />
                );
              })}
            </div>
          )}
        </div>

        {selectedDisplay && (
          <SidePanel
            display={selectedDisplay}
            node={selectedDisplay.realNodeId
              ? nodeById.get(selectedDisplay.realNodeId) : undefined}
            mode={mode}
            calls={callsOf(selectedDisplay.realNodeId)}
            calledBy={callersOf(selectedDisplay.realNodeId)}
            members={selectedDisplay.memberIds
              .map((id) => nodeById.get(id))
              .filter((node): node is NonNullable<typeof node> =>
                node !== undefined)}
            handlersInside={selectedNode
              ? (index?.nodes ?? []).filter((node) =>
                node.range.file === selectedNode.range.file
                && (node.kind === "function" || node.kind === "method"))
              : []}
            liveHits={selectedDisplay.realNodeId
              ? liveHits[selectedDisplay.realNodeId] ?? 0 : 0}
            memberLiveHits={selectedDisplay.memberIds.reduce(
              (sum, id) => sum + (liveHits[id] ?? 0), 0)}
            probeResult={probeResult}
            run={selectedDisplay.realNodeId
              ? runById.get(selectedDisplay.realNodeId) : undefined}
            budgetMillis={selectedDisplay.realNodeId
              ? budgets[selectedDisplay.realNodeId] : undefined}
            diff={diffState}
            nodeName={(nodeId) => nodeById.get(nodeId)?.name ?? nodeId}
            onRun={runProbe}
            onSelectNode={(nodeId) => {
              const display = view?.nodes.find(
                (candidate) => candidate.realNodeId === nodeId);
              if (display) selectDisplay(display);
              else {
                setSelectedId(nodeId);
                setSelectedDisplayId(null);
              }
            }}
            onClose={() => {
              setSelectedId(null);
              setSelectedDisplayId(null);
            }}
            onReveal={(nodeId) => {
              if (!isDemo) postToHost({ type: "revealNode", nodeId });
            }}
            onOpenDiff={(nodeId) => {
              if (!isDemo) postToHost({ type: "openDiff", nodeId });
            }}
            onOpenScope={(display) => {
              if (display.drill) changeScope(display.drill);
            }}
            onSetBudget={setBudget}
            onOpenMockEditor={isDemo ? undefined : (nodeId, inputName, jsonText) =>
              postToHost({ type: "openMockEditor", nodeId, inputName, jsonText })}
            mockSync={mockSync}
            mockDefaultView={settings.mockDefaultView}
            breakpointCount={selectedDisplay.realNodeId
              ? breakpointCounts[selectedDisplay.realNodeId] ?? 0
              : undefined}
            onToggleBreakpoint={isDemo ? undefined : (nodeId) =>
              postToHost({ type: "toggleBreakpoint", nodeId })}
            diagnostics={selectedDisplay.realNodeId
              ? diagnosticCounts[selectedDisplay.realNodeId] : undefined}
            scmText={scmSummaryText(scmSummary)}
            semantic={selectedDisplay.realNodeId
              ? semantic[selectedDisplay.realNodeId] : undefined}
            onRequestSemantic={isDemo ? undefined : (nodeId) =>
              postToHost({ type: "requestSemantic", nodeId })}
            timelineHit={scrubEvent
              && scrubEvent.nodeId === selectedDisplay.realNodeId
              ? scrubEvent : undefined}
          />
        )}
        {toast && (
          <div
            className={toast.kind === "error" ? "toast toast-error" : "toast"}
            role={toast.kind === "error" ? "alert" : "status"}
          >
            <span
              className={`codicon ${toast.kind === "error"
                ? "codicon-error" : "codicon-info"}`}
              aria-hidden="true"
            />
            <span className="toast-text">{toast.text}</span>
            <button
              className="icon-button toast-close"
              title="Dismiss"
              aria-label="Dismiss"
              onClick={() => setToast(null)}
            >
              <span className="codicon codicon-close" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
      )}

      {!settingsOpen && mode === "debug"
        && (timeline.length > 0 || liveRunning) && (
        <TimelineBar
          events={filteredTimeline}
          totalEvents={timeline.length}
          dropped={timelineDropped}
          scrubIndex={effectiveScrub}
          playing={replaying}
          selectedCount={multiSelected.size}
          tracked={trackedAtScrub}
          nodeName={(nodeId) => nodeById.get(nodeId)?.name ?? nodeId}
          onScrub={(at) => { setReplaying(false); setScrubIndex(at); }}
          onPlayPause={() => {
            if (!replaying && effectiveScrub === null) setScrubIndex(0);
            setReplaying((playing) => !playing);
          }}
          onStep={(delta) => {
            setReplaying(false);
            const at = (effectiveScrub
              ?? filteredTimeline.length - 1) + delta;
            setScrubIndex(at >= filteredTimeline.length - 1
              ? null : Math.max(0, at));
          }}
          onClear={() => {
            setTimeline([]);
            setTimelineDropped(0);
            setScrubIndex(null);
            setReplaying(false);
          }}
          onClearSelection={() => setMultiSelected(new Set())}
        />
      )}

      <footer className="footer">
        {index ? (
          <>
            <span>
              {view?.nodes.length ?? 0} shown · {index.nodes.length} node(s) ·{" "}
              {index.wires.length} wire(s) · {index.filesScanned} file(s)
            </span>
            <span>indexed in {index.indexMillis} ms</span>
          </>
        ) : (
          <span>No index yet</span>
        )}
        {!settingsOpen && (mode === "debug" || liveRunning) && (
          <span className="state-legend" title="Node state colours">
            <span className="legend-dot legend-live" /> live hit
            <span className="legend-dot legend-selected" /> selected
            <span className="legend-dot legend-error" /> error
            <span className="legend-dot legend-off" /> live off
          </span>
        )}
        {isDemo && <span className="badge" title="Preview data, not a real index">demo data</span>}
        <span className="header-spacer" />
        <span title="Click selects or opens a scope. Double-click focuses the chain. Drag a node to move it, drag the background to pan.">
          click: select/reveal · double-click: open scope/focus chain · drag node: move · drag: pan
        </span>
      </footer>
    </div>
  );
}

