// One node on the canvas. Card content changes with the current mode.
// External nodes render as a dashed circle instead of a card.
import type {
  GraphMode, GraphNode, NodeDiff, NodeRunResult,
} from "../../../../shared/src/types";
import { NODE_HEIGHT, NODE_WIDTH } from "../layout";

interface Props {
  node: GraphNode;
  x: number;
  y: number;
  mode: GraphMode;
  calleeNames: string[];
  run: NodeRunResult | undefined;
  diff: NodeDiff | undefined;
  budgetMillis: number | undefined;
  selected: boolean;
  highlighted: boolean;
  lit: boolean;
  dimmed: boolean;
  onSelect: (nodeId: string) => void;
  onFocus: (nodeId: string) => void;
  onBudget: (nodeId: string, budgetMillis: number) => void;
}

const KIND_ICONS: Record<GraphNode["kind"], string> = {
  function: "codicon-symbol-method",
  method: "codicon-symbol-method",
  route: "codicon-globe",
  external: "codicon-link-external",
  component: "codicon-symbol-class",
  store: "codicon-database",
};

export function NodeCard(props: Props) {
  const { node, mode, run } = props;
  const overBudget =
    mode === "performance" &&
    run !== undefined &&
    props.budgetMillis !== undefined &&
    run.selfMillis > props.budgetMillis;
  const hasError = run?.status === "error";

  const classes = [
    "node",
    node.kind === "external" ? "node-external" : "",
    props.selected ? "node-selected" : "",
    props.highlighted ? "node-highlighted" : "",
    props.lit ? "node-lit" : "",
    props.dimmed ? "node-dimmed" : "",
    hasError ? "node-error" : "",
    overBudget ? "node-over-budget" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={classes}
      style={
        node.kind === "external"
          ? // A true circle, centred in the node's layout box.
            {
              left: props.x + (NODE_WIDTH - NODE_HEIGHT) / 2,
              top: props.y,
              width: NODE_HEIGHT,
              height: NODE_HEIGHT,
            }
          : { left: props.x, top: props.y, width: NODE_WIDTH, height: NODE_HEIGHT }
      }
      title={`${node.name} — ${node.range.file}:${node.range.startLine}`}
      onClick={(event) => {
        event.stopPropagation();
        props.onSelect(node.id);
      }}
      onDoubleClick={(event) => {
        event.stopPropagation();
        props.onFocus(node.id);
      }}
    >
      <div className="node-head">
        <span className={`codicon ${KIND_ICONS[node.kind]}`} aria-hidden="true" />
        <span className="node-name">{node.name}</span>
        {node.entryPoint && (
          <span className="badge badge-entry" title="Entry point">
            entry
          </span>
        )}
      </div>

      <div className="node-file">
        {node.range.file}:{node.range.startLine}
      </div>

      {node.confidence !== "resolved" && (
        <div className="node-confidence" title="How sure the index is about this node">
          <span className="codicon codicon-question" aria-hidden="true" /> {node.confidence}
        </div>
      )}

      <div className="node-body">
        {mode === "edition" && <EditionBody {...props} />}
        {mode === "debug" && <DebugBody run={run} lit={props.lit} />}
        {mode === "performance" && <PerformanceBody {...props} overBudget={overBudget} />}
        {mode === "diff" && <DiffBody diff={props.diff} />}
      </div>
    </div>
  );
}

// Edition: who this node calls, and its side effects.
function EditionBody({ calleeNames, node }: Props) {
  return (
    <>
      <div className="node-line" title={calleeNames.join(", ") || "Calls nothing"}>
        {calleeNames.length === 0
          ? "calls nothing"
          : `calls ${calleeNames.slice(0, 2).join(", ")}${calleeNames.length > 2 ? ` +${calleeNames.length - 2}` : ""}`}
      </div>
      {(node.emits?.length ?? 0) > 0 && (
        <div className="node-line" title={`Emits: ${node.emits?.join(", ")}`}>
          emits {node.emits?.slice(0, 2).join(", ")}
          {(node.emits?.length ?? 0) > 2 ? ` +${(node.emits?.length ?? 0) - 2}` : ""}
        </div>
      )}
      {node.sideEffects.length > 0 && (
        <div className="tag-row">
          {node.sideEffects.map((effect) => (
            <span key={effect} className="tag" title={`Side effect: ${effect}`}>
              {effect}
            </span>
          ))}
        </div>
      )}
    </>
  );
}

// Debug: last probe or live value for this node, or its error.
function DebugBody({ run, lit }: { run: NodeRunResult | undefined; lit: boolean }) {
  if (run?.status === "error") {
    return (
      <div className="node-line node-error-text" title={run.errorText}>
        <span className="codicon codicon-error" aria-hidden="true" /> {run.errorText ?? "error"}
      </div>
    );
  }
  if (run?.status === "ok") {
    return (
      <div className="node-line node-value" title={run.valueText}>
        = {run.valueText ?? "ok"}
      </div>
    );
  }
  return <div className="node-line node-muted">{lit ? "running…" : "no probe yet"}</div>;
}

// Performance: call count, own time, and an editable budget in ms.
function PerformanceBody(props: Props & { overBudget: boolean }) {
  const { node, run } = props;
  return (
    <>
      <div className="node-line">
        {run
          ? `${run.callCount} call(s) · ${run.selfMillis.toFixed(1)} ms`
          : "no probe yet"}
        {props.overBudget && (
          <span className="tag tag-warn" title="Self time is over the budget">
            over budget
          </span>
        )}
      </div>
      <label
        className="budget-row"
        title="Budget for this node's own time, in milliseconds"
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        budget
        <input
          type="number"
          min={0}
          step={1}
          value={props.budgetMillis ?? ""}
          placeholder="—"
          onPointerDown={(event) => event.stopPropagation()}
          onChange={(event) => {
            const value = Number(event.target.value);
            if (event.target.value !== "" && Number.isFinite(value) && value >= 0) {
              props.onBudget(node.id, value);
            }
          }}
        />
        ms
      </label>
    </>
  );
}

// Diff: changed or not, with added/removed line counts in the node.
function DiffBody({ diff }: { diff: NodeDiff | undefined }) {
  if (!diff) return <div className="node-line node-muted">no diff data</div>;
  if (!diff.changed) return <div className="node-line node-muted">unchanged</div>;
  return (
    <div className="node-line" title="Lines added and removed inside this node">
      <span className="diff-changed">changed</span>{" "}
      <span className="diff-added">+{diff.added}</span>{" "}
      <span className="diff-removed">−{diff.removed}</span>
    </div>
  );
}
