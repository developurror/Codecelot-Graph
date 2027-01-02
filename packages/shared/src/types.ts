// Shared shapes between the extension host, the webview, and the fence.
// Plain data only, so every part can read and write the same records.

import type { DiffState } from "./diff.js";
import type { GraphSettings } from "./settings.js";
import type { NodeDiagnostics, ScmSummary } from "./surfaces.js";

export type { NodeDiagnostics, ScmSummary } from "./surfaces.js";

export type { GraphSettings } from "./settings.js";

export type { DiffState, FileDiff, NodeDiff, ChangedRange } from "./diff.js";

export type Confidence = "resolved" | "guessed" | "unresolved";
export type GraphMode = "edition" | "debug" | "performance" | "diff";

export interface SourceRange {
  file: string; // workspace-relative path
  startLine: number; // 1-based
  endLine: number;
  // 0-based column of the node name, when known. Live breakpoints
  // use the body position below so arrow functions light correctly.
  startColumn?: number;
  bodyStartLine?: number; // 1-based line where the body begins
  bodyStartColumn?: number; // 0-based column where the body begins
}

export interface BlockInput {
  name: string;
  typeText: string; // as written in the signature, "unknown" when absent
  // Editable JSON mock for structured types (DbPost, Item[], ...),
  // resolved from interface/type declarations in the workspace.
  mockTemplate?: string;
  // Where the type resolved from, or that it could not be found.
  mockNote?: string;
  optional?: boolean; // name?: type
  hasDefault?: boolean; // name = value, so an empty mock omits it
}

export interface GraphNode {
  id: string;
  name: string;
  kind: "function" | "method" | "route" | "external" | "component" | "store";
  range: SourceRange;
  entryPoint: boolean;
  inputs: BlockInput[];
  sideEffects: string[]; // e.g. ["file"], ["network"]
  emits?: string[]; // Vue component events from defineEmits
  confidence: Confidence;
  exported?: boolean;
  defaultExport?: boolean;
  // Class or object a method belongs to, for member-call wiring.
  ownerName?: string;
  // Route nodes: middleware and handler names in registration
  // order, as written ("requireAuth", "upload.single()",
  // "handler (inline)").
  handlerChain?: string[];
}

export interface GraphWire {
  fromId: string;
  toId: string;
  confidence: Confidence;
}

export interface GraphIndex {
  nodes: GraphNode[];
  wires: GraphWire[];
  filesScanned: number;
  indexMillis: number;
  // Files skipped (too large) and other honest indexing notes.
  skippedFiles?: number;
  notes?: string[];
}

export interface NodeRunResult {
  nodeId: string;
  status: "ok" | "error" | "not-run";
  valueText?: string;
  errorText?: string;
  callCount: number;
  selfMillis: number;
  // 95th percentile of per-call durations, when calls were timed.
  selfP95Millis?: number;
}

// Manually dragged node positions, per scope key, then node id.
export type SavedLayouts = Record<
  string, Record<string, { x: number; y: number }>>;

export interface ProbeResult {
  entryNodeId: string;
  results: NodeRunResult[];
  returnText?: string;
  errorText?: string;
}

// One webview surface's view of live state, for Copy diagnostics:
// what the host posted vs what actually rendered/flashed here.
export interface WebviewDiagnostics {
  mode: string;
  scope: string;
  settingsOpen: boolean;
  highlightDurationMs: number;
  liveRunning: boolean;
  scrubIndex: number | null;
  viewport: string;
  hidden: boolean;
  renderCount: number;
  ackCount: number;
  indexNodes: number;
  indexWires: number;
  timelineTotal: number;
  timelineBySide: Record<string, number>;
  liveHitTotal: number;
  liveHitNodes: number;
  unknownHitIds: string[];
  litEntries: { nodeId: string; seq: number; msLeft: number }[];
  flashMounts: number;
  flashMountLatest: string;
  visibleDisplays: {
    id: string; name: string; kind: string; members: number;
    lit: boolean; litSeq: number; memberSample: string[];
  }[];
  errors: string[];
}

// Messages from the webview to the extension host.
export type WebviewMessage =
  | { type: "ready" }
  | { type: "revealNode"; nodeId: string }
  | { type: "probe"; nodeId: string; inputs: Record<string, string> }
  | { type: "startLive"; mode?: "picker" | "configured" }
  | { type: "stopLive"; side?: "backend" | "frontend" }
  | { type: "setBudget"; nodeId: string; budgetMillis: number }
  | { type: "setGrid"; gridOn: boolean }
  | { type: "updateSetting"; key: string; value: unknown }
  | { type: "requestDiff" }
  | { type: "toggleBreakpoint"; nodeId: string }
  | { type: "requestSemantic"; nodeId: string }
  | { type: "openDiff"; nodeId: string }
  | { type: "openMockEditor"; nodeId: string; inputName: string; jsonText: string }
  | {
      type: "saveLayout";
      scopeKey: string;
      positions: Record<string, { x: number; y: number }>;
    }
  | { type: "copyDiagnostics" }
  | {
      type: "diagnosticsReport"; requestId: number;
      report: WebviewDiagnostics;
    }
  // Throttled receipt/render ack: liveEvents received, flash
  // overlays mounted, renders -- host logs it to the Output
  // channel so a dud flash shows which stage stopped.
  | {
      type: "diagnosticsAck";
      receivedBySide: Record<string, number>;
      unknownHitIds: string[];
      flashMounts: number;
      flashMountLatest: string;
      renderCount: number;
      litNow: number;
    };

// Messages from the extension host to the webview.
export type HostMessage =
  | {
      type: "index";
      index: GraphIndex;
      budgets: Record<string, number>;
      layouts: SavedLayouts;
      gridOn: boolean;
      settings: GraphSettings;
    }
  | {
      type: "layoutSaved";
      scopeKey: string;
      positions: Record<string, { x: number; y: number }>;
    }
  | { type: "gridChanged"; gridOn: boolean }
  | { type: "settingsChanged"; settings: GraphSettings }
  | { type: "highlightNode"; nodeId: string | null }
  | { type: "probeResult"; result: ProbeResult }
  | {
      type: "liveEvent"; nodeId: string; atMillis: number;
      // Tracked values at the hit, capped and redacted.
      values?: Record<string, string>;
      // "debugger" when the hit came from the user's own VS Code
      // debug session rather than our CDP live mode.
      source?: "live" | "debugger";
      // Backend and frontend sessions run simultaneously; hits
      // carry their side so lighting/timeline can tag them.
      side?: "backend" | "frontend";
      label?: string;
    }
  | {
      type: "liveState";
      running: boolean;
      note: string;
      // Explicit Stop/reset: clear lit queue, badges, and errors
      // on every surface, not only the one that clicked Stop.
      reset?: boolean;
      // Per-side state when both sessions may run at once.
      sessions?: Record<"backend" | "frontend",
        { running: boolean; failed?: boolean; note: string }>;
      // Any configured side failed: toast reads as error and
      // stays, even while the other side keeps running.
      failed?: boolean;
    }
  | { type: "error"; message: string }
  | { type: "requestDiagnostics"; requestId: number }
  | { type: "diff"; diff: DiffState }
  // Editor breakpoints per node id (VS Code debugger sync).
  | { type: "breakpoints"; counts: Record<string, number> }
  | { type: "diagnostics"; counts: Record<string, NodeDiagnostics> }
  | { type: "scm"; summary: ScmSummary | undefined }
  | {
      type: "semantic"; nodeId: string;
      calls: { name: string; nodeId?: string; detail: string }[];
      note?: string;
    }
  | {
      type: "mockEditorSync";
      nodeId: string;
      inputName: string;
      jsonText: string;
      // Set when the editor text is not valid JSON yet.
      error?: string;
    };
