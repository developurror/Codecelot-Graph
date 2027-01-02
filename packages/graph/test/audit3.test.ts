// Regression tests for fix pass A2 (docs/AUDIT3_2027-01-01.md):
// JSX text masking, optional-chaining wires, async() arrows,
// decorated and generic-class members, export/barrel resolution,
// nested-body attribution, interface props, Vue defineProps,
// probe stripper generics/enums, and mock revival.

import assert from "node:assert/strict";
import test from "node:test";
import { indexFiles } from "../../shared/src/indexer.ts";
import {
  parseMockValue, runProbe, stripTypes,
} from "../../shared/src/probe.ts";
import {
  collectTypeDeclarations, mockTemplateForType, parseTypeFields,
} from "../../shared/src/mock.ts";
import type { GraphIndex } from "../../shared/src/types.ts";

const F = (path: string, text: string) => ({ path, text });

function nodeNamed(index: GraphIndex, name: string, file?: string) {
  return index.nodes.find((node) => node.name === name
    && (!file || node.range.file === file));
}

function wiresFrom(index: GraphIndex, name: string, file?: string) {
  const from = nodeNamed(index, name, file);
  assert.ok(from, `${name} indexed`);
  return index.wires
    .filter((wire) => wire.fromId === from.id)
    .map((wire) => index.nodes.find((node) => node.id === wire.toId)?.name);
}

function hasWire(
  index: GraphIndex, from: string, to: string,
  fromFile?: string, toFile?: string,
) {
  const fromNode = nodeNamed(index, from, fromFile);
  const toNode = nodeNamed(index, to, toFile);
  assert.ok(fromNode, `${from} indexed`);
  assert.ok(toNode, `${to} indexed`);
  return index.wires.some(
    (wire) => wire.fromId === fromNode.id && wire.toId === toNode.id);
}

// --- Indexer: JSX text ---

test("indexer: JSX prose with apostrophes creates no false wires", () => {
  const index = indexFiles([F("src/App.tsx", `
export function helper() { return 1; }
export function App() {
  return <div>
    <p>don't call it, it's helper() time, can't fail</p>
    <span>{helper()}</span>
  </div>;
}
`)]);
  assert.deepEqual(wiresFrom(index, "App"), ["helper"]);
});

test("indexer: JSX text alone does not wire, expressions do", () => {
  const index = indexFiles([F("src/App.tsx", `
export function helper() { return 1; }
export function Label() {
  return <p>press helper() to continue</p>;
}
export function Button() {
  return <button onClick={() => helper()}>go</button>;
}
`)]);
  assert.deepEqual(wiresFrom(index, "Label"), []);
  assert.deepEqual(wiresFrom(index, "Button"), ["helper"]);
});

// --- Indexer: optional chaining ---

test("indexer: optional-chaining calls wire", () => {
  const index = indexFiles([F("src/a.ts", `
export function helper() { return 1; }
const api = { save() { return 2; }, load() { return 3; } };
export function run() {
  helper?.();
  api?.save();
  api.save?.();
  api?.load?.();
}
`)]);
  const targets = wiresFrom(index, "run");
  assert.ok(targets.includes("helper"), targets.join(","));
  assert.ok(targets.includes("save"), targets.join(","));
  assert.ok(targets.includes("load"), targets.join(","));
});

// --- Indexer: async() arrows ---

test("indexer: async()=> no-space arrows indexed in all positions", () => {
  const index = indexFiles([F("src/a.ts", `
export function helper() { return 1; }
export const load = async()=> helper();
const handlers = { save: async()=> helper(), tap: async x => helper() };
class Svc { run = async()=> helper(); }
export default async()=> helper();
`)]);
  for (const name of ["load", "save", "tap", "run", "default"]) {
    assert.ok(nodeNamed(index, name), `${name} indexed`);
    assert.ok(hasWire(index, name, "helper"), `${name} wires to helper`);
  }
  assert.equal(nodeNamed(index, "run")?.ownerName, "Svc");
  assert.equal(nodeNamed(index, "default")?.defaultExport, true);
});

test("indexer: a call to a function named async is not an arrow", () => {
  const index = indexFiles([F("src/a.ts", `
function async() { return 1; }
export const value = async();
`)]);
  assert.equal(nodeNamed(index, "value"), undefined);
});

// --- Indexer: decorated and generic-class members ---

test("indexer: decorated methods and fields indexed with owner", () => {
  const index = indexFiles([F("src/a.ts", `
export function helper() { return 1; }
class Svc {
  @log save() { return helper(); }
  @log() load() { return helper(); }
  @ns.dec async run() { return helper(); }
  @log handler = () => helper();
}
`)]);
  for (const name of ["save", "load", "run", "handler"]) {
    assert.equal(nodeNamed(index, name)?.ownerName, "Svc", name);
    assert.ok(hasWire(index, name, "helper"), name);
  }
});

test("indexer: generic class object constraint methods and owner", () => {
  const index = indexFiles([F("src/a.ts", `
export function helper() { return 1; }
export class Repo<T extends { id: string }> {
  save(item: T) { return helper(); }
  load(id: string) { return helper(); }
}
export class FnRepo<T extends (x: string) => void> extends Repo<{ id: string }> {
  run() { return helper(); }
}
export function use(repo: Repo<{ id: string }>) { return repo.save({ id: "a" }); }
`)]);
  assert.equal(nodeNamed(index, "save")?.ownerName, "Repo");
  assert.equal(nodeNamed(index, "load")?.ownerName, "Repo");
  assert.equal(nodeNamed(index, "run")?.ownerName, "FnRepo");
  assert.ok(hasWire(index, "use", "save"));
});

// --- Indexer: exports and barrels ---

test("indexer: export alias, default, star, and barrel resolution", () => {
  const index = indexFiles([
    F("src/a.ts", `
export function helper() { return 1; }
function local() { return 2; }
export { local as assist };
export default helper;
`),
    F("src/mid.ts", `
export { helper as helped } from "./a";
export * from "./a";
`),
    F("src/index.ts", `
export * from "./mid";
export * as ns from "./a";
`),
    F("src/use.ts", `
import { assist, helped, helper } from "./index";
import { ns } from "./index";
import def from "./a";
export function run() {
  return assist() + helped() + helper() + ns.helper() + def();
}
`),
  ]);
  assert.ok(hasWire(index, "run", "local", "src/use.ts", "src/a.ts"));
  assert.ok(hasWire(index, "run", "helper", "src/use.ts", "src/a.ts"));
  assert.equal(
    index.nodes.filter((node) => node.name.startsWith("unresolved")).length,
    0);
  assert.equal(nodeNamed(index, "local", "src/a.ts")?.exported, true);
});

test("indexer: export default arrow is a node default imports reach", () => {
  const index = indexFiles([
    F("src/a.ts", `
export function helper() { return 1; }
export default () => helper();
`),
    F("src/use.ts", `
import run from "./a";
export function go() { return run(); }
`),
  ]);
  assert.ok(nodeNamed(index, "default", "src/a.ts"));
  assert.ok(hasWire(index, "go", "default", "src/use.ts", "src/a.ts"));
  assert.ok(hasWire(index, "default", "helper", "src/a.ts", "src/a.ts"));
});

// --- Indexer: nested attribution ---

test("indexer: calls wire only from the innermost node", () => {
  const index = indexFiles([F("src/a.ts", `
export function helper() { return 1; }
export function direct() { return helper(); }
export function outer() {
  function inner() { return helper(); }
  const arrow = () => helper();
  const box = { method() { return helper(); } };
  return inner() + arrow() + box.method();
}
`)]);
  assert.deepEqual(wiresFrom(index, "direct"), ["helper"]);
  const outerTargets = wiresFrom(index, "outer");
  assert.ok(!outerTargets.includes("helper"), outerTargets.join(","));
  assert.ok(hasWire(index, "inner", "helper"));
  assert.ok(hasWire(index, "arrow", "helper"));
  assert.ok(hasWire(index, "method", "helper"));
});

// --- Indexer: interface props and undefined/null arrows ---

test("indexer: interface function-type props are not methods", () => {
  const index = indexFiles([F("src/a.ts", `
export function helper() { return 1; }
interface Props {
  onClose: () => Promise<void>;
  onSave: () => { id: string };
  title: string;
}
type Handlers = { onTap: () => void };
const cfg: { onTap: () => void } = { onTap: () => helper() };
const real = {
  nothing: () => undefined,
  empty: () => null,
  save: () => helper(),
};
`)]);
  for (const name of ["onClose", "onSave"]) {
    assert.equal(nodeNamed(index, name), undefined, name);
  }
  assert.equal(nodeNamed(index, "onTap")?.ownerName, "cfg");
  assert.ok(nodeNamed(index, "nothing"), "undefined arrow indexed");
  assert.ok(nodeNamed(index, "empty"), "null arrow indexed");
  assert.ok(hasWire(index, "save", "helper"));
});

// --- Indexer: Vue defineProps ---

test("indexer: Vue defineProps comma props and interface reference", () => {
  const inline = indexFiles([F("src/Card.vue", `
<script setup lang="ts">
defineProps<{ title: string, count?: number, onSave: () => void }>();
</script>
<template><div>{{ title }}</div></template>
`)]);
  const card = inline.nodes.find((node) => node.kind === "component");
  assert.ok(card);
  assert.deepEqual(
    card.inputs.map((input) => input.name),
    ["title", "count", "onSave"]);
  assert.equal(card.inputs[1].optional, true);

  const byRef = indexFiles([
    F("src/types.ts", `
export interface CardProps {
  title: string;
  count?: number;
  onSave: () => void;
}
`),
    F("src/Card.vue", `
<script setup lang="ts">
import type { CardProps } from "./types";
defineProps<CardProps>();
</script>
<template><div>{{ title }}</div></template>
`),
  ]);
  const refCard = byRef.nodes.find((node) => node.kind === "component");
  assert.ok(refCard);
  assert.deepEqual(
    refCard.inputs.map((input) => input.name),
    ["title", "count", "onSave"]);
});

test("indexer: Vue template handlers resolve without quadratic blowup", () => {
  const handlers = Array.from({ length: 400 }, (_, i) =>
    `  <button @click="save${i}">x</button>`).join("\n");
  const methods = Array.from({ length: 400 }, (_, i) =>
    `function save${i}() { return ${i}; }`).join("\n");
  const started = Date.now();
  const index = indexFiles([F("src/Big.vue", `
<script setup lang="ts">
${methods}
</script>
<template>
${handlers}
</template>
`)]);
  assert.ok(Date.now() - started < 4000, `${Date.now() - started}ms`);
  const handlerIds = new Set(index.nodes
    .filter((node) => /^save\d+$/.test(node.name))
    .map((node) => node.id));
  const targets = index.wires
    .filter((wire) => handlerIds.has(wire.toId)).length;
  assert.ok(targets >= 400, `${targets} handler wires`);
});

// --- Probe stripper ---

function parses(code: string): boolean {
  try {
    new Function(code.replace(/^export\s+default\s+/m, "return ")
      .replace(/^export\s+/gm, ""));
    return true;
  } catch {
    return false;
  }
}

test("stripper: class generic constraints and anonymous classes", () => {
  const cases = [
    "class Repo<T extends (x: string) => void> extends Base<T> { field: T; save(x: T) { return x; } }",
    "class Repo<T extends { id: string } = { id: string }> { save() { return 1; } }",
    "class Repo<T extends Record<string, { id?: string }>> extends Base<T> implements Foo<T> { save() { return 1; } }",
    "const S = class<T> extends Base<T> { field: T; save(x: T) { return x; } };",
    "export default class<T extends { id: string }> extends Base<T> { field: T; save() { return 1; } }",
    "const S = class extends mixin({}) { field: string; save(x: number) { return x; } };",
    "class Svc { @log save() { return 1; } @ns.dec async run() { return 2; } }",
  ];
  for (const source of cases) {
    const out = stripTypes(source);
    assert.ok(parses(out), `${source}\n -> ${out}`);
    assert.ok(!out.includes("extends {"), out);
  }
});

test("stripper: generic call with nested object type containing ?", () => {
  const out = stripTypes(
    "const rows = db.select<{ id?: string; nested: { count?: number } }>().from(users);");
  assert.equal(out.trim(), "const rows = db.select().from(users);");
  const comparison = stripTypes(
    "const x = a < b ? c : d > (e);");
  assert.ok(comparison.includes("a < b ? c : d > (e)"), comparison);
});

test("stripper: interface/type/enum not at line start", () => {
  const cases = [
    "function f() { type T = { a: string }; const x: T = { a: 'y' }; return x; }",
    "function f() { interface Foo { a: string } const x: Foo = { a: 'y' }; return x; }",
    "const a = {}; interface Foo { a: string } const x: Foo = { a: 'y' };",
    "function f() { enum E { A, B = 5, C } return E; }",
  ];
  for (const source of cases) {
    const out = stripTypes(source);
    assert.ok(parses(out), `${source}\n -> ${out}`);
  }
});

test("stripper: enum reverse mapping", () => {
  const simple = stripTypes("enum Dir { Up, Down = 5, Left }");
  const Dir = new Function(`${simple}; return Dir;`)();
  assert.equal(Dir.Up, 0);
  assert.equal(Dir[0], "Up");
  assert.equal(Dir[5], "Down");
  assert.equal(Dir[6], "Left");

  const mixed = stripTypes(
    "enum E { A = 1 << 2, B, C = 'x', D = 10, E2 }");
  const E = new Function(`${mixed}; return E;`)();
  assert.equal(E.A, 4);
  assert.equal(E[4], "A");
  assert.equal(E[5], "B");
  assert.equal(E.C, "x");
  assert.equal(E.x, undefined);
  assert.equal(E[11], "E2");
});

// --- Mock ---

test("mock: type alias object suffix is not truncated", () => {
  const files = [
    F("a.ts", "type Post = { id: number } & { title: string };"),
    F("b.ts", "type Posts = { id: number }[];"),
    F("c.ts", "type Maybe = { id: number } | null;"),
  ];
  const declarations = collectTypeDeclarations(files);
  const intersection = mockTemplateForType("Post", declarations, ["a.ts"]);
  assert.ok((intersection.template ?? "").includes('"id"'), intersection.template);
  assert.ok((intersection.template ?? "").includes('"title"'), intersection.template);
  const array = mockTemplateForType("Posts", declarations, ["b.ts"]);
  assert.ok((array.template ?? "").trim().startsWith("["), array.template);
  const union = mockTemplateForType("Maybe", declarations, ["c.ts"]);
  assert.ok((union.template ?? "").includes('"id"'), union.template);
});

test("mock: quoted keys keep their exact names", () => {
  const fields = parseTypeFields(
    "'content-type': string; \"x-custom\"?: number; plain: boolean");
  assert.deepEqual(fields.map((field) => field.name),
    ["content-type", "x-custom", "plain"]);
  assert.equal(fields[1].optional, true);
  const template = mockTemplateForType("Post",
    collectTypeDeclarations([
      F("a.ts", "type Post = { 'content-type': string; plain: boolean };"),
    ]), ["a.ts"]);
  assert.ok((template.template ?? "").includes('"content-type"'), template.template);
});

test("mock: nested Date/Set/Map/bigint revival", () => {
  const value = parseMockValue(
    JSON.stringify({
      at: "2027-01-01T00:00:00.000Z",
      tags: ["a"],
      counts: { a: 1 },
      total: "42",
      nested: { when: "2027-01-02T00:00:00.000Z" },
      list: ["2027-01-03T00:00:00.000Z"],
    }),
    "{ at: Date; tags: Set<string>; counts: Map<string, number>; "
    + "total: bigint; nested: { when: Date }; list: Date[] }",
  ) as Record<string, unknown>;
  assert.ok(value.at instanceof Date);
  assert.ok(value.tags instanceof Set);
  assert.ok(value.counts instanceof Map);
  assert.equal(value.total, 42n);
  assert.ok((value.nested as Record<string, unknown>).when instanceof Date);
  assert.ok((value.list as unknown[])[0] instanceof Date);
});

test("mock: Promise unwrap parsing", () => {
  assert.equal(parseMockValue("42", "Promise<number>"), 42);
  const date = parseMockValue(
    "2027-01-01T00:00:00.000Z", "Promise<Date>");
  assert.ok(date instanceof Date);
  assert.deepEqual(
    parseMockValue('{"id": 1}', "Promise<{ id: number }>"), { id: 1 });
});

test("mock: named interface fields revive through the probe", async () => {
  const files = [
    F("src/types.ts", `
export interface Post {
  at: Date;
  tags: Set<string>;
  total: bigint;
}
`),
    F("src/run.ts", `
import type { Post } from "./types";
export function describe(post: Post) {
  return [
    post.at instanceof Date,
    post.tags instanceof Set,
    typeof post.total,
  ].join(",");
}
`),
  ];
  const index = indexFiles(files);
  const entry = nodeNamed(index, "describe", "src/run.ts");
  assert.ok(entry);
  const result = await runProbe(files, index, entry.id, {
    post: JSON.stringify({
      at: "2027-01-01T00:00:00.000Z", tags: ["a"], total: "42",
    }),
  }, { timeoutMs: 2000 });
  const run = result.results.find((item) => item.nodeId === entry.id);
  assert.equal(run?.valueText, "true,true,bigint", JSON.stringify(result));
});
