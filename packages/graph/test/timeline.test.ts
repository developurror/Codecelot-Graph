// Debug timeline store: cap, multi-select filter, scrub clamp,
// tracked values carrying forward, secret redaction.
import test from "node:test";
import assert from "node:assert/strict";
import {
  appendTimelineEvent, clampScrubIndex, filterTimeline,
  sanitizeTrackedValues, trackedValuesAt, type TimelineEvent,
} from "../../shared/src/timeline.ts";

const event = (id: number, nodeId: string,
  values?: Record<string, string>): TimelineEvent => ({
  id, nodeId, atMillis: id * 1000, kind: "live", values,
});

test("timeline caps and reports dropped oldest", () => {
  let events: TimelineEvent[] = [];
  let dropped = 0;
  for (let i = 1; i <= 7; i++) {
    const appended = appendTimelineEvent(events, event(i, "a"), 5);
    events = appended.events;
    dropped += appended.dropped;
  }
  assert.equal(events.length, 5);
  assert.equal(events[0].id, 3);
  assert.equal(dropped, 2);
});

test("multi-select filter and scrub clamp", () => {
  const events = [event(1, "a"), event(2, "b"), event(3, "a")];
  assert.equal(filterTimeline(events, new Set()).length, 3);
  assert.deepEqual(
    filterTimeline(events, new Set(["a"])).map((entry) => entry.id),
    [1, 3]);
  assert.equal(clampScrubIndex(null, 3), null);
  assert.equal(clampScrubIndex(9, 3), 2);
  assert.equal(clampScrubIndex(-2, 3), 0);
  assert.equal(clampScrubIndex(1, 0), null);
});

test("tracked values carry forward per selected node", () => {
  const events = [
    event(1, "a", { page: "1" }),
    event(2, "b", { total: "9" }),
    event(3, "a", { page: "2" }),
  ];
  assert.deepEqual(trackedValuesAt(events, ["a", "b"], 1),
    { a: { page: "1" }, b: { total: "9" } });
  assert.deepEqual(trackedValuesAt(events, ["a"], 2),
    { a: { page: "2" } });
});

test("tracked values are capped and secrets redacted", () => {
  const raw: Record<string, unknown> = {
    page: 2, password: "hunter2", apiKey: "k", sessionId: "s",
    long: "x".repeat(300),
  };
  for (let i = 0; i < 20; i++) raw[`v${i}`] = i;
  const clean = sanitizeTrackedValues(raw);
  assert.ok(clean);
  assert.equal(clean.page, "2");
  assert.equal(clean.password, undefined);
  assert.equal(clean.apiKey, undefined);
  assert.equal(clean.sessionId, undefined);
  assert.ok(clean.long.length <= 120);
  assert.ok(Object.keys(clean).length <= 12);
  assert.equal(sanitizeTrackedValues(undefined), undefined);
  assert.equal(sanitizeTrackedValues({ token: "x" }), undefined);
});
