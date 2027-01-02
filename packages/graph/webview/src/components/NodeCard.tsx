// One node on the canvas. Card content changes with the current mode.
// External nodes render as a dashed circle; scope groups and files as
// container cards; outside-scope stubs dashed. Itemed header strip
// per kind, like the standalone Codecelot graph.
import { useEffect } from "react";
import type {
  GraphMode, GraphNode, NodeDiff, NodeRunResult,
} from "../../../../shared/src/types";
import type { DisplayNode } from "../../../../shared/src/scope";
import { NODE_HEIGHT, NODE_WIDTH } from "../layout";

interface Props {
  display: DisplayNode;
  // The real node behind the card, when it stands for exactly one.
  node: GraphNode | undefined;
  x: number;
  y: number;
  width?: number;
  mode: GraphMode;
  calleeNames: string[];
  run: NodeRunResult | undefined;
  diff: NodeDiff | undefined;
  // Aggregates for group/file cards.
  changedCount: number;
  changedFileCount?: number;
  budgetMillis: number | undefined;
  // Editor breakpoints inside this card (VS Code debugger sync).
  breakpointCount?: number;
  diagnostics?: { errors: number; warnings: number };
  selected: boolean;
  highlighted: boolean;
  lit: boolean;
  // Latest hit sequence inside this card; keys the flash overlay
  // so a group re-pulses on every member hit, even while the lit
  // class never leaves during a burst.
  litSeq?: number;
  // Live hits inside this card this session (durable feedback
  // after the flash itself has expired).
  memberHitCount?: number;
  // Debug mode with live monitoring off: muted 4th state.
  liveInactive?: boolean;
  // A member lit up while this card stands for many nodes.
  liveBadge: boolean;
  dimmed: boolean;
  onSelect: (display: DisplayNode, shiftKey?: boolean) => void;
  onFocus: (display: DisplayNode) => void;
  onBudget: (nodeId: string, budgetMillis: number) => void;
  onDragStart: (display: DisplayNode, event: React.PointerEvent) => void;
  onHover: (displayId: string | null) => void;
  // Diagnostics: flash overlay actually mounted (keyed by seq).
  onFlashMount?: (displayId: string, seq: number) => void;
}

// Flash overlay; reports its mount for diagnostics, so a dud
// flash shows whether rendering ever happened.
function FlashOverlay(props: {
  displayId: string; seq: number;
  onMount?: (displayId: string, seq: number) => void;
}) {
  const { displayId, seq, onMount } = props;
  useEffect(() => { onMount?.(displayId, seq); }, [displayId, seq, onMount]);
  return <span className="node-flash" aria-hidden="true" />;
}

const KIND_ICONS: Record<DisplayNode["kind"], string> = {
  function: "codicon-symbol-method",
  method: "codicon-symbol-method",
  route: "codicon-globe",
  external: "codicon-link-external",
  component: "codicon-symbol-class",
  store: "codicon-database",
  group: "codicon-folder",
  file: "codicon-file-code",
};

export function NodeCard(props: Props) {
  const { display, node, mode, run } = props;
  const isExternal = display.kind === "external";
  const overBudget =
    mode === "performance" &&
    run !== undefined &&
    props.budgetMillis !== undefined &&
    run.selfMillis > props.budgetMillis;
  const hasError = run?.status === "error";

  const classes = [
    "node",
    `node-kind-${display.kind}`,
    isExternal ? "node-external" : "",
    display.edge ? "node-edge" : "",
    props.selected ? "node-selected" : "",
    props.highlighted ? "node-highlighted" : "",
    props.lit ? "node-lit" : "",
    props.liveInactive && !props.lit && !props.selected
      ? "node-live-inactive" : "",
    props.dimmed ? "node-dimmed" : "",
    hasError ? "node-error" : "",
    run?.status === "ok" ? "node-run-ok" : "",
    overBudget ? "node-over-budget" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={classes}
      style={{
        left: props.x, top: props.y,
        width: props.width ?? NODE_WIDTH, height: NODE_HEIGHT,
      }}
      title={`${display.name} — ${display.subtitle}${
        props.liveInactive ? " · live monitoring off" : ""}${
        display.drill ? " · click to open" : ""} · drag to move`}
      onPointerDown={(event) => props.onDragStart(display, event)}
      onMouseEnter={() => props.onHover(display.id)}
      onMouseLeave={() => props.onHover(null)}
      onClick={(event) => {
        event.stopPropagation();
        props.onSelect(display, event.shiftKey);
      }}
      onDoubleClick={(event) => {
        event.stopPropagation();
        props.onFocus(display);
      }}
    >
      {props.lit && (
        <FlashOverlay
          key={props.litSeq ?? 0}
          displayId={display.id}
          seq={props.litSeq ?? 0}
          onMount={props.onFlashMount}
        />
      )}
      {isExternal ? (
        <ExternalBody {...props} />
      ) : (
        <>
          <div className="node-head">
            <span className={`codicon ${KIND_ICONS[display.kind]}`} aria-hidden="true" />
            <span className="node-name">{display.name}</span>
            {display.entryPoint && (
              <span className="badge badge-entry" title="Entry point">
                entry
              </span>
            )}
            {(props.diagnostics?.errors ?? 0) > 0 && (
              <span className="badge badge-diagnostic-error"
                title={`${props.diagnostics?.errors} error(s) from the language server`}>
                ✖ {props.diagnostics?.errors}
              </span>
            )}
            {(props.diagnostics?.warnings ?? 0) > 0 && (
              <span className="badge badge-diagnostic-warning"
                title={`${props.diagnostics?.warnings} warning(s) from the language server`}>
                ⚠ {props.diagnostics?.warnings}
              </span>
            )}
            {(props.breakpointCount ?? 0) > 0 && (
              <span
                className="badge badge-breakpoint"
                title={`${props.breakpointCount} editor breakpoint(s) inside`}
              >
                ● {props.breakpointCount}
              </span>
            )}
            {props.liveBadge && (
              <span className="badge badge-live" title="A node inside is running live">
                live
              </span>
            )}
            <span className="node-kind-label">{display.kind}</span>
          </div>

          <div className="node-file">{display.subtitle}</div>

          {node && (node.inputs.length > 0 || (node.emits?.length ?? 0) > 0) && (
            <div className="node-io">
              {node.inputs.length > 0 && (
                <div
                  className="node-io-row"
                  title={node.inputs.map((input) => `${input.name}: ${input.typeText}`).join(", ")}
                >
                  <span className="node-io-dir">in</span>
                  {node.inputs.map((input) => `${input.name}: ${input.typeText}`).join(", ")}
                </div>
              )}
              {(node.emits?.length ?? 0) > 0 && (
                <div className="node-io-row" title={`Emits: ${node.emits?.join(", ")}`}>
                  <span className="node-io-dir">out</span>
                  {node.emits?.join(", ")}
                </div>
              )}
            </div>
          )}

          {display.confidence !== "resolved" && (
            <div className="node-confidence" title="How sure the index is about this node">
              <span className="codicon codicon-question" aria-hidden="true" />{" "}
              {display.confidence}
            </div>
          )}

          <div className="node-body">
            {node ? (
              <>
                {mode === "edition" && <EditionBody {...props} node={node} />}
                {mode === "debug" && <DebugBody run={run} lit={props.lit} />}
                {mode === "performance" && (
                  <PerformanceBody {...props} node={node} overBudget={overBudget} />
                )}
                {mode === "diff" && <DiffBody diff={props.diff} />}
              </>
            ) : (
              <GroupBody {...props} />
            )}
          </div>
        </>
      )}
    </div>
  );
}

// External caller/callee, Luna style: purple-ringed circle with an
// icon, the full name under it, and a small translucent detail card
// (where it is, what it calls, how sure the index is).
function ExternalBody({ display, calleeNames, liveBadge }: Props) {
  return (
    <div className="external-stack">
      <div className="external-circle">
        <span className={`codicon ${KIND_ICONS.external}`} aria-hidden="true" />
        {display.entryPoint && (
          <span className="badge badge-entry external-entry" title="Entry point">
            entry
          </span>
        )}
        {liveBadge && (
          <span className="badge badge-live external-entry" title="Running live">
            live
          </span>
        )}
      </div>
      <div className="external-name">{display.name}</div>
      <div className="external-detail">
        <div className="external-detail-line" title={display.subtitle}>
          {display.subtitle}
        </div>
        {calleeNames.length > 0 && (
          <div className="external-detail-line" title={calleeNames.join(", ")}>
            calls {calleeNames.join(", ")}
          </div>
        )}
        {display.confidence !== "resolved" && (
          <div className="node-confidence" title="How sure the index is about this node">
            <span className="codicon codicon-question" aria-hidden="true" />{" "}
            {display.confidence}
          </div>
        )}
      </div>
    </div>
  );
}

// Group/file card: member counts, side effects, diff aggregate.
function GroupBody({ display, mode, changedCount, changedFileCount, lit, liveBadge, memberHitCount }: Props) {
  return (
    <>
      <div className="node-line node-muted">
        {mode === "diff"
          ? changedCount > 0
            ? `${changedCount} changed node(s) inside`
            : (changedFileCount ?? 0) > 0
              ? `${changedFileCount} changed file(s) inside · outside nodes`
              : "unchanged inside"
          : lit || liveBadge
            ? "running inside…"
            : (memberHitCount ?? 0) > 0
              ? `${memberHitCount} live hit(s) inside this session`
              : display.edge
              ? "outside this scope · click to open"
              : "click to open"}
      </div>
      {display.sideEffects.length > 0 && (
        <div className="tag-row">
          {display.sideEffects.map((effect) => (
            <span key={effect} className="tag" title={`Side effect: ${effect}`}>
              {effect}
            </span>
          ))}
        </div>
      )}
    </>
  );
}

// Edition: who this node calls, and its side effects.
function EditionBody({ calleeNames, node }: Props & { node: GraphNode }) {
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
function PerformanceBody(
  props: Props & { node: GraphNode; overBudget: boolean },
) {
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
