// Side panel for the selected node: typed probe inputs and the last result.
// Input values are sent as text; the host converts them using the types.
import { useEffect, useState } from "react";
import type { GraphNode, ProbeResult } from "../../../../shared/src/types";

// One edit coming back from the VS Code editor for a structured mock.
export interface MockEditorSync {
  nodeId: string;
  inputName: string;
  jsonText: string;
  error?: string;
  seq: number;
}

interface Props {
  node: GraphNode;
  result: ProbeResult | undefined;
  nodeName: (nodeId: string) => string;
  onRun: (nodeId: string, inputs: Record<string, string>) => void;
  onSelect: (nodeId: string) => void;
  onClose: () => void;
  // Opens this input's JSON in VS Code's own editor; absent in demo mode.
  onOpenMockEditor?: (nodeId: string, inputName: string, jsonText: string) => void;
  mockSync?: MockEditorSync | null;
  mockDefaultView?: "form" | "json";
}

// Sensible starting text for a field, based on its written type.
function defaultValue(typeText: string): string {
  if (typeText === "boolean") return "false";
  if (typeText === "number") return "0";
  if (typeText === "string") return "";
  return "";
}

// Recursive editor for a structured mock value: one row per key,
// typed inputs for scalars, nested objects collapsible, arrays
// repeatable. Editing here rewrites the JSON text, and the JSON
// view edits the same value, so both views stay in sync.
function ValueEditor({ label, value, onChange }: {
  label?: string;
  value: unknown;
  onChange: (next: unknown) => void;
}) {
  if (Array.isArray(value)) {
    const addItem = () => {
      const seed = value.length > 0
        ? JSON.parse(JSON.stringify(value[value.length - 1]))
        : "";
      onChange([...value, seed]);
    };
    return (
      <div className="mock-group">
        {label && <span className="mock-key">{label} <span className="probe-field-type">array</span></span>}
        {value.map((item, index) => (
          <div key={index} className="mock-array-item">
            <ValueEditor
              label={`[${index}]`}
              value={item}
              onChange={(next) =>
                onChange(value.map((old, at) => (at === index ? next : old)))}
            />
            <button
              className="icon-button"
              title="Remove item"
              aria-label="Remove item"
              onClick={() => onChange(value.filter((_, at) => at !== index))}
            >
              <span className="codicon codicon-trash" aria-hidden="true" />
            </button>
          </div>
        ))}
        <button className="mock-add" title="Add item" onClick={addItem}>
          <span className="codicon codicon-add" aria-hidden="true" /> Add item
        </button>
      </div>
    );
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const rows = entries.map(([key, fieldValue]) => (
      <ValueEditor
        key={key}
        label={key}
        value={fieldValue}
        onChange={(next) =>
          onChange({ ...(value as Record<string, unknown>), [key]: next })}
      />
    ));
    if (!label) return <div className="mock-group">{rows}</div>;
    return (
      <details className="mock-group" open>
        <summary className="mock-key">{label}</summary>
        {rows}
      </details>
    );
  }
  const typeName = value === null ? "null" : typeof value;
  return (
    <label className="mock-row">
      <span className="mock-key">
        {label} <span className="probe-field-type">{typeName}</span>
      </span>
      {typeof value === "boolean" ? (
        <input
          type="checkbox"
          checked={value}
          onChange={(event) => onChange(event.target.checked)}
        />
      ) : (
        <input
          type={typeof value === "number" ? "number" : "text"}
          value={value === null ? "" : String(value)}
          placeholder={value === null ? "null" : undefined}
          onChange={(event) =>
            onChange(typeof value === "number"
              ? Number(event.target.value)
              : event.target.value)}
        />
      )}
    </label>
  );
}

// One structured mock input with a Form / JSON toggle. The form is
// generated from the resolved type shape; JSON is the same value as
// text for pasting or bulk edits.
function StructuredMock({ text, note, editorError, viewMode, onViewMode, onText, onOpenEditor }: {
  text: string;
  note?: string;
  editorError?: string;
  viewMode: "form" | "json";
  onViewMode: (mode: "form" | "json") => void;
  onText: (text: string) => void;
  onOpenEditor?: () => void;
}) {
  let parsed: unknown;
  let parseError = "";
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    parseError = error instanceof Error ? error.message : String(error);
  }
  const hasFields = parsed !== null && typeof parsed === "object"
    && Object.keys(parsed as object).length > 0;
  const showForm = viewMode === "form" && hasFields && !parseError;
  return (
    <>
      <span className="mock-toggle" role="group" aria-label="Mock editor view">
        <button
          className={showForm ? "mock-toggle-active" : ""}
          title="Edit as form fields"
          aria-pressed={showForm}
          onClick={() => onViewMode("form")}
        >
          <span className="codicon codicon-list-unordered" aria-hidden="true" /> Form
        </button>
        <button
          className={!showForm ? "mock-toggle-active" : ""}
          title="Edit as JSON"
          aria-pressed={!showForm}
          onClick={() => onViewMode("json")}
        >
          <span className="codicon codicon-json" aria-hidden="true" /> JSON
        </button>
        {!showForm && onOpenEditor && (
          <button
            title="Edit this JSON in VS Code's editor, preformatted"
            onClick={onOpenEditor}
          >
            <span className="codicon codicon-edit" aria-hidden="true" /> Open in editor
          </button>
        )}
      </span>
      {showForm ? (
        <ValueEditor
          value={parsed}
          onChange={(next) => onText(JSON.stringify(next, null, 2))}
        />
      ) : (
        <textarea
          className="probe-json"
          rows={Math.min(16, text.split("\n").length + 1)}
          value={text}
          spellCheck={false}
          title="Structured mock as JSON. Edit the values, keep the field names."
          onChange={(event) => onText(event.target.value)}
        />
      )}
      {parseError && viewMode === "form" && (
        <span className="probe-field-note">JSON is not valid: {parseError}</span>
      )}
      {editorError && (
        <span className="probe-field-note">
          Editor JSON is not valid yet: {editorError}
        </span>
      )}
      {note && <span className="probe-field-note">{note}</span>}
    </>
  );
}

// Last probe result: return value or error, then the chain rows.
export function ProbeResultView({ node, result, nodeName, onSelect }: {
  node: GraphNode;
  result: ProbeResult;
  nodeName: (nodeId: string) => string;
  onSelect: (nodeId: string) => void;
}) {
  return (
    <>
      <div className="probe-section">
        {result.entryNodeId === node.id
          ? "Result"
          : `Last probe: ${nodeName(result.entryNodeId)}`}
      </div>
      {result.errorText ? (
        <div className="probe-error" title={result.errorText}>
          <span className="codicon codicon-error" aria-hidden="true" /> {result.errorText}
        </div>
      ) : (
        <div className="probe-return" title={result.returnText}>
          = {result.returnText ?? "ok"}
        </div>
      )}
      <ul className="probe-results">
        {result.results.map((entry) => (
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
  );
}

export function ProbePanel({
  node, result, nodeName, onRun, onSelect, onClose, onOpenMockEditor, mockSync,
  mockDefaultView = "form",
}: Props) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState("");
  const [viewModes, setViewModes] = useState<Record<string, "form" | "json">>({});
  const [editorErrors, setEditorErrors] = useState<Record<string, string>>({});

  // Reset the form when another node is selected. Structured types
  // start from the resolved JSON template for that type.
  useEffect(() => {
    const next: Record<string, string> = {};
    for (const input of node.inputs) {
      next[input.name] = input.mockTemplate ?? defaultValue(input.typeText);
    }
    setValues(next);
    setFormError("");
    setViewModes({});
    setEditorErrors({});
  }, [node]);

  // Apply edits synced back from the VS Code editor for this node.
  // Invalid JSON lands as-is with a note; Run probe blocks on it,
  // same as invalid JSON typed in the panel.
  useEffect(() => {
    if (!mockSync || mockSync.nodeId !== node.id) return;
    setValues((old) => ({ ...old, [mockSync.inputName]: mockSync.jsonText }));
    setEditorErrors((old) => {
      const next = { ...old };
      if (mockSync.error) next[mockSync.inputName] = mockSync.error;
      else delete next[mockSync.inputName];
      return next;
    });
  }, [mockSync, node.id]);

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
        <div key={input.name} className="probe-field">
          <span className="probe-field-name">
            {input.name} <span className="probe-field-type">{input.typeText}</span>
          </span>
          {input.mockTemplate !== undefined ? (
            <StructuredMock
              text={values[input.name] ?? ""}
              note={input.mockNote}
              editorError={editorErrors[input.name]}
              onOpenEditor={onOpenMockEditor
                ? () => onOpenMockEditor(node.id, input.name, values[input.name] ?? "")
                : undefined}
              viewMode={viewModes[input.name] ?? mockDefaultView}
              onViewMode={(mode) =>
                setViewModes((old) => ({ ...old, [input.name]: mode }))}
              onText={(text) =>
                setValues((old) => ({ ...old, [input.name]: text }))}
            />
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
        </div>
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
        <ProbeResultView
          node={node}
          result={ownResult}
          nodeName={nodeName}
          onSelect={onSelect}
        />
      )}
    </aside>
  );
}
