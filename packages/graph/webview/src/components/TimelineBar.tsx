// Debug timeline slider, standalone Codecelot style: recorded
// live/probe/debugger hits scrub back without re-running anything.
// Shift-click nodes to filter to that chain and track their values.
import type { TimelineEvent } from "../../../../shared/src/timeline";

interface Props {
  events: TimelineEvent[]; // after multi-select filter
  totalEvents: number;
  dropped: number;
  scrubIndex: number | null; // null = following live
  playing: boolean;
  selectedCount: number;
  tracked: Record<string, Record<string, string>>;
  nodeName: (nodeId: string) => string;
  onScrub: (index: number | null) => void;
  onPlayPause: () => void;
  onStep: (delta: number) => void;
  onClear: () => void;
  onClearSelection: () => void;
}

export function TimelineBar(props: Props) {
  const { events, scrubIndex } = props;
  const current = events.length
    ? events[scrubIndex ?? events.length - 1]
    : undefined;
  const trackedEntries = Object.entries(props.tracked);
  return (
    <div className="timeline-bar" aria-label="Debug timeline">
      <div className="timeline-row timeline-slider-row">
        <input
          type="range"
          className="timeline-slider"
          min={0}
          max={Math.max(0, events.length - 1)}
          value={scrubIndex ?? Math.max(0, events.length - 1)}
          disabled={events.length === 0}
          title="Scrub recorded hits; the lit node and panel follow"
          aria-label="Scrub recorded hits"
          onChange={(event) => {
            const at = Number(event.target.value);
            props.onScrub(at >= events.length - 1 ? null : at);
          }}
        />
      </div>
      <div className="timeline-row timeline-controls-row">
        <button
          className="icon-button"
          title={props.playing ? "Pause replay" : "Replay hits in order"}
          aria-label={props.playing ? "Pause replay" : "Play replay"}
          disabled={events.length === 0}
          onClick={props.onPlayPause}
        >
          <span
            className={`codicon ${props.playing
              ? "codicon-debug-pause" : "codicon-debug-start"}`}
            aria-hidden="true"
          />
        </button>
        <button
          className="icon-button"
          title="Previous hit"
          aria-label="Previous hit"
          disabled={events.length === 0}
          onClick={() => props.onStep(-1)}
        >
          <span className="codicon codicon-debug-step-back" aria-hidden="true" />
        </button>
        <button
          className="icon-button"
          title="Next hit"
          aria-label="Next hit"
          disabled={events.length === 0}
          onClick={() => props.onStep(1)}
        >
          <span className="codicon codicon-debug-step-over" aria-hidden="true" />
        </button>
        <span className="timeline-label" title={current ? `${props.nodeName(current.nodeId)} · ${current.side ?? current.kind}` : undefined}>
          {current
            ? `${(scrubIndex ?? events.length - 1) + 1}/${events.length} · ` +
              `${props.nodeName(current.nodeId)} · ${current.side ?? current.kind}` +
              `${current.error ? " · error" : ""} · ` +
              new Date(current.atMillis).toLocaleTimeString()
            : "No hits yet — Start live or run a probe"}
          {props.selectedCount > 0
            && ` · filtered to ${props.selectedCount} selected node(s)`}
          {props.dropped > 0
            && ` · oldest ${props.dropped} hit(s) dropped at the cap`}
          {scrubIndex !== null && " · scrubbing (new hits still record)"}
        </span>
        {trackedEntries.length > 0 && (
          <span className="timeline-tracked">
            {trackedEntries.map(([nodeId, values]) => (
              <span key={nodeId} className="timeline-tracked-chip"
                title={Object.entries(values)
                  .map(([name, value]) => `${name} = ${value}`).join("\n")}>
                {props.nodeName(nodeId)}:{" "}
                {Object.entries(values).slice(0, 3)
                  .map(([name, value]) => `${name}=${value}`).join(", ")}
              </span>
            ))}
          </span>
        )}
        {props.selectedCount > 0 && (
          <button
            className="toolbar-button"
            title="Clear the shift-click selection and show every hit"
            onClick={props.onClearSelection}
          >
            Clear selection
          </button>
        )}
        <button
          className="toolbar-button"
          title="Clear recorded timeline hits"
          disabled={props.totalEvents === 0}
          onClick={props.onClear}
        >
          <span className="codicon codicon-clear-all" aria-hidden="true" /> Clear
        </button>
      </div>
    </div>
  );
}
