// Morning live-test regressions, 2027-01-02: Docker daemon
// 500 on _ping (container stuck Created) and Diff reporting
// "nothing changed inside" for a top-level comment change.

import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDiffState, memberDiffSummary, parseUnifiedDiff,
} from "../../shared/src/diff.ts";
import { indexFiles } from "../../shared/src/indexer.ts";
import {
  dockerDaemonGuidance, dockerSubprocessEnv, isDockerDaemonFailure,
} from "../../shared/src/liveRun.ts";

const INDEX_TS = [
  "import express from 'express';",
  "const app = express();",
  "function helper() { return 1; }",
  "app.get('/health', (req, res) => { res.json({ ok: helper() }); });",
  "",
].join("\n");

function diffFor(addedLine: number, text: string) {
  const index = indexFiles([{ path: "api/src/index.ts", text: INDEX_TS }]);
  const diffs = parseUnifiedDiff([
    "diff --git a/api/src/index.ts b/api/src/index.ts",
    "--- a/api/src/index.ts",
    "+++ b/api/src/index.ts",
    `@@ -${addedLine},1 +${addedLine},2 @@`,
    " context",
    `+${text}`,
    "",
  ].join("\n"));
  return { index, state: buildDiffState(index, diffs, true) };
}

test("comment-only top-level change counts as file-level change", () => {
  const { index, state } = diffFor(1, "//test");
  const summary = memberDiffSummary(state, index.nodes);
  assert.equal(summary.changedNodeIds.length, 0);
  assert.equal(summary.changedFiles.length, 1);
  assert.equal(summary.changedFiles[0].added, 1);
  assert.deepEqual(summary.changedFiles[0].ranges,
    [{ startLine: 2, endLine: 2 }]);
  assert.equal(summary.fileLevelOnlyFiles.length, 1);
});

test("change inside a function counts node and file, not file-only", () => {
  const { index, state } = diffFor(3, "  return 2;");
  const summary = memberDiffSummary(state, index.nodes);
  assert.ok(summary.changedNodeIds.length >= 1);
  assert.equal(summary.changedFiles.length, 1);
  assert.equal(summary.fileLevelOnlyFiles.length, 0);
});

test("unchanged members summarize empty", () => {
  const index = indexFiles([{ path: "api/src/index.ts", text: INDEX_TS }]);
  const summary = memberDiffSummary(
    buildDiffState(index, [], true), index.nodes);
  assert.deepEqual(summary, {
    changedNodeIds: [], changedFiles: [], fileLevelOnlyFiles: [],
  });
});

test("docker env strips API pin and snap HOME, keeps real context", () => {
  const env = dockerSubprocessEnv({
    HOME: "/home/user/snap/code/common",
    DOCKER_API_VERSION: "1.24",
    DOCKER_TLS_VERIFY: "1",
    DOCKER_CONTEXT: "desktop-linux",
    DOCKER_HOST: "unix:///home/user/.docker/desktop/docker.sock",
    PATH: "/usr/bin",
  }, "/home/user");
  assert.equal(env.HOME, "/home/user");
  assert.equal(env.DOCKER_API_VERSION, undefined);
  assert.equal(env.DOCKER_TLS_VERIFY, undefined);
  assert.equal(env.DOCKER_CONTEXT, "desktop-linux");
  assert.match(env.DOCKER_HOST, /docker\.sock/);
  const sandbox = dockerSubprocessEnv({
    HOME: "/home/user",
    DOCKER_HOST: "unix:///home/user/snap/code/common/docker.sock",
    DOCKER_CONFIG: "/home/user/snap/code/common/.docker",
  }, "/home/user");
  assert.equal(sandbox.DOCKER_HOST, undefined);
  assert.equal(sandbox.DOCKER_CONFIG, undefined);
});

test("daemon 500 _ping classified with restart guidance", () => {
  const output = "request returned 500 Internal Server Error for API " +
    "route and version http://%2Fhome%2Fuser%2F.docker%2Fdesktop" +
    "%2Fdocker.sock/_ping, check if the server supports the " +
    "requested API version";
  assert.equal(isDockerDaemonFailure(output), true);
  assert.match(dockerDaemonGuidance(output), /restart Docker Desktop/);
  assert.match(dockerDaemonGuidance(output), /Created state/);
  assert.equal(isDockerDaemonFailure(
    "service \"db\" is not defined in compose file"), false);
});
