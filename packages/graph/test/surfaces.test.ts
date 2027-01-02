// VS Code surfaces mapping: diagnostics per node, SCM summary.
import test from "node:test";
import assert from "node:assert/strict";
import { indexFiles } from "../../shared/src/indexer.ts";
import {
  diagnosticCountsByNode, scmSummaryText,
} from "../../shared/src/surfaces.ts";

test("diagnostics group by containing node, info/hint skipped", () => {
  const index = indexFiles([{
    path: "a.ts",
    text: [
      "export function loadFeed(page: number) {",
      "  return page + 1;",
      "}",
    ].join("\n"),
  }]);
  const counts = diagnosticCountsByNode(index, [
    { file: "a.ts", line: 2, severity: 0 },
    { file: "a.ts", line: 2, severity: 1 },
    { file: "a.ts", line: 2, severity: 2 },
    { file: "missing.ts", line: 1, severity: 0 },
  ]);
  const node = index.nodes.find((entry) => entry.name === "loadFeed");
  assert.deepEqual(counts[node?.id ?? ""], { errors: 1, warnings: 1 });
});

test("scm summary text", () => {
  assert.equal(scmSummaryText(undefined), "");
  assert.equal(
    scmSummaryText({ branch: "develop", changedFiles: 3, stagedFiles: 1 }),
    "branch develop · 3 changed file(s) · 1 staged");
  assert.equal(
    scmSummaryText({ changedFiles: 0, stagedFiles: 0 }),
    "detached HEAD · 0 changed file(s)");
});
