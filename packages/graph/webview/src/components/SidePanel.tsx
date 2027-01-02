// Side panel for the current selection. Content follows the tab
// and the node kind (shared panelKindFor): probe only where a
// probe can run, handler chain for routes, about in Edition,
// measured/budget in Performance, changes in Diff, inside-summary
// for groups and files. No inapplicable controls.
import { useEffect, useState } from "react";
import type {
  DiffState, GraphMode, GraphNode, NodeRunResult, ProbeResult,
} from "../../../../shared/src/types";
import type { DisplayNode } from "../../../../shared/src/scope";
import { panelKindFor, routeMockParams } from "../../../../shared/src/panel";
import { memberDiffSummary } from "../../../../shared/src/diff";
import { ProbePanel, ProbeResultView, type MockEditorSync } from "./ProbePanel";

export const MODE_COLORS: Record<GraphMode, string> = {
  edition: "#82b4e0",
  debug: "#e06c6c",
  performance: "#e0a83e",
  diff: "#8b7cf6",
};

interface Props {
  display: DisplayNode;
  node: GraphNode | undefined;
  mode: GraphMode;
  calls: GraphNode[];
  calledBy: GraphNode[];
  members: GraphNode[];
  handlersInside: GraphNode[];
  liveHits: number;
  memberLiveHits: number;
  probeResult: ProbeResult | undefined;
  run: NodeRunResult | undefined;
  budgetMillis: number | undefined;
  diff: DiffState | undefined;
  nodeName: (nodeId: string) => string;
  onRun: (nodeId: string, inputs: Record<string, string>) => void;
  onSelectNode: (nodeId: string) => void;
  onClose: () => void;
  onReveal: (nodeId: string) => void;
  onOpenDiff: (nodeId: string) => void;
  onOpenScope: (display: DisplayNode) => void;
  onSetBudget: (nodeId: string, budgetMillis: number) => void;
  onOpenMockEditor?: (nodeId: string, inputName: string, jsonText: string) => void;
  mockSync?: MockEditorSync | null;
  mockDefaultView?: "form" | "json";
  // Timeline hit being scrubbed, when it belongs to this node.
  timelineHit?: { atMillis: number; kind: string; values?: Record<string, string> };
  // Editor breakpoints inside this node (VS Code debugger sync).
  breakpointCount?: number;
  onToggleBreakpoint?: (nodeId: string) => void;
  diagnostics?: { errors: number; warnings: number };
  scmText?: string;
  semantic?: {
    calls: { name: string; nodeId?: string; detail: string }[];
    note?: string;
  };
  onRequestSemantic?: (nodeId: string) => void;
}

function Section({ title, children }: {
  title: string; children: React.ReactNode;
}) {
  return (
    <>
      <div className="probe-section">{title}</div>
      {children}
    </>
  );
}

function Row({ label, value, title }: {
  label: string; value: React.ReactNode; title?: string;
}) {
  return (
    <div className="panel-row" title={title}>
      <span className="panel-row-label">{label}</span>
      <span className="panel-row-value">{value}</span>
    </div>
  );
}

function NodeList({ nodes, empty, onSelectNode }: {
  nodes: GraphNode[];
  empty: string;
  onSelectNode: (nodeId: string) => void;
}) {
  if (nodes.length === 0) return <div className="node-muted">{empty}</div>;
  return (
    <ul className="probe-results">
      {nodes.slice(0, 20).map((node) => (
        <li key={node.id}>
          <button
            className="probe-result-row"
            title={`${node.range.file}:${node.range.startLine}`}
            onClick={() => onSelectNode(node.id)}
          >
            <span className="probe-result-name">{node.name}</span>
            <span className="probe-result-value">{node.kind}</span>
          </button>
        </li>
      ))}
      {nodes.length > 20 && (
        <li className="node-muted">…and {nodes.length - 20} more</li>
      )}
    </ul>
  );
}

// Mock req/res probe for a route: params/query/body/headers as
// JSON objects, captured status and body come back as the result.
function RouteProbe({ node, result, nodeName, onRun, onSelectNode }: {
  node: GraphNode;
  result: ProbeResult | undefined;
  nodeName: (nodeId: string) => string;
  onRun: (nodeId: string, inputs: Record<string, string>) => void;
  onSelectNode: (nodeId: string) => void;
}) {
  const [fields, setFields] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState("");
  useEffect(() => {
    setFields({
      params: JSON.stringify(routeMockParams(node.name), null, 2),
      query: "{}",
      body: "{}",
      headers: "{}",
    });
    setFormError("");
  }, [node]);
  const run = () => {
    for (const [name, text] of Object.entries(fields)) {
      try {
        const parsed = JSON.parse(text || "{}") as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("must be a JSON object");
        }
      } catch (error) {
        setFormError(`${name}: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    setFormError("");
    onRun(node.id, fields);
  };
  return (
    <>
      <Section title="Mock request">
        {Object.keys(fields).map((name) => (
          <div key={name} className="probe-field">
            <span className="probe-field-name">
              req.{name} <span className="probe-field-type">JSON object</span>
            </span>
            <textarea
              className="probe-json"
              rows={Math.min(8, (fields[name] ?? "").split("\n").length + 1)}
              value={fields[name] ?? ""}
              spellCheck={false}
              title={`Mock req.${name} as a JSON object`}
              onChange={(event) =>
                setFields((old) => ({ ...old, [name]: event.target.value }))}
            />
          </div>
        ))}
        {formError && (
          <div className="probe-error" role="alert">
            <span className="codicon codicon-error" aria-hidden="true" /> {formError}
          </div>
        )}
        <button
          className="primary-button panel-cta"
          title="Run the handler chain with this mock request; the response status and body are captured"
          onClick={run}
        >
          <span className="codicon codicon-debug-start" aria-hidden="true" />{" "}
          Probe handler with mock req/res
        </button>
      </Section>
      {result && (
        <ProbeResultView
          node={node}
          result={result}
          nodeName={nodeName}
          onSelect={onSelectNode}
        />
      )}
    </>
  );
}

export function SidePanel(props: Props) {
  const { display, node, mode } = props;
  const kind = panelKindFor(mode, display.kind);
  const [budgetText, setBudgetText] = useState("");
  useEffect(() => {
    setBudgetText(props.budgetMillis !== undefined
      ? String(props.budgetMillis) : "");
  }, [props.budgetMillis, node?.id]);

  // Probe panel owns its whole aside (form state lives there).
  if (kind === "probe" && node) {
    return (
      <ProbePanel
        node={node}
        result={props.probeResult}
        nodeName={props.nodeName}
        onRun={props.onRun}
        onSelect={props.onSelectNode}
        onClose={props.onClose}
        onOpenMockEditor={props.onOpenMockEditor}
        mockSync={props.mockSync}
        mockDefaultView={props.mockDefaultView}
      />
    );
  }

  const title = node?.name ?? display.name;
  const subtitle = node
    ? `${node.range.file}:${node.range.startLine}–${node.range.endLine}`
    : display.subtitle;
  const changedMembers = props.members.filter(
    (member) => props.diff?.nodes[member.id]?.changed);
  const memberSummary = memberDiffSummary(props.diff, props.members);
  const nodeDiff = node ? props.diff?.nodes[node.id] : undefined;
  const fileDiff = node
    ? props.diff?.files.find((file) => file.file === node.range.file)
    : undefined;
  const measuredMillis = props.run?.selfP95Millis ?? props.run?.selfMillis;
  const overBudget = measuredMillis !== undefined
    && props.budgetMillis !== undefined
    && measuredMillis > props.budgetMillis;

  return (
    <aside
      className="probe-panel"
      style={{ "--panelColor": MODE_COLORS[mode] } as React.CSSProperties}
    >
      <div className="probe-head">
        <span className="probe-title" title={subtitle}>{title}</span>
        <button
          className="icon-button"
          title="Close panel"
          onClick={props.onClose}
          aria-label="Close panel"
        >
          <span className="codicon codicon-close" aria-hidden="true" />
        </button>
      </div>
      <div className="probe-file">{subtitle}</div>

      {props.timelineHit && (
        <Section title="Timeline hit">
          <Row label="when"
            value={new Date(props.timelineHit.atMillis).toLocaleTimeString()} />
          <Row label="source" value={props.timelineHit.kind} />
          {Object.entries(props.timelineHit.values ?? {}).map(([name, value]) => (
            <Row key={name} label={name} value={value} title={value} />
          ))}
          {!props.timelineHit.values && (
            <div className="node-muted">No tracked values captured at this hit.</div>
          )}
        </Section>
      )}

      {kind === "route" && node && (
        <>
          <Section title="Handler chain">
            {(node.handlerChain ?? []).length === 0 ? (
              <div className="node-muted">
                No middleware or handler names read from the registration.
              </div>
            ) : (
              <ul className="probe-results">
                {(node.handlerChain ?? []).map((entry, at) => (
                  <li key={`${entry}-${at}`} className="panel-chain-row">
                    <span className="panel-chain-index">{at + 1}</span>
                    <span>{entry}</span>
                    <span className="probe-result-value">
                      {at === (node.handlerChain?.length ?? 0) - 1
                        ? "handler" : "middleware"}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section title="Calls">
            <NodeList nodes={props.calls} empty="No resolved calls."
              onSelectNode={props.onSelectNode} />
          </Section>
          <Section title="Live">
            <Row label="hits this session" value={props.liveHits} />
          </Section>
          <RouteProbe
            node={node}
            result={props.probeResult}
            nodeName={props.nodeName}
            onRun={props.onRun}
            onSelectNode={props.onSelectNode}
          />
        </>
      )}

      {kind === "handlers" && node && (
        <>
          <Section title="About">
            <Row label="kind" value={node.kind} />
            <Row label="entry" value={node.entryPoint ? "yes" : "no"} />
            {(node.emits?.length ?? 0) > 0 && (
              <Row label="emits" value={node.emits?.join(", ")} />
            )}
          </Section>
          <Section title="Probeable functions inside">
            <NodeList
              nodes={props.handlersInside}
              empty="No functions indexed in this file."
              onSelectNode={props.onSelectNode}
            />
          </Section>
          <button
            className="primary-button panel-cta"
            title="Reveal this node in the editor"
            onClick={() => props.onReveal(node.id)}
          >
            <span className="codicon codicon-go-to-file" aria-hidden="true" />{" "}
            Reveal in editor
          </button>
        </>
      )}

      {kind === "about" && node && (
        <>
          <Section title="About">
            <Row label="kind" value={node.kind} />
            <Row label="entry" value={node.entryPoint ? "yes" : "no"} />
            <Row label="confidence" value={node.confidence} />
            {node.sideEffects.length > 0 && (
              <Row label="side effects" value={node.sideEffects.join(", ")} />
            )}
            {(node.handlerChain?.length ?? 0) > 0 && (
              <Row label="handler chain"
                value={node.handlerChain?.join(" → ")} />
            )}
            {props.breakpointCount !== undefined && (
              <Row label="editor breakpoints" value={props.breakpointCount} />
            )}
            {props.diagnostics
              && (props.diagnostics.errors > 0
                || props.diagnostics.warnings > 0) && (
              <Row label="diagnostics"
                value={`${props.diagnostics.errors} error(s), ` +
                  `${props.diagnostics.warnings} warning(s)`} />
            )}
          </Section>
          <Section title="Calls">
            <NodeList nodes={props.calls} empty="Calls nothing indexed."
              onSelectNode={props.onSelectNode} />
          </Section>
          <Section title="Called by">
            <NodeList nodes={props.calledBy} empty="No indexed callers."
              onSelectNode={props.onSelectNode} />
          </Section>
          {props.onRequestSemantic && (
            <Section title="Semantic calls (VS Code / LSP)">
              {props.semantic ? (
                props.semantic.calls.length ? (
                  <ul className="probe-results">
                    {props.semantic.calls.map((call, at) => (
                      <li key={`${call.name}-${at}`}>
                        <button
                          className="probe-result-row"
                          title={call.detail}
                          disabled={!call.nodeId}
                          onClick={() => call.nodeId
                            && props.onSelectNode(call.nodeId)}
                        >
                          <span className="probe-result-name">{call.name}</span>
                          <span className="probe-result-value">{call.detail}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="node-muted">
                    {props.semantic.note ?? "No outgoing calls reported."}
                  </div>
                )
              ) : (
                <button
                  className="toolbar-button"
                  title="Ask VS Code's language server for resolved outgoing calls"
                  onClick={() => props.onRequestSemantic?.(node.id)}
                >
                  Ask VS Code (call hierarchy)
                </button>
              )}
            </Section>
          )}
          <button
            className="primary-button panel-cta"
            title="Reveal this node in the editor"
            onClick={() => props.onReveal(node.id)}
          >
            <span className="codicon codicon-go-to-file" aria-hidden="true" />{" "}
            Reveal in editor
          </button>
          {props.onToggleBreakpoint && (
            <button
              className="toolbar-button panel-cta"
              title="Toggle a VS Code breakpoint at this node's body; it shows in the editor gutter and the Run and Debug view"
              onClick={() => props.onToggleBreakpoint?.(node.id)}
            >
              <span className="codicon codicon-debug-breakpoint" aria-hidden="true" />{" "}
              Toggle breakpoint
            </button>
          )}
        </>
      )}

      {kind === "performance" && node && (
        <>
          <Section title="Measured">
            {props.run ? (
              <>
                <Row label="probe calls" value={props.run.callCount} />
                <Row label="self time total"
                  value={`${props.run.selfMillis.toFixed(2)} ms`} />
                {props.run.selfP95Millis !== undefined && (
                  <Row label="self time p95"
                    value={`${props.run.selfP95Millis.toFixed(2)} ms`} />
                )}
                <Row label="last status" value={props.run.status} />
              </>
            ) : (
              <div className="node-muted">
                Not measured yet. Probe it in Debug, or watch live hits.
              </div>
            )}
            <Row label="live hits this session" value={props.liveHits} />
          </Section>
          <Section title="Budget">
            <div className="panel-budget-row">
              <input
                type="number"
                min="0"
                step="0.1"
                value={budgetText}
                placeholder="ms"
                title="Budget in milliseconds, compared against p95 self time when measured"
                onChange={(event) => setBudgetText(event.target.value)}
              />
              <button
                className="toolbar-button"
                title="Save this node's budget"
                onClick={() => {
                  const value = Number(budgetText);
                  if (Number.isFinite(value) && value >= 0) {
                    props.onSetBudget(node.id, value);
                  }
                }}
              >
                Set budget
              </button>
            </div>
            {props.budgetMillis !== undefined && measuredMillis !== undefined && (
              <Row
                label="state"
                value={overBudget
                  ? `over budget (${measuredMillis.toFixed(2)} > ${props.budgetMillis} ms)`
                  : `within budget (${measuredMillis.toFixed(2)} ≤ ${props.budgetMillis} ms)`}
              />
            )}
            {props.budgetMillis !== undefined && measuredMillis === undefined && (
              <div className="node-muted">
                Budget {props.budgetMillis} ms set; no measurement to compare yet.
              </div>
            )}
          </Section>
        </>
      )}

      {kind === "diff" && (
        <>
          <Section title="Changes vs HEAD">
            {props.scmText && (
              <div className="node-muted">Git: {props.scmText}</div>
            )}
            {!props.diff && <div className="node-muted">Reading git diff…</div>}
            {props.diff && !props.diff.isGitRepo && (
              <div className="probe-error">
                <span className="codicon codicon-warning" aria-hidden="true" />{" "}
                {props.diff.note ?? "Not a git repository."}
              </div>
            )}
            {props.diff?.isGitRepo && node && nodeDiff && (
              <>
                {nodeDiff.changed ? (
                  <div className="diff-summary">
                    <span className="diff-changed">changed</span>{" "}
                    <span className="diff-added">+{nodeDiff.added}</span>{" "}
                    <span className="diff-removed">−{nodeDiff.removed}</span>
                    <span className="node-muted"> in this node</span>
                  </div>
                ) : (
                  <div className="diff-summary node-muted">
                    unchanged in this node
                  </div>
                )}
                {nodeDiff.ranges.length > 0 && (
                  <ul className="probe-results">
                    {nodeDiff.ranges.map((range) => (
                      <li key={`${range.startLine}-${range.endLine}`}
                        className="diff-range">
                        lines {range.startLine}
                        {range.endLine !== range.startLine
                          ? `–${range.endLine}` : ""}
                      </li>
                    ))}
                  </ul>
                )}
                {fileDiff ? (
                  <>
                    <div className="diff-file-summary">
                      {fileDiff.untracked ? "Untracked file" : "File"}:{" "}
                      <span className="diff-added">+{fileDiff.added}</span>{" "}
                      <span className="diff-removed">−{fileDiff.removed}</span>
                      {!nodeDiff.changed && (
                        <span className="node-muted">
                          {" "}outside this node (comment, import, or
                          top-level lines)
                        </span>
                      )}
                    </div>
                    {fileDiff.ranges.length > 0 && (
                      <ul className="probe-results">
                        {fileDiff.ranges.map((range) => (
                          <li key={`file-${range.startLine}-${range.endLine}`}
                            className="diff-range">
                            file lines {range.startLine}
                            {range.endLine !== range.startLine
                              ? `–${range.endLine}` : ""}
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                ) : (
                  <div className="diff-file-summary node-muted">
                    File unchanged.
                  </div>
                )}
                <button
                  className="primary-button panel-cta"
                  title="Open the diff editor for this file"
                  onClick={() => props.onOpenDiff(node.id)}
                >
                  <span className="codicon codicon-diff" aria-hidden="true" />{" "}
                  Open diff
                </button>
              </>
            )}
            {props.diff?.isGitRepo && !node && (
              <>
                <Row label="changed nodes inside"
                  value={`${changedMembers.length} / ${props.members.length}`} />
                <Row label="changed files inside"
                  value={memberSummary.changedFiles.length} />
                {memberSummary.changedFiles.length > 0 && (
                  <ul className="probe-results">
                    {memberSummary.changedFiles.map((file) => (
                      <li key={file.file} className="diff-range">
                        {file.file}:{" "}
                        <span className="diff-added">+{file.added}</span>{" "}
                        <span className="diff-removed">−{file.removed}</span>
                        {file.ranges.length > 0 && (
                          <> lines {file.ranges.map((range) =>
                            range.endLine !== range.startLine
                              ? `${range.startLine}–${range.endLine}`
                              : `${range.startLine}`).join(", ")}</>
                        )}
                        {memberSummary.fileLevelOnlyFiles
                          .some((only) => only.file === file.file) && (
                          <span className="node-muted">
                            {" "}outside indexed nodes (comment, import,
                            or top-level lines)
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                <NodeList
                  nodes={changedMembers}
                  empty={memberSummary.changedFiles.length
                    ? "No indexed node overlaps the changed lines."
                    : "Nothing changed inside."}
                  onSelectNode={props.onSelectNode}
                />
              </>
            )}
          </Section>
        </>
      )}

      {kind === "group" && (
        <>
          <Section title="Inside">
            <Row label="nodes" value={props.members.length} />
            <Row label="files"
              value={new Set(props.members.map((m) => m.range.file)).size} />
            <Row label="entry points"
              value={props.members.filter((m) => m.entryPoint).length} />
            <Row label="routes"
              value={props.members.filter((m) => m.kind === "route").length} />
            <Row label="live hits this session" value={props.memberLiveHits} />
          </Section>
          {display.drill && (
            <button
              className="primary-button panel-cta"
              title="Open this scope"
              onClick={() => props.onOpenScope(display)}
            >
              <span className="codicon codicon-folder-opened" aria-hidden="true" />{" "}
              Open scope
            </button>
          )}
          {node && (
            <button
              className="toolbar-button panel-cta"
              title="Reveal this node in the editor"
              onClick={() => props.onReveal(node.id)}
            >
              <span className="codicon codicon-go-to-file" aria-hidden="true" />{" "}
              Reveal in editor
            </button>
          )}
        </>
      )}
    </aside>
  );
}
