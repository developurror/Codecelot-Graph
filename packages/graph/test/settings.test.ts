import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SETTINGS, normalizeSettings, validateSetting,
} from "../../shared/src/settings.ts";

test("settings validation accepts known keys and clamps timeout", () => {
  assert.deepEqual(validateSetting("gridOn", false), { key: "gridOn", value: false });
  assert.deepEqual(validateSetting("liveRunSource", "compose"),
    { key: "liveRunSource", value: "compose" });
  assert.deepEqual(validateSetting("probeTimeoutMs", 999999),
    { key: "probeTimeoutMs", value: 60000 });
  assert.deepEqual(validateSetting("probeTimeoutMs", 10),
    { key: "probeTimeoutMs", value: 500 });
  assert.deepEqual(validateSetting("mockDefaultView", "json"),
    { key: "mockDefaultView", value: "json" });
});

test("settings validation refuses unknown or mistyped values", () => {
  assert.equal(validateSetting("nope", true), undefined);
  assert.equal(validateSetting("gridOn", "yes"), undefined);
  assert.equal(validateSetting("liveRunSource", "docker"), undefined);
  assert.equal(validateSetting("liveCommand", 42), undefined);
  assert.equal(validateSetting("liveCommand", "x".repeat(501)), undefined);
});

test("normalizeSettings merges valid config over defaults", () => {
  const settings = normalizeSettings({
    gridOn: false, liveComposeService: "report", probeTimeoutMs: "soon",
  });
  assert.equal(settings.gridOn, false);
  assert.equal(settings.liveComposeService, "report");
  assert.equal(settings.probeTimeoutMs, DEFAULT_SETTINGS.probeTimeoutMs);
  assert.equal(settings.liveAttachUrl, DEFAULT_SETTINGS.liveAttachUrl);
});

test("visual debugger defaults on and validates as boolean", () => {
  assert.equal(DEFAULT_SETTINGS.visualDebugger, true);
  assert.equal(normalizeSettings({}).visualDebugger, true);
  assert.equal(
    normalizeSettings({ visualDebugger: false }).visualDebugger, false);
  assert.deepEqual(validateSetting("visualDebugger", false),
    { key: "visualDebugger", value: false });
  assert.equal(validateSetting("visualDebugger", "off"), undefined);
  assert.equal(
    normalizeSettings({ visualDebugger: "off" }).visualDebugger, true);
});

test("highlight duration setting validates and clamps", () => {
  assert.equal(DEFAULT_SETTINGS.highlightDurationMs, 600);
  assert.deepEqual(validateSetting("highlightDurationMs", 300),
    { key: "highlightDurationMs", value: 300 });
  assert.deepEqual(validateSetting("highlightDurationMs", 50),
    { key: "highlightDurationMs", value: 100 });
  assert.deepEqual(validateSetting("highlightDurationMs", 9999),
    { key: "highlightDurationMs", value: 1000 });
  assert.equal(validateSetting("highlightDurationMs", "0.6"), undefined);
  assert.equal(normalizeSettings({ highlightDurationMs: 800 })
    .highlightDurationMs, 800);
});
