// Debug timeline: recorded live/probe/debugger hits the user can
// scrub back through, standalone Codecelot style. Plain data only,
// capped, values sanitized before they are stored or shown.

export interface TimelineEvent {
  id: number;
  nodeId: string;
  atMillis: number;
  kind: "live" | "probe" | "debugger";
  // Tracked values at the hit (frame locals, probe result),
  // already capped and redacted by sanitizeTrackedValues.
  values?: Record<string, string>;
  error?: boolean;
  label?: string;
}

export const TIMELINE_CAP = 500;

const SECRET_NAME =
  /pass(word)?|secret|token|api[-_]?key|auth|cookie|session|credential|private/i;

// Cap and redact a raw value record: at most 12 entries, secret
// looking names dropped, strings truncated. Values arrive as text
// from CDP/probe; anything else is stringified defensively.
export function sanitizeTrackedValues(
  raw: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (Object.keys(out).length >= 12) break;
    if (SECRET_NAME.test(name)) continue;
    if (value === undefined) continue;
    const text = typeof value === "string" ? value : String(value);
    out[name] = text.length > 120 ? `${text.slice(0, 117)}...` : text;
  }
  return Object.keys(out).length ? out : undefined;
}

// Append one event, dropping the oldest past the cap. Returns how
// many were dropped so the UI can say the timeline is truncated.
export function appendTimelineEvent(
  events: TimelineEvent[],
  event: TimelineEvent,
  cap: number = TIMELINE_CAP,
): { events: TimelineEvent[]; dropped: number } {
  const next = [...events, event];
  if (next.length <= cap) return { events: next, dropped: 0 };
  const dropped = next.length - cap;
  return { events: next.slice(dropped), dropped };
}

// Multi-select filter: empty selection shows everything, otherwise
// only the selected chain's hits.
export function filterTimeline(
  events: TimelineEvent[], selectedNodeIds: ReadonlySet<string>,
): TimelineEvent[] {
  if (selectedNodeIds.size === 0) return events;
  return events.filter((event) => selectedNodeIds.has(event.nodeId));
}

// Keep a scrub index inside the (possibly filtered) event list.
// null means following live at the newest event.
export function clampScrubIndex(
  index: number | null, eventCount: number,
): number | null {
  if (index === null || eventCount === 0) return null;
  return Math.min(Math.max(0, index), eventCount - 1);
}

// Latest tracked values per selected node at a scrub position:
// each node's values carry forward from its last hit at or before
// the position, like standalone tracked data pins.
export function trackedValuesAt(
  events: TimelineEvent[],
  nodeIds: readonly string[],
  scrubIndex: number,
): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  const wanted = new Set(nodeIds);
  for (const event of events.slice(0, scrubIndex + 1)) {
    if (wanted.has(event.nodeId) && event.values) {
      out[event.nodeId] = event.values;
    }
  }
  return out;
}
