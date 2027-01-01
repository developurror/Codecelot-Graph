// Side panel in Diff mode: what changed in the selected node and its
// file. Clicking the node already opened the VS Code diff editor;
// this panel is the summary, with a button to open it again.
import type { DiffState, GraphNode } from "../../../../shared/src/types";

interface Props {
  node: GraphNode;
  diff: DiffState | undefined;
  onOpenDiff: (nodeId: string) => void;
  onClose: () => void;
}

export function DiffPanel({ node, diff, onOpenDiff, onClose }: Props) {
  const nodeDiff = diff?.nodes[node.id];
  const fileDiff = diff?.files.find((file) => file.file === node.range.file);
  return (
    <aside className="probe-panel">
      <div className="probe-head">
        <span className="probe-title" title={`${node.range.file}:${node.range.startLine}`}>
          {node.name}
        </span>
        <button
          className="icon-button"
          title="Close panel"
          onClick={onClose}
          aria-label="Close panel"
        >
          <span className="codicon codicon-close" aria-hidden="true" />
        </button>
      </div>
      <div className="probe-file">
        {node.range.file}:{node.range.startLine}–{node.range.endLine}
      </div>

      <div className="probe-section">Diff</div>
      {!diff && <div className="node-muted">Reading git diff…</div>}
      {diff && !diff.isGitRepo && (
        <div className="probe-error">
          <span className="codicon codicon-warning" aria-hidden="true" />{" "}
          {diff.note ?? "Not a git repository."}
        </div>
      )}
      {diff?.isGitRepo && nodeDiff && (
        <>
          {nodeDiff.changed ? (
            <div className="diff-summary">
              <span className="diff-changed">changed</span>{" "}
              <span className="diff-added">+{nodeDiff.added}</span>{" "}
              <span className="diff-removed">−{nodeDiff.removed}</span>
              <span className="node-muted"> in this node</span>
            </div>
          ) : (
            <div className="diff-summary node-muted">unchanged in this node</div>
          )}
          {nodeDiff.ranges.length > 0 && (
            <ul className="probe-results">
              {nodeDiff.ranges.map((range) => (
                <li key={`${range.startLine}-${range.endLine}`} className="diff-range">
                  lines {range.startLine}
                  {range.endLine !== range.startLine ? `–${range.endLine}` : ""}
                </li>
              ))}
            </ul>
          )}
          {fileDiff ? (
            <div className="diff-file-summary">
              {fileDiff.untracked ? "Untracked file" : "File"}:{" "}
              <span className="diff-added">+{fileDiff.added}</span>{" "}
              <span className="diff-removed">−{fileDiff.removed}</span>
            </div>
          ) : (
            <div className="diff-file-summary node-muted">File unchanged.</div>
          )}
          <button
            className="primary-button"
            title="Open the diff editor for this file"
            onClick={() => onOpenDiff(node.id)}
          >
            <span className="codicon codicon-diff" aria-hidden="true" /> Open diff
          </button>
        </>
      )}
    </aside>
  );
}
