// Regression tests for the 2027-01-01 audit fix pass.
// One test per bug category in docs/AUDIT_2027-01-01.md.

import assert from "node:assert/strict";
import test from "node:test";
import { indexFiles } from "../../shared/src/indexer.ts";
import { parseMockValue, runProbe, stripTypes } from "../../shared/src/probe.ts";
import { parseUnifiedDiff, mapDiffToNodes } from "../../shared/src/diff.ts";
import { mockTemplateForType, collectTypeDeclarations, collectDrizzleTables } from "../../shared/src/mock.ts";
import { parseCommand, startLive } from "../src/live.ts";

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

// A. Probe entry call timeout: sync, async-sync, and async hangs.
test("probe times out instead of hanging on infinite loops", async () => {
  const sync = await probe(
    [{ path: "a.ts", text: "export function spin() { while (true) {} }" }],
    "spin", {}, 300);
  assert.match(sync.errorText ?? "", /timed out/i);
  const asyncSync = await probe(
    [{ path: "a.ts", text: "export async function spin() { while (true) {} }" }],
    "spin", {}, 300);
  assert.match(asyncSync.errorText ?? "", /timed out/i);
  const asyncHang = await probe(
    [{ path: "a.ts", text: "export async function hang() { await new Promise(() => {}); }" }],
    "hang", {}, 300);
  assert.match(asyncHang.errorText ?? "", /timed out/i);
});

// B. Return-annotation stripping must not eat a ternary else branch.
test("stripTypes keeps ternary else branches", () => {
  assert.equal(stripTypes("const x = cond ? f() : g;").trim(),
    "const x = cond ? f() : g;");
  assert.equal(stripTypes("const x = cond ? f() : { a: 1 };").trim(),
    "const x = cond ? f() : { a: 1 };");
  assert.equal(
    stripTypes("function f(): string { return 'x'; }").trim(),
    "function f() { return 'x'; }");
  assert.equal(
    stripTypes("const o = { m(): number { return 1; } };").trim(),
    "const o = { m() { return 1; } };");
});

// C. Strip passes never corrupt strings, comments, regex, templates.
test("stripTypes leaves literal content untouched", () => {
  const source = [
    "const s = 'const y: number = 2; x as string';",
    "// function fake(): void {}",
    "const re = /a{2,3}:b/;",
    "const t = `const q: T ${1 as number}`;",
    "const n: number = 3;",
  ].join("\n");
  const out = stripTypes(source);
  assert.ok(out.includes("'const y: number = 2; x as string'"), out);
  assert.ok(out.includes("// function fake(): void {}"), out);
  assert.ok(out.includes("/a{2,3}:b/"), out);
  assert.ok(out.includes("`const q: T ${1}`"), out);
  assert.ok(out.includes("const n = 3;"), out);
});

// D. Indexer body extraction with braces in strings/comments/regex,
// object return types, and expression arrows.
test("indexer bodies end at the real closing brace", () => {
  const index = indexFiles([{
    path: "a.ts",
    text: [
      "export function make(): { id: number } {",
      "  const s = '}}}'; // }}}",
      "  const re = /\\}/;",
      "  return { id: helper() };",
      "}",
      "export const pick = (flag: boolean) => flag ? helper() : 0",
      "export function helper() { return 1; }",
      "export function after() { return 'helper() in a string'; }",
    ].join("\n"),
  }]);
  const make = index.nodes.find((node) => node.name === "make");
  assert.equal(make?.range.endLine, 5);
  const pick = index.nodes.find((node) => node.name === "pick");
  assert.equal(pick?.range.endLine, 6);
  const helper = index.nodes.find((node) => node.name === "helper");
  assert.ok(index.wires.some((wire) =>
    wire.fromId === make?.id && wire.toId === helper?.id));
  assert.ok(index.wires.some((wire) =>
    wire.fromId === pick?.id && wire.toId === helper?.id));
  const after = index.nodes.find((node) => node.name === "after");
  assert.ok(!index.wires.some((wire) =>
    wire.fromId === after?.id && wire.toId === helper?.id),
    "call inside a string must not wire");
});

// E. const x = (expr) is not a function.
test("parenthesized values are not indexed as functions", () => {
  const index = indexFiles([{
    path: "a.ts",
    text: "export const total = (1 + 2);\nexport const fn = (x: number) => x;",
  }]);
  assert.ok(!index.nodes.some((node) => node.name === "total"));
  assert.ok(index.nodes.some((node) => node.name === "fn"));
});

// F. Duplicate names get distinct ids; unique ids stay stable.
test("duplicate node names get line-suffixed ids", () => {
  const index = indexFiles([{
    path: "a.ts",
    text: [
      "export const api = { list() { return 1; } };",
      "export const other = { list() { return 2; } };",
      "export function unique() { return api.list(); }",
    ].join("\n"),
  }]);
  const lists = index.nodes.filter((node) => node.name === "list");
  assert.equal(lists.length, 2);
  assert.notEqual(lists[0].id, lists[1].id);
  assert.ok(lists.every((node) => node.id.includes("@")));
  assert.equal(index.nodes.find((node) => node.name === "unique")?.id,
    "a.ts#unique");
});

// G. Oversized files are skipped with a note, not indexed slowly.
test("indexer skips oversized files with a note", () => {
  const big = `export function big() { return "${"x".repeat(1_100_000)}"; }`;
  const index = indexFiles([
    { path: "big.ts", text: big },
    { path: "small.ts", text: "export function small() { return 1; }" },
  ]);
  assert.ok(!index.nodes.some((node) => node.name === "big"));
  assert.ok(index.nodes.some((node) => node.name === "small"));
  assert.equal(index.skippedFiles, 1);
  assert.ok(index.notes?.some((note) => note.includes("big.ts")));
});

// H. Generic calls, aliased/namespace imports, member calls, JSX,
// HTTP wrappers and parameter-name-insensitive routes.
test("indexer wires generics, aliases, namespaces, methods, JSX", () => {
  const index = indexFiles([
    {
      path: "lib.ts",
      text: [
        "export function helper<T>(value: T) { return value; }",
        "export const api = { list() { return []; } };",
      ].join("\n"),
    },
    {
      path: "main.tsx",
      text: [
        "import { helper as assist, api } from './lib.ts';",
        "import * as lib from './lib.ts';",
        "export function Card() { return null; }",
        "export function main() {",
        "  const a = assist<number>(1);",
        "  const b = lib.helper(2);",
        "  const c = api.list();",
        "  const d = Object.entries({});",
        "  return <section><Card /></section>;",
        "}",
      ].join("\n"),
    },
  ]);
  const main = index.nodes.find((node) => node.name === "main");
  const targets = index.wires
    .filter((wire) => wire.fromId === main?.id)
    .map((wire) => index.nodes.find((node) => node.id === wire.toId)?.name);
  assert.ok(targets.includes("helper"), JSON.stringify(targets));
  assert.ok(targets.includes("list"), JSON.stringify(targets));
  assert.ok(targets.includes("Card"), JSON.stringify(targets));
  assert.ok(!targets.includes("entries"), JSON.stringify(targets));
});

test("http wrappers wire to routes with different parameter names", () => {
  const index = indexFiles([
    {
      path: "client.ts",
      text: "export async function load(id: number) { return requestJson(`/users/${id}`); }",
    },
    {
      path: "server.ts",
      text: "declare const router: any;\nrouter.get('/users/:userId', () => ({}));",
    },
  ]);
  const load = index.nodes.find((node) => node.name === "load");
  const route = index.nodes.find((node) => node.kind === "route");
  const wire = index.wires.find((candidate) =>
    candidate.fromId === load?.id && candidate.toId === route?.id);
  assert.equal(wire?.confidence, "guessed");
});

// I. Strip: leading-pipe unions, predicates, this params, overloads,
// abstract members, parameter properties, generic heritage.
test("stripTypes handles the audit syntax list", () => {
  const cases: Array<[string, string]> = [
    ["type X =\n  | 'a'\n  | 'b';\nconst v: X = 'a';", "const v = 'a';"],
    ["function isStr(x: unknown): x is string { return true; }",
      "function isStr(x) { return true; }"],
    ["function f(this: Foo, x: number) { return x; }",
      "function f(x) { return x; }"],
    ["abstract class Shape { abstract area(): number; }",
      "class Shape {  }"],
  ];
  for (const [source, expected] of cases) {
    assert.equal(stripTypes(source).trim(), expected, source);
  }
  const repo = stripTypes(
    "class Repo extends Base<Row> { constructor(private db: Db) { super(); } }");
  assert.ok(repo.includes("class Repo extends Base"), repo);
  assert.ok(repo.includes("this.db = db;"), repo);
  // Forms found retesting on JobRadar/arena/Codecelot sources.
  assert.equal(
    stripTypes("function f(x: MapObject['kind']) { return x; }").trim(),
    "function f(x) { return x; }");
  assert.equal(
    stripTypes("const rules: { name: string }[] = [];").trim(),
    "const rules = [];");
  assert.equal(
    stripTypes("const tick = () => { const input: Input = make(); };").trim(),
    "const tick = () => { const input = make(); };");
  assert.equal(
    stripTypes("const f = vi.fn(async (): Promise<Result> => run());").trim(),
    "const f = vi.fn(async () => run());");
  assert.equal(
    stripTypes("function close<T extends { status?: string }>(items: T[]) { return items; }").trim(),
    "function close(items) { return items; }");
  assert.equal(
    stripTypes("const props = defineProps<{ open: boolean }>();").trim(),
    "const props = defineProps();");
  const overloads = stripTypes(
    "function f(x: string): string; function f(x: unknown) { return x; }");
  assert.ok(!overloads.includes("function f(x);"), overloads);
});

// J/K. Diff: context is not changed; deleted/renamed/binary entries;
// header-like content lines stay content.
test("diff parser handles deleted, renamed, binary, tricky content", () => {
  const diffs = parseUnifiedDiff([
    "diff --git a/gone.ts b/gone.ts",
    "deleted file mode 100644",
    "--- a/gone.ts",
    "+++ /dev/null",
    "@@ -1,1 +0,0 @@",
    "-export function gone() {}",
    "diff --git a/old.ts b/new.ts",
    "similarity index 90%",
    "rename from old.ts",
    "rename to new.ts",
    "--- a/old.ts",
    "+++ b/new.ts",
    "@@ -1 +1 @@",
    "-const a = 1;",
    "+const a = 2;",
    "diff --git a/logo.png b/logo.png",
    "Binary files a/logo.png and b/logo.png differ",
    "diff --git a/tricky.ts b/tricky.ts",
    "--- a/tricky.ts",
    "+++ b/tricky.ts",
    "@@ -1,1 +1,2 @@",
    " const s = 1;",
    "++++ not a header",
  ].join("\n"));
  assert.deepEqual(diffs.map((diff) => [diff.file, diff.status]), [
    ["gone.ts", "deleted"],
    ["new.ts", "renamed"],
    ["logo.png", "binary"],
    ["tricky.ts", "modified"],
  ]);
  assert.equal(diffs[0].removed, 1);
  assert.equal(diffs[1].oldFile, "old.ts");
  assert.equal(diffs[3].added, 1);

  // A node touched only by context lines is not changed.
  const index = indexFiles([{
    path: "a.ts",
    text: "export function a() {\n  return 1;\n}\nexport function b() {\n  return 2;\n}",
  }]);
  const contextOnly = parseUnifiedDiff([
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,3 +1,3 @@",
    " export function a() {",
    "-  return 1;",
    "+  return 10;",
    " }",
  ].join("\n"));
  const mapped = mapDiffToNodes(index, contextOnly);
  const byName = (name: string) =>
    Object.values(mapped).find((entry) =>
      index.nodes.find((node) => node.id === entry.nodeId)?.name === name);
  assert.equal(byName("a")?.changed, true);
  assert.equal(byName("b")?.changed, false);
});

// L. Spawn live: quoted args and empty command.
test("parseCommand honors quotes; empty live command errors plainly", async () => {
  assert.deepEqual(parseCommand(`node "my app/server.js" --flag='a b'`),
    ["node", "my app/server.js", "--flag=a b"]);
  const note = await new Promise<string>((resolve) => {
    startLive("   ", ".", indexFiles([]), () => {},
      (_running, text) => resolve(text));
  });
  assert.match(note, /empty/i);
});

// N. Probe: cycles, shared globals, sandbox globals, defaults,
// enum expressions, CommonJS require, route refusal.
test("probe handles cycles, globals, defaults, enums, require", async () => {
  const cycle = await probe([
    { path: "a.ts", text: "import { b } from './b.ts'; export function a() { return 'a' + b(); }" },
    { path: "b.ts", text: "import { a } from './a.ts'; export function b() { return 'b'; } export function callA() { return a(); }" },
  ], "callA");
  assert.equal(cycle.returnText, "ab");

  const globals = await probe([
    { path: "a.ts", text: "globalThis.shared = 41; export function setShared() { return 1; }" },
    { path: "b.ts", text: "import './a.ts'; export function readShared() { return globalThis.shared + 1; }" },
  ], "readShared");
  assert.equal(globals.returnText, "42");

  const sandbox = await probe([{
    path: "a.ts",
    text: "export function enc(s: string) { return Buffer.from(s).toString('base64') + new URL('https://x.test/p').pathname; }",
  }], "enc", { s: "hi" });
  assert.equal(sandbox.returnText, "aGk=/p");

  const defaults = await probe([{
    path: "a.ts",
    text: "export function greet(name: string = 'world') { return 'hi ' + name; }",
  }], "greet");
  assert.equal(defaults.returnText, "hi world");

  const enumResult = await probe([{
    path: "a.ts",
    text: "enum Flags { None = 0, Read = 1 << 1, Write } export function flags() { return Flags.Write; }",
  }], "flags");
  assert.equal(enumResult.returnText, "3");

  const cjs = await probe([
    { path: "a.ts", text: "const { helper } = require('./b.ts'); export function main() { return helper(); }" },
    { path: "b.ts", text: "export function helper() { return 'helped'; }" },
  ], "main");
  assert.equal(cjs.returnText, "helped");

  const routeIndex = indexFiles([{
    path: "server.ts",
    text: "declare const router: any;\nrouter.get('/x', () => 1);",
  }]);
  const route = routeIndex.nodes.find((node) => node.kind === "route");
  assert.ok(route);
  // No files loaded, so no handler was captured: honest error,
  // not a dead refusal (route probe runs Express-style chains).
  const refused = await runProbe([], routeIndex, route.id, {});
  assert.match(refused.errorText ?? "", /No runnable handler was captured/);
});

// O. Mock: generic substitution, Pick/Omit/Record, Map/Set revival,
// drizzle callback tables.
test("mock templates substitute generics and utility types", () => {
  const files = [{
    path: "a.ts",
    text: [
      "interface Box<T> { value: T; label: string }",
      "interface User { id: number; name: string; secret: string }",
    ].join("\n"),
  }];
  const declarations = collectTypeDeclarations(files);
  const box = mockTemplateForType("Box<number>", declarations, ["a.ts"]);
  assert.deepEqual(JSON.parse(box.template ?? "{}"),
    { value: 0, label: "" });
  const picked = mockTemplateForType(
    "Pick<User, 'id' | 'name'>", declarations, ["a.ts"]);
  assert.deepEqual(JSON.parse(picked.template ?? "{}"),
    { id: 0, name: "" });
  const omitted = mockTemplateForType(
    "Omit<User, 'secret'>", declarations, ["a.ts"]);
  assert.deepEqual(JSON.parse(omitted.template ?? "{}"),
    { id: 0, name: "" });
  const record = mockTemplateForType(
    "Record<'a' | 'b', number>", declarations, ["a.ts"]);
  assert.deepEqual(JSON.parse(record.template ?? "{}"), { a: 0, b: 0 });

  const map = parseMockValue('{"a": 1}', "Map<string, number>");
  assert.ok(map instanceof Map && map.get("a") === 1);
  const set = parseMockValue("[1, 2]", "Set<number>");
  assert.ok(set instanceof Set && set.has(2));
  assert.equal(parseMockValue("42", "string | number"), 42);
  assert.equal(parseMockValue("hello", "string | number"), "hello");

  const tables = collectDrizzleTables([{
    path: "schema.ts",
    text: "export const posts = sqliteTable('posts', (t) => ({ id: t.integer(), title: t.text() }));",
  }]);
  assert.deepEqual(tables.get("posts")?.[0].fields.map((field) => field.name),
    ["id", "title"]);
});

// J. Live: arrow functions light, neighbours do not.
test("live lights arrow and declaration functions, not neighbours", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "codecelot-live-"));
  const source = [
    "const arrowTick = () => { return Date.now(); };",
    "function declTick() { return Date.now(); }",
    "function neighbour() { return 0; }",
    "setInterval(() => { arrowTick(); declTick(); }, 50);",
  ].join("\n");
  writeFileSync(join(dir, "app.js"), source);
  const index = indexFiles([{ path: "app.js", text: source }]);
  const lit: string[] = [];
  const session = startLive("node app.js", dir, index,
    (nodeId) => lit.push(nodeId), () => {});
  try {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline
      && !(lit.some((id) => id.endsWith("#arrowTick"))
        && lit.some((id) => id.endsWith("#declTick")))) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(lit.some((id) => id.endsWith("#arrowTick")), JSON.stringify(lit));
    assert.ok(lit.some((id) => id.endsWith("#declTick")), JSON.stringify(lit));
    assert.ok(!lit.some((id) => id.endsWith("#neighbour")), JSON.stringify(lit));
  } finally {
    session.stop();
  }
});
