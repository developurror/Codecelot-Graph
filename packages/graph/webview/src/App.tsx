// Codecelot Graph webview: header, graph canvas, probe panel, footer.
// Talks to the extension host with postMessage; demo data outside VS Code.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DiffState,
  GraphIndex,
  GraphMode,
  HostMessage,
  NodeRunResult,
  ProbeResult,
} from "../../../shared/src/types";
import { NodeCard } from "./components/NodeCard";
import { DiffPanel } from "./components/DiffPanel";
import { ProbePanel, type MockEditorSync } from "./components/ProbePanel";
import { demoBudgets, demoDiff, demoIndex, demoProbeResult } from "./demo";
import { NODE_HEIGHT, NODE_WIDTH, callOrder, chainOf, layoutGraph } from "./layout";
import { getVsCodeApi, postToHost } from "./vscode";

const MODES: { id: GraphMode; label: string; icon: string }[] = [
  { id: "edition", label: "Edition", icon: "codicon-edit" },
  { id: "debug", label: "Debug", icon: "codicon-debug-alt" },
  { id: "performance", label: "Performance", icon: "codicon-pulse" },
  { id: "diff", label: "Diff", icon: "codicon-diff" },
];

const MIN_ZOOM = 0.3;
const MAX_ZOOM = 2;

export default function App() {
  const isDemo = getVsCodeApi() === null;
  const [index, setIndex] = useState<GraphIndex | null>(isDemo ? demoIndex : null);
  const [budgets, setBudgets] = useState<Record<string, number>>(isDemo ? demoBudgets : {});
  const [mode, setMode] = useState<GraphMode>("edition");
  const [search, setSearch] = useState("");
  const [hideFiltered, setHideFiltered] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [probeResult, setProbeResult] = useState<ProbeResult | undefined>(undefined);
  const [diffState, setDiffState] = useState<DiffState | undefined>(
    isDemo ? demoDiff : undefined);
  const [liveRunning, setLiveRunning] = useState(false);
  const [liveNote, setLiveNote] = useState("");
  const [error, setError] = useState("");
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const [litId, setLitId] = useState<string | null>(null);
  const [mockSync, setMockSync] = useState<MockEditorSync | null>(null);
  const mockSyncSeq = useRef(0);

  // Nodes light up one at a time, in the order events arrive.
  const litQueue = useRef<{ nodeId: string; millis: number }[]>([]);
  const litTimer = useRef<number | undefined>(undefined);

  const lightNext = useCallback(() => {
    const next = litQueue.current.shift();
    if (!next) {
      litTimer.current = undefined;
      setLitId(null);
      return;
    }
    setLitId(next.nodeId);
    litTimer.current = window.setTimeout(lightNext, next.millis);
  }, []);

  const enqueueLit = useCallback(
    (nodeIds: string[], millis: number) => {
      for (const nodeId of nodeIds) litQueue.current.push({ nodeId, millis });
      if (litTimer.current === undefined) lightNext();
    },
    [lightNext],
  );

  const applyProbeResult = useCallback(
    (result: ProbeResult) => {
      setProbeResult(result);
      // Light the chain in the order the nodes ran.
      enqueueLit(
        result.results.filter((entry) => entry.status !== "not-run").map((entry) => entry.nodeId),
        350,
      );
    },
    [enqueueLit],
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
          break;
        case "highlightNode":
          setHighlightedId(message.nodeId);
          if (message.nodeId) setSelectedId(message.nodeId);
          break;
        case "probeResult":
          applyProbeResult(message.result);
          break;
        case "liveEvent":
          enqueueLit([message.nodeId], 600);
          break;
        case "liveState":
          setLiveRunning(message.running);
          setLiveNote(message.note);
          break;
        case "error":
          setError(message.message);
          break;
        case "diff":
          setDiffState(message.diff);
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
  }, [isDemo, applyProbeResult, enqueueLit]);

  // Demo live mode: walk the export chain on a timer.
  useEffect(() => {
    if (!isDemo || !liveRunning || !index) return;
    const entry = index.nodes.find((node) => node.entryPoint) ?? index.nodes[0];
    if (!entry) return;
    const order = callOrder(index, entry.id);
    let step = 0;
    const timer = window.setInterval(() => {
      enqueueLit([order[step % order.length]], 600);
      step += 1;
    }, 700);
    return () => window.clearInterval(timer);
  }, [isDemo, liveRunning, index, enqueueLit]);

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

  const query = search.trim().toLowerCase();
  const matchCount = query
    ? (index?.nodes.filter((node) => node.name.toLowerCase().includes(query)).length ?? 0)
    : (index?.nodes.length ?? 0);

  // A node is excluded when search or a focused chain leaves it out.
  // Excluded nodes hide entirely when hideFiltered is on, else they dim.
  const isExcluded = (nodeId: string, name: string) =>
    (query !== "" && !name.toLowerCase().includes(query)) ||
    (focusChain !== null && !focusChain.has(nodeId));
  const isDimmed = (nodeId: string, name: string) =>
    !hideFiltered && isExcluded(nodeId, name);

  const visibleIndex = useMemo(() => {
    if (!index || !hideFiltered || (query === "" && focusChain === null)) return index;
    const nodes = index.nodes.filter((node) => !isExcluded(node.id, node.name));
    const visibleIds = new Set(nodes.map((node) => node.id));
    const wires = index.wires.filter(
      (wire) => visibleIds.has(wire.fromId) && visibleIds.has(wire.toId));
    return { ...index, nodes, wires };
    // isExcluded reads query and focusChain, both listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, hideFiltered, query, focusChain]);
  const layout = useMemo(
    () => (visibleIndex ? layoutGraph(visibleIndex) : null), [visibleIndex]);
  const placedById = useMemo(
    () => new Map((layout?.placed ?? []).map((placed) => [placed.node.id, placed])),
    [layout],
  );

  const selectNode = (nodeId: string) => {
    setSelectedId(nodeId);
    // Diff mode opens the diff editor; other modes reveal the code.
    if (mode === "diff") {
      if (!isDemo) postToHost({ type: "openDiff", nodeId });
    } else {
      postToHost({ type: "revealNode", nodeId });
    }
  };

  const changeMode = (next: GraphMode) => {
    setMode(next);
    if (next === "diff" && !isDemo) postToHost({ type: "requestDiff" });
  };

  const toggleFocus = (nodeId: string) =>
    setFocusId((current) => (current === nodeId ? null : nodeId));

  const runProbe = (nodeId: string, inputs: Record<string, string>) => {
    if (isDemo) {
      window.setTimeout(() => applyProbeResult(demoProbeResult(nodeId)), 150);
    } else {
      postToHost({ type: "probe", nodeId, inputs });
    }
  };

  const toggleLive = () => {
    if (isDemo) {
      setLiveRunning((running) => !running);
      setLiveNote(liveRunning ? "" : "Demo live events");
    } else {
      postToHost(liveRunning ? { type: "stopLive" } : { type: "startLive" });
    }
  };

  const setBudget = (nodeId: string, budgetMillis: number) => {
    setBudgets((old) => ({ ...old, [nodeId]: budgetMillis }));
    postToHost({ type: "setBudget", nodeId, budgetMillis });
  };

  const changeZoom = (factor: number) =>
    setZoom((current) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, current * factor)));

  // Pan by dragging the canvas background.
  const drag = useRef<{ startX: number; startY: number; panX: number; panY: number } | null>(null);
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest(".node, button, input, select")) return;
    drag.current = { startX: event.clientX, startY: event.clientY, panX: pan.x, panY: pan.y };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    setPan({
      x: drag.current.panX + event.clientX - drag.current.startX,
      y: drag.current.panY + event.clientY - drag.current.startY,
    });
  };
  const endDrag = () => {
    drag.current = null;
  };

  // Wheel zoom. Attached natively so the page itself does not scroll.
  const viewportRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      changeZoom(event.deltaY < 0 ? 1.1 : 0.9);
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, []);

  const selectedNode = selectedId ? nodeById.get(selectedId) : undefined;

  return (
    <div className="app">
      <header className="header">
        <OcelotMark />
        <span className="header-title">Codecelot Graph</span>
        <nav className="mode-buttons" aria-label="Graph mode">
          {MODES.map((entry) => (
            <button
              key={entry.id}
              className={mode === entry.id ? "mode-button mode-button-active" : "mode-button"}
              title={`${entry.label} mode`}
              onClick={() => changeMode(entry.id)}
            >
              <span className={`codicon ${entry.icon}`} aria-hidden="true" /> {entry.label}
            </button>
          ))}
        </nav>
        <span className="header-spacer" />
        <button
          className={liveRunning ? "live-button live-button-running" : "live-button"}
          title={liveRunning ? "Stop live highlighting" : "Highlight nodes as they run"}
          onClick={toggleLive}
        >
          <span
            className={`codicon ${liveRunning ? "codicon-debug-stop" : "codicon-debug-start"}`}
            aria-hidden="true"
          />{" "}
          {liveRunning ? "Stop live" : "Start live"}
        </button>
      </header>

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
            {matchCount}/{index?.nodes.length ?? 0}
          </span>
        )}
        {focusId && (
          <button
            className="toolbar-button"
            title="Show the whole graph again (Esc)"
            onClick={() => setFocusId(null)}
          >
            <span className="codicon codicon-clear-all" aria-hidden="true" /> Clear focus
          </button>
        )}
        {liveNote && <span className="toolbar-note">{liveNote}</span>}
        <span className="header-spacer" />
        <div className="zoom-controls">
          <button className="icon-button" title="Zoom out" aria-label="Zoom out" onClick={() => changeZoom(0.85)}>
            <span className="codicon codicon-zoom-out" aria-hidden="true" />
          </button>
          <span className="zoom-label">{Math.round(zoom * 100)}%</span>
          <button className="icon-button" title="Zoom in" aria-label="Zoom in" onClick={() => changeZoom(1.18)}>
            <span className="codicon codicon-zoom-in" aria-hidden="true" />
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
            <span className="codicon codicon-screen-full" aria-hidden="true" />
          </button>
        </div>
      </div>

      {error && (
        <div className="error-banner" role="alert">
          <span className="codicon codicon-error" aria-hidden="true" /> {error}
          <button
            className="icon-button"
            title="Dismiss"
            aria-label="Dismiss"
            onClick={() => setError("")}
          >
            <span className="codicon codicon-close" aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="main">
        <div
          className="viewport"
          ref={viewportRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          {!index || !layout ? (
            <div className="empty-state">Waiting for index…</div>
          ) : index.nodes.length === 0 ? (
            <div className="empty-state">No nodes found.</div>
          ) : (
            <div
              className="canvas"
              style={{
                width: layout.width,
                height: layout.height,
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              }}
            >
              <svg className="wires" width={layout.width} height={layout.height}>
                <defs>
                  <marker
                    id="wire-arrow"
                    viewBox="0 0 10 10"
                    refX="9"
                    refY="5"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 0 L 10 5 L 0 10 z" className="wire-arrow-head" />
                  </marker>
                </defs>
                {(visibleIndex?.wires ?? []).map((wire) => {
                  const from = placedById.get(wire.fromId);
                  const to = placedById.get(wire.toId);
                  if (!from || !to) return null;
                  // External nodes are circles centred in their box.
                  const x1 =
                    from.node.kind === "external"
                      ? from.x + (NODE_WIDTH + NODE_HEIGHT) / 2
                      : from.x + NODE_WIDTH;
                  const y1 = from.y + NODE_HEIGHT / 2;
                  const x2 =
                    to.node.kind === "external" ? to.x + (NODE_WIDTH - NODE_HEIGHT) / 2 : to.x;
                  const y2 = to.y + NODE_HEIGHT / 2;
                  const bend = Math.max(32, Math.abs(x2 - x1) / 2);
                  const dimmed =
                    isDimmed(wire.fromId, from.node.name) || isDimmed(wire.toId, to.node.name);
                  return (
                    <path
                      key={`${wire.fromId}->${wire.toId}`}
                      className={[
                        "wire",
                        wire.confidence !== "resolved" ? "wire-guessed" : "",
                        dimmed ? "wire-dimmed" : "",
                        litId === wire.toId ? "wire-lit" : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      d={`M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`}
                      markerEnd="url(#wire-arrow)"
                    />
                  );
                })}
              </svg>
              {layout.placed.map(({ node, x, y }) => (
                <NodeCard
                  key={node.id}
                  node={node}
                  x={x}
                  y={y}
                  mode={mode}
                  calleeNames={calleeNames.get(node.id) ?? []}
                  run={runById.get(node.id)}
                  diff={diffState?.nodes[node.id]}
                  budgetMillis={budgets[node.id]}
                  selected={selectedId === node.id}
                  highlighted={highlightedId === node.id}
                  lit={litId === node.id}
                  dimmed={isDimmed(node.id, node.name)}
                  onSelect={selectNode}
                  onFocus={toggleFocus}
                  onBudget={setBudget}
                />
              ))}
            </div>
          )}
        </div>

        {selectedNode && mode === "diff" && (
          <DiffPanel
            node={selectedNode}
            diff={diffState}
            onOpenDiff={(nodeId) => {
              if (!isDemo) postToHost({ type: "openDiff", nodeId });
            }}
            onClose={() => setSelectedId(null)}
          />
        )}
        {selectedNode && mode !== "diff" && (
          <ProbePanel
            node={selectedNode}
            result={probeResult}
            nodeName={(nodeId) => nodeById.get(nodeId)?.name ?? nodeId}
            onRun={runProbe}
            onSelect={selectNode}
            onClose={() => setSelectedId(null)}
            onOpenMockEditor={isDemo ? undefined : (nodeId, inputName, jsonText) =>
              postToHost({ type: "openMockEditor", nodeId, inputName, jsonText })}
            mockSync={mockSync}
          />
        )}
      </div>

      <footer className="footer">
        {index ? (
          <>
            <span>
              {index.nodes.length} node(s) · {index.wires.length} wire(s) · {index.filesScanned}{" "}
              file(s)
            </span>
            <span>indexed in {index.indexMillis} ms</span>
          </>
        ) : (
          <span>No index yet</span>
        )}
        {isDemo && <span className="badge" title="Preview data, not a real index">demo data</span>}
        <span className="header-spacer" />
        <span title="Click selects and reveals the code. Double-click focuses the chain.">
          click: reveal · double-click: focus chain · drag: pan
        </span>
      </footer>
    </div>
  );
}

// Small ocelot mark: spotted cat head, drawn inline.
function OcelotMark() {
  return (
    <svg className="ocelot-mark" viewBox="0 0 32 32" aria-hidden="true">
      <path d="M6 4 L12 9 M26 4 L20 9" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
      <circle cx="16" cy="17" r="11" fill="none" stroke="currentColor" strokeWidth="2" />
      <circle cx="11.5" cy="15" r="1.4" fill="currentColor" />
      <circle cx="20.5" cy="15" r="1.4" fill="currentColor" />
      <path d="M14 20.5 Q16 22.5 18 20.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="8.5" cy="20" r="1.1" fill="currentColor" opacity="0.7" />
      <circle cx="23.5" cy="20" r="1.1" fill="currentColor" opacity="0.7" />
      <circle cx="16" cy="9.5" r="1.1" fill="currentColor" opacity="0.7" />
    </svg>
  );
}
