// Debug timeline: recorded live/probe/debugger hits the user can
// scrub back through, standalone Codecelot style. Plain data only,
// capped, values sanitized before they are stored or shown.

import { isSecretName, redactSecrets } from "./redact.ts";

export interface TimelineEvent {
  id: number;
  nodeId: string;
  atMillis: number;
  kind: "live" | "probe" | "debugger";
  // Which live side produced the hit, when known: backend and
  // frontend hits merge into one chronological timeline.
  side?: "backend" | "frontend";
  // Tracked values at the hit (frame locals, probe result),
  // already capped and redacted by sanitizeTrackedValues.
  values?: Record<string, string>;
  error?: boolean;
  label?: string;
}

export const TIMELINE_CAP = 500;

// Cap and redact a raw value record: at most 12 entries, secret
// looking names dropped (password/pwd/jwt/accessKey/dsn/header
// and friends), secret-shaped values redacted in place (Bearer
// tokens, URL credentials, connection strings, password=...),
// strings truncated. At most 64 entries are even looked at, so
// a record of 100k secret-named entries cannot make the scan
// unbounded either. Values arrive as text from CDP/probe;
// anything else is stringified defensively.
export const TRACKED_VALUE_SCAN_CHARS = 1024;

export function sanitizeTrackedValues(
  raw: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string> = {};
  let scanned = 0;
  for (const [name, value] of Object.entries(raw)) {
    if (Object.keys(out).length >= 12 || scanned >= 64) break;
    scanned++;
    if (isSecretName(name)) continue;
    if (value === undefined) continue;
    const rawText = typeof value === "string" ? value : String(value);
    // Truncate before redacting, never after: the stored text
    // caps at 120 chars, so scanning a 100k value whole only
    // buys cost. The scan prefix is wider than the cap so a
    // credential shape starting inside the kept text can
    // complete and redact.
    const text = redactSecrets(
      rawText.slice(0, TRACKED_VALUE_SCAN_CHARS));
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

// Merge event streams from both live sides into one timeline,
// chronological, stable for equal timestamps (arrival order kept
// by the sequence id the recorder assigned).
export function mergeTimelineEvents(
  ...streams: TimelineEvent[][]
): TimelineEvent[] {
  return streams.flat().sort((a, b) =>
    a.atMillis - b.atMillis || a.id - b.id);
}

// Cross-boundary read: a frontend hit followed shortly by a
// backend hit on a wired node is one request chain. Returns the
// frontend node id when the pair links, else undefined.
export function crossBoundarySource(
  events: TimelineEvent[],
  backendEvent: TimelineEvent,
  wires: { fromId: string; toId: string }[],
  windowMillis = 5000,
): string | undefined {
  if (backendEvent.side !== "backend") return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (backendEvent.atMillis - event.atMillis > windowMillis) break;
    if (event.side !== "frontend") continue;
    if (wires.some((wire) => wire.fromId === event.nodeId
      && wire.toId === backendEvent.nodeId)) return event.nodeId;
  }
  return undefined;
}
