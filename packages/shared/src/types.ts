// Shared shapes between the extension host, the webview, and the fence.
// Plain data only, so every part can read and write the same records.

export type Confidence = "resolved" | "guessed" | "unresolved";
export type GraphMode = "edition" | "debug" | "performance" | "diff";

export interface SourceRange {
  file: string; // workspace-relative path
  startLine: number; // 1-based
  endLine: number;
}

export interface BlockInput {
  name: string;
  typeText: string; // as written in the signature, "unknown" when absent
}

export interface GraphNode {
  id: string;
  name: string;
  kind: "function" | "method" | "route" | "external";
  range: SourceRange;
  entryPoint: boolean;
  inputs: BlockInput[];
  sideEffects: string[]; // e.g. ["file"], ["network"]
  confidence: Confidence;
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
}

export interface NodeRunResult {
  nodeId: string;
  status: "ok" | "error" | "not-run";
  valueText?: string;
  errorText?: string;
  callCount: number;
  selfMillis: number;
}

export interface ProbeResult {
  entryNodeId: string;
  results: NodeRunResult[];
  returnText?: string;
  errorText?: string;
}

// Messages from the webview to the extension host.
export type WebviewMessage =
  | { type: "ready" }
  | { type: "revealNode"; nodeId: string }
  | { type: "probe"; nodeId: string; inputs: Record<string, string> }
  | { type: "startLive" }
  | { type: "stopLive" }
  | { type: "setBudget"; nodeId: string; budgetMillis: number };

// Messages from the extension host to the webview.
export type HostMessage =
  | { type: "index"; index: GraphIndex; budgets: Record<string, number> }
  | { type: "highlightNode"; nodeId: string | null }
  | { type: "probeResult"; result: ProbeResult }
  | { type: "liveEvent"; nodeId: string; atMillis: number }
  | { type: "liveState"; running: boolean; note: string }
  | { type: "error"; message: string };
