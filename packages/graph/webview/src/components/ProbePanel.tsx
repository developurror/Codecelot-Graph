// Side panel for the selected node: typed probe inputs and the last result.
// Input values are sent as text; the host converts them using the types.
import { useEffect, useState } from "react";
import type { GraphNode, ProbeResult } from "../../../../shared/src/types";

interface Props {
  node: GraphNode;
  result: ProbeResult | undefined;
  nodeName: (nodeId: string) => string;
  onRun: (nodeId: string, inputs: Record<string, string>) => void;
  onSelect: (nodeId: string) => void;
  onClose: () => void;
}

// Sensible starting text for a field, based on its written type.
function defaultValue(typeText: string): string {
  if (typeText === "boolean") return "false";
  if (typeText === "number") return "0";
  if (typeText === "string") return "";
  return "";
}

export function ProbePanel({ node, result, nodeName, onRun, onSelect, onClose }: Props) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState("");

  // Reset the form when another node is selected. Structured types
  // start from the resolved JSON template for that type.
  useEffect(() => {
    const next: Record<string, string> = {};
    for (const input of node.inputs) {
      next[input.name] = input.mockTemplate ?? defaultValue(input.typeText);
    }
    setValues(next);
    setFormError("");
  }, [node]);

  // Structured fields must hold valid JSON before the probe runs.
  const run = () => {
    for (const input of node.inputs) {
      if (input.mockTemplate === undefined) continue;
      try {
        JSON.parse(values[input.name] ?? "");
      } catch (error) {
        setFormError(
          `${input.name}: JSON is not valid — ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    setFormError("");
    onRun(node.id, values);
  };

  const ownResult = result;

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

      <div className="probe-section">Probe inputs</div>
      {node.inputs.length === 0 && <div className="node-muted">No inputs.</div>}
      {node.inputs.map((input) => (
        <label key={input.name} className="probe-field">
          <span className="probe-field-name">
            {input.name} <span className="probe-field-type">{input.typeText}</span>
          </span>
          {input.mockTemplate !== undefined ? (
            <>
              <textarea
                className="probe-json"
                rows={Math.min(16, (values[input.name] ?? "").split("\n").length + 1)}
                value={values[input.name] ?? ""}
                spellCheck={false}
                title="Structured mock as JSON. Edit the values, keep the field names."
                onChange={(event) =>
                  setValues((old) => ({ ...old, [input.name]: event.target.value }))
                }
              />
              {input.mockNote && (
                <span className="probe-field-note">{input.mockNote}</span>
              )}
            </>
          ) : input.typeText === "boolean" ? (
            <select
              value={values[input.name] ?? "false"}
              onChange={(event) =>
                setValues((old) => ({ ...old, [input.name]: event.target.value }))
              }
            >
              <option value="true">true</option>
              <option value="false">false</option>
            </select>
          ) : (
            <input
              type={input.typeText === "number" ? "number" : "text"}
              value={values[input.name] ?? ""}
              placeholder={input.typeText}
              onChange={(event) =>
                setValues((old) => ({ ...old, [input.name]: event.target.value }))
              }
            />
          )}
        </label>
      ))}
      {formError && (
        <div className="probe-error" role="alert">
          <span className="codicon codicon-error" aria-hidden="true" /> {formError}
        </div>
      )}
      <button
        className="primary-button"
        title="Run this node with the inputs above"
        onClick={run}
      >
        <span className="codicon codicon-debug-start" aria-hidden="true" /> Run probe
      </button>

      {ownResult && (
        <>
          <div className="probe-section">
            {ownResult.entryNodeId === node.id
              ? "Result"
              : `Last probe: ${nodeName(ownResult.entryNodeId)}`}
          </div>
          {ownResult.errorText ? (
            <div className="probe-error" title={ownResult.errorText}>
              <span className="codicon codicon-error" aria-hidden="true" /> {ownResult.errorText}
            </div>
          ) : (
            <div className="probe-return" title={ownResult.returnText}>
              = {ownResult.returnText ?? "ok"}
            </div>
          )}
          <ul className="probe-results">
            {ownResult.results.map((entry) => (
              <li key={entry.nodeId}>
                <button
                  className={`probe-result-row${entry.status === "error" ? " probe-result-error" : ""}`}
                  title={entry.errorText ?? entry.valueText ?? entry.status}
                  onClick={() => onSelect(entry.nodeId)}
                >
                  <span className="probe-result-name">{nodeName(entry.nodeId)}</span>
                  <span className="probe-result-value">
                    {entry.status === "error"
                      ? (entry.errorText ?? "error")
                      : entry.status === "not-run"
                        ? "not run"
                        : (entry.valueText ?? "ok")}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </aside>
  );
}
