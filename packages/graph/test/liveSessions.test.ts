// Simultaneous backend+frontend live sessions: per-side
// add/replace/stop isolation, timeline merge, settings migration.
import test from "node:test";
import assert from "node:assert/strict";
import {
  LiveSessionManager, liveSideForChoice,
} from "../../shared/src/liveSessions.ts";
import {
  crossBoundarySource, mergeTimelineEvents, type TimelineEvent,
} from "../../shared/src/timeline.ts";
import { normalizeSettings } from "../../shared/src/settings.ts";

const fake = () => {
  let stops = 0;
  return { stop: () => { stops += 1; }, stops: () => stops };
};

test("choice kinds map to sides", () => {
  assert.equal(liveSideForChoice("compose"), "backend");
  assert.equal(liveSideForChoice("attach"), "backend");
  assert.equal(liveSideForChoice("browser"), "frontend");
  assert.equal(liveSideForChoice("browserAttach"), "frontend");
  assert.equal(liveSideForChoice("browserCdp"), "frontend");
});

test("both sides run together; stop one leaves the other", () => {
  const manager = new LiveSessionManager<ReturnType<typeof fake>>();
  const backend = fake();
  const frontend = fake();
  manager.setSession("backend", backend, "compose");
  manager.setSession("frontend", frontend, "browser");
  assert.deepEqual(manager.runningSides(), ["backend", "frontend"]);
  manager.stopSide("frontend");
  assert.equal(frontend.stops(), 1);
  assert.equal(backend.stops(), 0);
  assert.equal(manager.isRunning("backend"), true);
  assert.equal(manager.anyRunning(), true);
  manager.stopAll();
  assert.equal(backend.stops(), 1);
  assert.equal(manager.anyRunning(), false);
});

test("replacing one side invalidates only its generation", () => {
  const manager = new LiveSessionManager<ReturnType<typeof fake>>();
  const backendGen = manager.bumpGeneration("backend");
  const frontendGen = manager.bumpGeneration("frontend");
  manager.stopSide("backend");
  assert.equal(manager.isCurrent("backend", backendGen), false);
  assert.equal(manager.isCurrent("frontend", frontendGen), true);
});

test("combined note carries per-side armed counts", () => {
  const manager = new LiveSessionManager<ReturnType<typeof fake>>();
  manager.setNote("backend", true, "Live: 42/46 nodes armed");
  manager.setNote("frontend", true, "76 client node(s) armed");
  const note = manager.combinedNote();
  assert.match(note, /backend: Live: 42\/46/);
  assert.match(note, /frontend: 76 client/);
  assert.equal(manager.summary().frontend.running, true);
});

test("timeline merge orders both sides chronologically", () => {
  const at = (id: number, atMillis: number,
    side: "backend" | "frontend"): TimelineEvent => ({
    id, nodeId: `n${id}`, atMillis, kind: "live", side,
  });
  const merged = mergeTimelineEvents(
    [at(1, 100, "frontend"), at(3, 300, "frontend")],
    [at(2, 200, "backend"), at(4, 300, "backend")]);
  assert.deepEqual(merged.map((event) => event.id), [1, 2, 3, 4]);
  assert.deepEqual(merged.map((event) => event.side),
    ["frontend", "backend", "frontend", "backend"]);
});

test("cross-boundary pair links wired frontend to backend", () => {
  const frontend: TimelineEvent = {
    id: 1, nodeId: "apiFeed", atMillis: 1000,
    kind: "live", side: "frontend",
  };
  const backend: TimelineEvent = {
    id: 2, nodeId: "routeFeed", atMillis: 1400,
    kind: "live", side: "backend",
  };
  const wires = [{ fromId: "apiFeed", toId: "routeFeed" }];
  assert.equal(crossBoundarySource([frontend], backend, wires), "apiFeed");
  assert.equal(crossBoundarySource([frontend],
    { ...backend, atMillis: 9000 }, wires), undefined);
  assert.equal(crossBoundarySource([frontend], backend, []), undefined);
});

test("settings migrate liveRunSource to configured sides", () => {
  const browser = normalizeSettings({ liveRunSource: "browser" });
  assert.equal(browser.liveFrontendSource, "browser");
  assert.equal(browser.liveBackendSource, "off");
  const compose = normalizeSettings({ liveRunSource: "compose" });
  assert.equal(compose.liveBackendSource, "compose");
  assert.equal(compose.liveFrontendSource, "off");
  const explicit = normalizeSettings({
    liveRunSource: "browser",
    liveBackendSource: "compose",
    liveFrontendSource: "browserCdp",
  });
  assert.equal(explicit.liveBackendSource, "compose");
  assert.equal(explicit.liveFrontendSource, "browserCdp");
  const invalid = normalizeSettings({ liveBackendSource: "docker" });
  assert.equal(invalid.liveBackendSource, "auto");
});

test("failed side surfaces even while the other side runs", () => {
  const manager = new LiveSessionManager<ReturnType<typeof fake>>();
  manager.setSession("backend", fake(), "attach");
  manager.setNote("backend", true, "Live: 42/89 nodes armed");
  manager.setNote("frontend", false,
    "Live browser CDP could not reach a Chromium browser at " +
    "http://127.0.0.1:9222 (fetch failed). Start a Chromium " +
    "browser with --remote-debugging-port=9222.");
  assert.equal(manager.anyRunning(), true);
  assert.equal(manager.anyFailed(), true);
  assert.equal(manager.summary().frontend.failed, true);
  assert.equal(manager.summary().backend.failed, false);
  // Restarting the failed side clears the failure. Restart
  // goes through beginStart: a bare register after a terminal
  // note is a resurrection attempt and is refused (audit 5).
  const generation = manager.beginStart("frontend");
  assert.ok(generation !== undefined);
  assert.equal(
    manager.setSession("frontend", fake(), "browser", generation),
    true);
  assert.equal(manager.anyFailed(), false);
});
