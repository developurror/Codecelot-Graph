// Regression tests for the audit-2 fix pass (docs/AUDIT2_2027-01-01.md):
// worker-isolated probe, bounded mocks/value text, indexer
// quadratics, BOM/unicode/CR, scope/diff/liveAttach edges, mask
// cache, cast-ternary stripping, JSX probe, class-method probe,
// and the Start live mode picker logic.

import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { indexFiles } from "../../shared/src/indexer.ts";
import {
  parseMockValue, runProbe, stripTypes, valueText,
} from "../../shared/src/probe.ts";
import { transformJsx } from "../../shared/src/jsx.ts";
import {
  collectTypeDeclarations, isStructured, mockTemplateForType,
} from "../../shared/src/mock.ts";
import { checkMockJson } from "../../shared/src/mockJson.ts";
import { parseUnifiedDiff } from "../../shared/src/diff.ts";
import { buildScopeView } from "../../shared/src/scope.ts";
import { snapToGrid } from "../../shared/src/layout.ts";
import {
  decideLiveMode, inspectorListHasTarget, mapContainerPath,
  parsePathMap, spawnExitMessage,
} from "../../shared/src/liveAttach.ts";
import { ProbeClient } from "../src/probeClient.ts";
import type { GraphIndex } from "../../shared/src/types.ts";

const F = (path: string, text: string) => ({ path, text });

async function probe(
  files: Array<{ path: string; text: string }>,
  name: string,
  inputs: Record<string, string> = {},
  timeoutMs = 2000,
) {
  const index = indexFiles(files);
  const entry = index.nodes.find((node) => node.name === name);
  assert.ok(entry, `${name} indexed in ${index.nodes.map((n) => n.name)}`);
  return runProbe(files, index, entry.id, inputs, { timeoutMs });
}

// --- 1. Probe worker isolation ---

function workerClient(graceMs = 400): ProbeClient {
  return new ProbeClient({
    workerPath: fileURLToPath(new URL("../src/probeWorker.ts", import.meta.url)),
    execArgv: ["--experimental-strip-types"],
    graceMs,
  });
}

async function workerProbe(
  client: ProbeClient, text: string, timeoutMs = 600,
) {
  const files = [F("a.ts", text)];
  const index = indexFiles(files);
  const entry = index.nodes.find((node) => node.name === "run");
  assert.ok(entry);
  return client.run(files, index, entry.id, {}, timeoutMs);
}

test("worker probe: microtask loop hits the hard deadline, host stays responsive", async () => {
  const client = workerClient();
  try {
    const started = Date.now();
    const result = await workerProbe(client,
      "export async function run() { while (true) { await Promise.resolve(); } }");
    assert.match(result.errorText ?? "", /timed out/i);
    assert.match(result.errorText ?? "", /worker was terminated/i);
    assert.ok(Date.now() - started < 5000, "deadline, not a hang");
    // Host event loop still turns and a fresh probe works.
    const ok = await workerProbe(client,
      "export function run() { return 42; }");
    assert.equal(ok.returnText, "42");
  } finally {
    client.dispose();
  }
});

test("worker probe: fire-and-forget poisoning is contained", async () => {
  const client = workerClient();
  try {
    const result = await workerProbe(client,
      "export function run() { (async () => { while (true) await Promise.resolve(); })(); return 42; }");
    // Either the result lands before termination or the deadline
    // reports honestly; the host must answer either way.
    assert.ok(
      result.returnText === "42" || /timed out/i.test(result.errorText ?? ""),
      JSON.stringify(result));
    const ok = await workerProbe(client,
      "export function run() { return 7; }");
    assert.equal(ok.returnText, "7");
  } finally {
    client.dispose();
  }
});

test("worker probe: getter looping after await is contained", async () => {
  const client = workerClient();
  try {
    const result = await workerProbe(client,
      "export async function run() { await Promise.resolve(); return { get x() { while (true) {} } }; }");
    assert.match(result.errorText ?? "", /timed out/i);
  } finally {
    client.dispose();
  }
});

test("worker probe: unbounded allocation is OOM-contained", async () => {
  const client = workerClient(6000);
  try {
    const result = await workerProbe(client,
      "export function run() { const a = []; while (true) { a.push(new Array(1000000).fill(1)); } }",
      8000);
    assert.match(result.errorText ?? "", /out of memory|timed out/i);
    const ok = await workerProbe(client,
      "export function run() { return 1; }");
    assert.equal(ok.returnText, "1");
  } finally {
    client.dispose();
  }
});

test("worker probe: a new probe supersedes the previous one", async () => {
  const client = workerClient();
  try {
    const files = [F("a.ts",
      "export async function run() { while (true) { await Promise.resolve(); } }")];
    const index = indexFiles(files);
    const entry = index.nodes.find((node) => node.name === "run");
    assert.ok(entry);
    const first = client.run(files, index, entry.id, {}, 5000);
    const second = await workerProbe(client,
      "export function run() { return 3; }");
    assert.equal(second.returnText, "3");
    assert.match((await first).errorText ?? "", /superseded/i);
  } finally {
    client.dispose();
  }
});

// --- 2. Bounded mocks and value text ---

test("mock template: DAG type graph is capped with an honest note", () => {
  let text = "interface T0 { v: number }\n";
  for (let i = 1; i <= 24; i++) {
    text += `interface T${i} { a: T${i - 1}; b: T${i - 1} }\n`;
  }
  const result = mockTemplateForType(
    "T24", collectTypeDeclarations([F("a.ts", text)]), ["a.ts"]);
  assert.ok(result.template);
  assert.ok(result.template.length < 200_000, `${result.template.length}`);
  assert.match(result.note ?? "", /capped/i);
  JSON.parse(result.template);
});

test("mock template: deep alias chain is capped, not stack-deep", () => {
  let text = "";
  for (let i = 0; i < 5000; i++) text += `interface T${i} { next: T${i + 1} }\n`;
  text += "interface T5000 { v: number }";
  const result = mockTemplateForType(
    "T0", collectTypeDeclarations([F("a.ts", text)]), ["a.ts"]);
  assert.ok(result.template);
  assert.ok(result.template.length < 10_000);
  assert.match(result.note ?? "", /capped/i);
});

test("mock template: wide interface is capped", () => {
  const fields = Array.from({ length: 20000 }, (_, i) => `f${i}: number`)
    .join("; ");
  const result = mockTemplateForType(
    "Big", collectTypeDeclarations([F("a.ts", `interface Big { ${fields} }`)]),
    ["a.ts"]);
  assert.ok(result.template);
  assert.ok(result.template.length < 200_000);
  assert.match(result.note ?? "", /capped/i);
});

test("isStructured and parseMockValue survive nested generics", () => {
  assert.equal(isStructured("string" + "[]".repeat(50000)), true);
  assert.equal(
    isStructured("Array<".repeat(20000) + "string" + ">".repeat(20000)), true);
  const nested = parseMockValue(
    "x", "Array<".repeat(50000) + "string" + ">".repeat(50000));
  assert.ok(Array.isArray(nested));
  const template = mockTemplateForType(
    "Array<".repeat(20000) + "string" + ">".repeat(20000), new Map(), []);
  assert.ok((template.template ?? "").length < 10_000);
});

test("valueText caps before stringify and survives hostile values", () => {
  const hugeArray = Array.from({ length: 2_000_000 }, (_, i) => i);
  const started = Date.now();
  assert.ok(valueText(hugeArray).length <= 120);
  assert.ok(Date.now() - started < 1000, "sampled, not serialized");
  const hugeObject: Record<string, number> = {};
  for (let i = 0; i < 500_000; i++) hugeObject[`k${i}`] = i;
  assert.ok(valueText(hugeObject).length <= 120);
  assert.ok(valueText("x".repeat(1_000_000)).length <= 120);
  const hostile = {
    toJSON() { throw new Error("j"); },
    toString() { throw new Error("s"); },
    get boom() { throw new Error("g"); },
    fine: 1,
  };
  assert.match(valueText(hostile), /fine/);
  const proxy = new Proxy({}, {
    ownKeys() { throw new Error("keys"); },
    get() { throw new Error("get"); },
  });
  assert.ok(valueText(proxy).length <= 120);
  const circular: Record<string, unknown> = { a: 1 };
  circular.self = circular;
  assert.match(valueText(circular), /circular/);
  assert.equal(valueText(10n), "10");
  assert.equal(valueText({ id: 7, tags: ["a"] }), '{"id":7,"tags":["a"]}');
});

test("checkMockJson: deep and large JSON stays valid without recursive pretty", () => {
  const deep = "[".repeat(100000) + "]".repeat(100000);
  const deepCheck = checkMockJson(deep);
  assert.equal(deepCheck.valid, true);
  assert.equal(deepCheck.text, deep);
  const large = JSON.stringify(
    { items: Array.from({ length: 100000 }, (_, i) => ({ id: i })) });
  assert.ok(large.length > 1_000_000);
  const largeCheck = checkMockJson(large);
  assert.equal(largeCheck.valid, true);
  assert.equal(largeCheck.text, large);
  assert.equal(checkMockJson('{"a":1}').text, '{\n  "a": 1\n}\n');
});

// --- 3. Indexer quadratics ---

test("indexer: 10k routes + 5k fetch calls complete quickly", () => {
  let text = "";
  for (let i = 0; i < 10000; i++) text += `app.get('/r${i}', handler);\n`;
  text += "function handler() { return 1; }\n";
  for (let i = 0; i < 5000; i++) {
    text += `export function c${i}() { return fetch('/r${i}'); }\n`;
  }
  const started = Date.now();
  const index = indexFiles([F("src/a.ts", text)]);
  const elapsed = Date.now() - started;
  assert.equal(index.nodes.filter((n) => n.kind === "route").length, 10000);
  assert.ok(index.wires.length >= 15000, `${index.wires.length} wires`);
  assert.ok(elapsed < 8000, `took ${elapsed}ms`);
});

test("indexer: long identifiers and comparison chains do not backtrack", () => {
  const longIdent = `export function f() { return ${"a".repeat(50000)}; }`;
  const ltChain = `export function f() { return ${"a<".repeat(20000)}b; }`;
  const started = Date.now();
  indexFiles([F("src/a.ts", longIdent)]);
  indexFiles([F("src/a.ts", ltChain)]);
  assert.ok(Date.now() - started < 4000, `${Date.now() - started}ms`);
});

// --- 4. BOM, unicode, CR ---

test("indexer and probe: BOM stripped, CR-only endings normalized", async () => {
  const bom = indexFiles([F("src/a.ts",
    "\uFEFFexport function f() { return 1; }\nexport function g() { return f(); }")]);
  assert.deepEqual(bom.nodes.map((n) => n.name), ["f", "g"]);
  assert.equal(bom.wires.length, 1);
  const cr = indexFiles([F("src/a.ts",
    "export function f() {\r return 1;\r}\rexport function g() { return f(); }")]);
  assert.deepEqual(cr.nodes.map((n) => n.name), ["f", "g"]);
  assert.equal(cr.nodes[1].range.startLine, 4);
  const probed = await probe(
    [F("src/a.ts", "\uFEFFexport function f() {\r return 5;\r}")], "f");
  assert.equal(probed.returnText, "5");
});

test("indexer: unicode identifiers index and wire", () => {
  const index = indexFiles([F("src/a.ts",
    "export function café() { return 1; }\n" +
    "export function π() { return café(); }\n" +
    "export const über = () => π();")]);
  assert.deepEqual(
    index.nodes.map((n) => n.name).sort(), ["café", "π", "über"].sort());
  assert.equal(index.wires.length, 2);
});

// --- 5. Dedupe, own-property inputs, scope/diff/liveAttach edges ---

test("indexer: duplicate file paths index once, ids unique", () => {
  const files = Array.from({ length: 50 }, () =>
    F("src/a.ts", "export function f() { return 1; }"));
  const index = indexFiles(files);
  assert.equal(index.filesScanned, 1);
  assert.equal(index.nodes.length, 1);
  const ids = index.nodes.map((n) => n.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("probe: constructor/__proto__ parameters read own inputs only", async () => {
  const result = await probe([F("src/a.ts",
    "export function f(constructor: string, __proto__: string) " +
    "{ return typeof constructor + '/' + typeof __proto__; }")], "f");
  assert.equal(result.returnText, "undefined/undefined");
  const filled = await probe([F("src/a.ts",
    "export function f(constructor: string) { return constructor; }")],
    "f", { constructor: "mine" });
  assert.equal(filled.returnText, "mine");
});

test("scope: (root) folder does not collide with root files; trailing slash", () => {
  const node = (id: string, file: string) => ({
    id, name: id, kind: "function" as const,
    range: { file, startLine: 1, endLine: 2 },
    entryPoint: false, inputs: [], sideEffects: [],
    confidence: "resolved" as const,
  });
  const index: GraphIndex = {
    nodes: [node("1", "(root)/c.ts"), node("2", "d.ts"), node("3", "src/a.ts")],
    wires: [{ fromId: "2", toId: "1", confidence: "resolved" }],
    filesScanned: 3, indexMillis: 0,
  };
  const app = buildScopeView(index, { level: "app" });
  assert.equal(app.nodes.length, 3);
  assert.equal(app.wires.length, 1);
  const folder = buildScopeView(index, { level: "folder", path: "src/" });
  assert.deepEqual(folder.nodes.map((n) => n.name), ["a.ts"]);
});

test("diff: CRLF paths trimmed, octal-quoted paths unescaped, huge hunks clamped", () => {
  const crlf = parseUnifiedDiff(
    "diff --git a/src/a.ts b/src/a.ts\r\n--- a/src/a.ts\r\n" +
    "+++ b/src/a.ts\r\n@@ -1 +1 @@\r\n+new\r\n");
  assert.equal(crlf[0].file, "src/a.ts");
  assert.equal(crlf[0].added, 1);
  const octal = parseUnifiedDiff(
    'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"\n' +
    '--- "a/src/caf\\303\\251.ts"\n+++ "b/src/caf\\303\\251.ts"\n' +
    "@@ -1 +1 @@\n+x\n");
  assert.equal(octal[0].file, "src/café.ts");
  const huge = parseUnifiedDiff(
    "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n" +
    "@@ -1,999999999 +1,999999999 @@\n+one\n" +
    "diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n" +
    "@@ -1 +1 @@\n+two\n");
  assert.deepEqual(huge.map((d) => [d.file, d.added]),
    [["src/a.ts", 1], ["src/b.ts", 1]]);
});

test("liveAttach: path map root edge and a=b=c keeps the rest", () => {
  const map = parsePathMap("/=root,a=b=c,/app=server");
  assert.equal(mapContainerPath("/src/db.ts", map), "root/src/db.ts");
  assert.equal(mapContainerPath("/app/src/db.ts", map), "server/src/db.ts");
  assert.ok(map.some(([from, to]) => from === "a" && to === "b=c"));
  assert.equal(snapToGrid(Number.NaN), 0);
  assert.equal(snapToGrid(Number.POSITIVE_INFINITY), 0);
  assert.equal(snapToGrid(30), 22);
});

// --- 6. Cast-ternary stripping ---

test("stripTypes: cast and satisfies before a ternary strip correctly", async () => {
  for (const src of [
    "const q = x as string ? 1 : 2;",
    "const q = x satisfies string ? 1 : 2;",
    "const q = x as string | null ? 1 : 2;",
    "function f() { return x as string ? 1 : 2; }",
    "const q = cond ? x as string : y;",
  ]) {
    assert.doesNotThrow(() => new Function(stripTypes(src)), src);
  }
  assert.match(stripTypes("const q = x as string ? 1 : 2;"), /\? 1 : 2/);
  const result = await probe([F("a.ts",
    'export function pick(x: string) { return x as string ? "yes" : "no"; }')],
    "pick", { x: "hi" });
  assert.equal(result.returnText, "yes");
});

test("stripTypes: conditional and mapped types still strip", () => {
  for (const src of [
    "type X = A extends B ? C : D; const v = 1;",
    "const v = x as (A extends B ? C : D);",
    "function f(): A extends B ? C : D { return x; }",
    "type M = { [K in T]?: string }; const v = 2;",
    "const v = x as { a?: string };",
    "let v: A extends B ? C : D = x;",
  ]) {
    assert.doesNotThrow(() => new Function(stripTypes(src)), src);
  }
});

// --- 7. JSX probe ---

test("jsx transform: comparisons, generics, and strings untouched", () => {
  assert.equal(transformJsx("const ok = a < b && c > d;"),
    "const ok = a < b && c > d;");
  assert.equal(transformJsx("const v = foo<string>(x);"),
    "const v = foo<string>(x);");
  assert.equal(transformJsx('const s = "<div>{x}</div>";'),
    'const s = "<div>{x}</div>";');
  assert.equal(transformJsx("const re = /<div>/g;"), "const re = /<div>/g;");
  assert.match(transformJsx("return <div className=\"x\">{1 + 1}</div>;"),
    /__jsx\("div", \{ className: "x" \}, \(1 \+ 1\)\)/);
});

test("probe: JSX component returns an element object, hooks stubbed", async () => {
  const card = await probe([F("Card.tsx",
    "export function Card(props: { title: string }) {\n" +
    "  return <div className=\"card\"><h2>{props.title}</h2></div>;\n}")],
    "Card", { props: '{"title":"Hello"}' });
  assert.match(card.returnText ?? "", /"type":"div"/);
  assert.match(card.returnText ?? "", /Hello/);
  const hooks = await probe([F("C.tsx",
    'import { useState, useMemo } from "react";\n' +
    "export function C() { const [n] = useState(5); " +
    "const doubled = useMemo(() => n * 2, [n]); " +
    "return <button>{doubled}</button>; }")], "C");
  assert.match(hooks.returnText ?? "", /"type":"button"/);
  assert.match(hooks.returnText ?? "", /10/);
  const list = await probe([F("List.tsx",
    "function Row({ label }: { label: string }) { return <li>{label}</li>; }\n" +
    "export const List = ({ items }: { items: string[] }) => (\n" +
    "  <ul>{items.map((it) => <Row key={it} label={it} />)}</ul>);")],
    "List", { input: '{"items":["a","b"]}' });
  assert.match(list.returnText ?? "", /"type":"ul"/);
});

// --- 8. Class-method probe ---

test("probe: class instance method constructs with mocked args and notes it", async () => {
  const result = await probe([F("svc.ts",
    "export class Counter {\n  private count = 0;\n" +
    "  constructor(private step: number) {}\n" +
    "  increment(by: number) { this.count += by * this.step; return this.count; }\n}")],
    "increment", { by: "3" });
  assert.equal(result.returnText?.startsWith("3"), true, result.returnText);
  assert.match(result.returnText ?? "", /mocked constructor arguments \(step\)/);
});

test("probe: static method, getter, default-export class, this preserved", async () => {
  const statik = await probe([F("svc.ts",
    'export class Svc { static describe() { return "svc"; } }')], "describe");
  assert.equal(statik.returnText, "svc");
  const getter = await probe([F("svc.ts",
    'export class Svc { get label() { return "svc"; } }')], "label");
  assert.match(getter.returnText ?? "", /^svc/);
  const fallback = await probe([F("svc.ts",
    "export default class Svc { run(x: number) { return x + 1; } }")],
    "run", { x: "1" });
  assert.match(fallback.returnText ?? "", /^2/);
  const anonymous = await probe([F("svc.ts",
    "export default class { run(x: number) { return x + 1; } }")],
    "run", { x: "1" });
  assert.match(anonymous.returnText ?? "", /^2/);
  const internal = await probe([F("svc.ts",
    "export class Svc { factor = 10; " +
    "scale(x: number) { return x * this.factor; } " +
    "twice(x: number) { return this.scale(x) * 2; } }")],
    "twice", { x: "2" });
  assert.match(internal.returnText ?? "", /^40/);
  const scaleResult = internal.results.find(
    (r) => r.nodeId.endsWith("#scale"));
  assert.equal(scaleResult?.callCount, 1);
});

test("probe: constructor node and #private method are honest", async () => {
  const ctor = await probe([F("svc.ts",
    "export class Svc { constructor(private step: number) {} }")],
    "constructor");
  assert.ok(!ctor.errorText, ctor.errorText);
  assert.match(ctor.returnText ?? "", /mocked constructor arguments/);
  const priv = await probe([F("svc.ts",
    "export class Svc { #secret() { return 42; } " +
    "reveal() { return this.#secret(); } }")], "secret");
  assert.match(priv.errorText ?? "", /#private/);
  const reveal = await probe([F("svc.ts",
    "export class Svc { #secret() { return 42; } " +
    "reveal() { return this.#secret(); } }")], "reveal");
  assert.match(reveal.returnText ?? "", /^42/);
  const throwing = await probe([F("svc.ts",
    'export class Svc { constructor() { throw new Error("needs config"); } ' +
    "run() { return 1; } }")], "run");
  assert.match(throwing.errorText ?? "", /Could not construct Svc/);
  assert.match(throwing.errorText ?? "", /needs config/);
});

// --- Live mode picker logic ---

test("live mode decision: explicit wins, remembered next, else pick with suggestion", () => {
  assert.deepEqual(decideLiveMode({
    explicitMode: "attach", rememberedMode: "spawn",
    inspectorListening: false,
  }), { action: "attach" });
  assert.deepEqual(decideLiveMode({
    rememberedMode: "attach", inspectorListening: false,
  }), { action: "attach" });
  assert.deepEqual(decideLiveMode({ inspectorListening: true }),
    { action: "pick", suggest: "attach" });
  assert.deepEqual(decideLiveMode({ inspectorListening: false }),
    { action: "pick", suggest: "spawn" });
  assert.deepEqual(decideLiveMode({
    explicitMode: "docker", inspectorListening: false,
  }), { action: "invalid" });
  assert.equal(inspectorListHasTarget(
    [{ type: "node", webSocketDebuggerUrl: "ws://127.0.0.1:9229/x" }]), true);
  assert.equal(inspectorListHasTarget([]), false);
  assert.equal(inspectorListHasTarget({}), false);
});

test("spawn exit message names command, code, output, and the Docker way out", () => {
  const message = spawnExitMessage({
    command: "node src/server.ts",
    code: 1,
    stderrLines: [
      "Debugger listening on ws://127.0.0.1:1234/x",
      "Error: Cannot find module './server'",
      "Waiting for the debugger to disconnect...",
    ],
    waitingForDebugger: true,
    inspectorAttached: false,
  });
  assert.match(message, /node src\/server\.ts/);
  assert.match(message, /Cannot find module/);
  assert.match(message, /never attached/);
  assert.match(message, /127\.0\.0\.1:9229:9229/);
  assert.match(message, /--inspect=0\.0\.0\.0:9229/);
  assert.doesNotMatch(message, /finished or crashed/);
});
