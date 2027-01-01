// Specs for the indexer and probe, run against small inline fixtures.
// These are the minimum acceptance checks for steps 2 and 5.

import assert from "node:assert/strict";
import test from "node:test";
import { indexFiles } from "../../shared/src/indexer.ts";
import { parseMockValue, runProbe } from "../../shared/src/probe.ts";
import { checkMockJson, mockEditorKey } from "../../shared/src/mockJson.ts";

const files = [
  {
    path: "src/colours.ts",
    text: `export interface Colour { name: string; hue: number }
export function sortColours(colours: Colour[]) {
  return [...colours].sort((a, b) => a.hue - b.hue);
}`,
  },
  {
    path: "src/export.ts",
    text: `import { sortColours } from "./colours.ts";
export async function exportPalette(paletteId: string, colours: Colour[], format: 'json' | 'css', includeNames: boolean) {
  const sorted = sortColours(colours);
  return sorted.map((colour) => colour.name).join(",");
}`,
  },
  {
    path: "src/PaletteCard.tsx",
    text: `import { exportPalette } from "./export.ts";
export function PaletteCard() {
  return <button onClick={() => exportPalette("pal_1", [], "json", true)}>Export</button>;
}`,
  },
];

test("index finds blocks, wires, entry points, external callers", () => {
  const index = indexFiles(files);
  const names = index.nodes.map((node) => node.name);
  assert.ok(names.includes("exportPalette"));
  assert.ok(names.includes("sortColours"));
  assert.ok(names.includes("User action"));
  const entry = index.nodes.find((node) => node.name === "exportPalette");
  assert.equal(entry?.entryPoint, true);
  assert.deepEqual(entry?.inputs.map((input) => input.name),
    ["paletteId", "colours", "format", "includeNames"]);
  assert.equal(entry?.inputs[0].typeText, "string");
  const wire = index.wires.find((candidate) =>
    candidate.fromId.endsWith("#exportPalette") &&
    candidate.toId.endsWith("#sortColours"));
  assert.equal(wire?.confidence, "resolved");
});

test("mock values parse by type", () => {
  assert.equal(parseMockValue("true", "boolean"), true);
  assert.equal(parseMockValue("42", "number"), 42);
  assert.deepEqual(parseMockValue("[red, teal]", "Colour[]"), ["red", "teal"]);
  assert.equal(parseMockValue("json", "'json' | 'css'"), "json");
});

test("probe runs the chain and records values per node", async () => {
  const index = indexFiles(files);
  const entry = index.nodes.find((node) => node.name === "exportPalette");
  assert.ok(entry);
  const result = await runProbe(files, index, entry.id, {
    paletteId: "pal_42",
    colours: '[{"name":"red","hue":0},{"name":"teal","hue":180}]',
    format: "json",
    includeNames: "true",
  });
  assert.equal(result.errorText, undefined);
  assert.equal(result.returnText, "red,teal");
  const sort = result.results.find((entryResult) =>
    entryResult.nodeId.endsWith("#sortColours"));
  assert.equal(sort?.status, "ok");
  assert.equal(sort?.callCount, 1);
});

// db.ts-shaped fixture: bare imports with top-level setup, namespace and
// side-effect imports, relative import, export list. This is the shape
// that used to die with "Cannot use import statement outside a module".
const dbFiles = [
  {
    path: "server/src/schema.ts",
    text: `export const tags = { name: "tags" };
export function tagName() { return "tag"; }`,
  },
  {
    path: "server/src/helper.ts",
    text: `export function shout(text: string) { return text.toUpperCase(); }
export default shout;`,
  },
  {
    path: "server/src/db.ts",
    text: `import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.ts";
import helper, { shout as yell } from "./helper.ts";
import "dotenv/config";
const sqlite = new Database("app.db");
sqlite.pragma("journal_mode = WAL");
export const db = drizzle(sqlite, { schema });
async function setTagsForPost(postId: number, tagNames: string[]) {
  const rows = await db.insert(schema.tags).values(
    tagNames.map((name) => ({ postId, name }))).returning();
  return yell(tagNames.join(",")) + ":" + schema.tagName() + ":" + helper("ok");
}
export { setTagsForPost };`,
  },
];

test("probe loads ESM db module, stubs bare imports by name", async () => {
  const index = indexFiles(dbFiles);
  const entry = index.nodes.find((node) => node.name === "setTagsForPost");
  assert.ok(entry);
  const result = await runProbe(dbFiles, index, entry.id, {
    postId: "0",
    tagNames: "cat!",
  });
  assert.equal(result.errorText, undefined);
  assert.ok(result.returnText?.startsWith("CAT!:tag:OK"));
  assert.ok(result.returnText?.includes("better-sqlite3"));
  assert.ok(result.returnText?.includes("drizzle-orm/better-sqlite3"));
  assert.ok(result.returnText?.includes("dotenv/config"));
  const own = result.results.find((entryResult) =>
    entryResult.nodeId.endsWith("#setTagsForPost"));
  assert.equal(own?.status, "ok");
  assert.equal(own?.callCount, 1);
});

test("mock bare value for array type wraps into one element", () => {
  assert.deepEqual(parseMockValue("cat!", "string[]"), ["cat!"]);
  assert.deepEqual(parseMockValue("[a, b]", "string[]"), ["a", "b"]);
});

// --- Structured probe mocks: named types expand to JSON templates ---

const postFiles = [
  {
    path: "server/src/schema.ts",
    text: `export interface DbAuthor { id: number; username: string }
export interface DbPost {
  id: number;
  title: string;
  imagePath: string | null;
  commentsAllowed: boolean;
  createdAt: Date;
  author: DbAuthor;
  tags: string[];
  score?: number;
}`,
  },
  {
    path: "server/src/db.ts",
    text: `import { db, notifications, users } from "./schema.ts";
import type { DbPost } from "./schema.ts";
export function toPostCard(post: DbPost) {
  return { id: post.id, title: post.title, author: post.author.username,
    tags: post.tags.join(","), created: post.createdAt };
}
export function toPostCards(postRows: DbPost[]) {
  return postRows.map((post) => toPostCard(post));
}
export function mystery(thing: NotDeclared) { return thing; }`,
  },
];

test("index resolves DbPost into a structured mock template", () => {
  const index = indexFiles(postFiles);
  const node = index.nodes.find((candidate) => candidate.name === "toPostCard");
  const input = node?.inputs[0];
  assert.equal(input?.typeText, "DbPost");
  assert.ok(input?.mockTemplate);
  const template = JSON.parse(input.mockTemplate);
  assert.deepEqual(template, {
    id: 0,
    title: "",
    imagePath: "",
    commentsAllowed: false,
    createdAt: "2027-01-01T00:00:00.000Z",
    author: { id: 0, username: "" },
    tags: [],
    score: 0,
  });
  assert.ok(input?.mockNote?.includes("server/src/schema.ts"));
  // Array of a named type templates one element.
  const rows = index.nodes.find((candidate) => candidate.name === "toPostCards");
  const rowsTemplate = JSON.parse(rows?.inputs[0].mockTemplate ?? "null");
  assert.equal(Array.isArray(rowsTemplate), true);
  assert.equal(rowsTemplate[0].author.username, "");
  // Unknown types stay honest: editable JSON plus a plain note.
  const mystery = index.nodes.find((candidate) => candidate.name === "mystery");
  assert.equal(mystery?.inputs[0].mockTemplate, "{}");
  assert.ok(mystery?.inputs[0].mockNote?.includes("NotDeclared not found"));
});

test("probe runs with an edited object mock", async () => {
  const index = indexFiles(postFiles);
  const node = index.nodes.find((candidate) => candidate.name === "toPostCard");
  assert.ok(node);
  const mock = JSON.parse(node.inputs[0].mockTemplate ?? "{}");
  mock.id = 7;
  mock.title = "Cat post";
  mock.author.username = "semy";
  mock.tags = ["cat", "palette"];
  const result = await runProbe(postFiles, index, node.id, {
    post: JSON.stringify(mock),
  });
  assert.equal(result.errorText, undefined);
  assert.ok(result.returnText?.includes('"id":7'));
  assert.ok(result.returnText?.includes('"author":"semy"'));
  assert.ok(result.returnText?.includes('"tags":"cat,palette"'));
});

// --- stripTypes: the forms behind "Missing initializer" ---

import { stripTypes } from "../../shared/src/probe.ts";

test("stripTypes handles annotations the old regex left behind", () => {
  const cases: Array<[string, string]> = [
    ["const x: Record<'a', number> = { a: 1 };", "const x = { a: 1 };"],
    ["const { a, b }: SomeType = obj;", "const { a, b } = obj;"],
    ["let db!: Database;", "let db;"],
    ["const rows = db.select<{ id: number }>().from(users);",
      "const rows = db.select().from(users);"],
    ["const cfg = load() as { port: number };", "const cfg = load();"],
    ["const cfg = load() satisfies Config;", "const cfg = load();"],
    ["const handler: (req: Request) => Response = (req) => ok(req);",
      "const handler = (req) => ok(req);"],
    ["function getUserById(id: number): DbUser | null { return db.get(id); }",
      "function getUserById(id) { return db.get(id); }"],
    ["const fn = (post: DbPost): string => post.title;",
      "const fn = (post) => post.title;"],
    ["const pair: [string, number] = ['a', 1];", "const pair = ['a', 1];"],
    ["let a: string, b: number = 2;", "let a, b = 2;"],
    ["const x = f({ a: 1, b: 2 });", "const x = f({ a: 1, b: 2 });"],
    ["enum Dir { Up, Down = 5, Left }",
      "const Dir = { Up: 0, Down: 5, Left: 6 };"],
  ];
  for (const [source, expected] of cases) {
    assert.equal(stripTypes(source).trim(), expected, source);
  }
  const classOut = stripTypes(
    "class Repo {\n  private db: Db;\n  count: number = 0;\n  get(id: number): Row { return this.db.get(id)!; }\n}");
  assert.ok(!classOut.includes(": Db"), classOut);
  assert.ok(!classOut.includes(": number"), classOut);
  assert.ok(!classOut.includes(": Row"), classOut);
});

test("probe runs db-shaped code with typed declarations", async () => {
  const files = [
    {
      path: "server/src/db.ts",
      text: `import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.ts";
type DbUser = typeof schema.users.$inferSelect;
const sqlite: { pragma: (text: string) => void } = makeSqlite();
export const db: ReturnType<typeof drizzle> = drizzle(sqlite, { schema });
const cache: Record<string, DbUser> = {};
export function getUserById(id: number): DbUser | null {
  const rows = db.select<{ id: number }>().from(schema.users);
  const { length }: { length: number } = rows;
  return cache[String(id)] ?? (length ? rows[0] : null);
}
function makeSqlite() { return { pragma: (_text: string) => {} }; }`,
    },
    {
      path: "server/src/schema.ts",
      text: `export const users = { id: "id" };`,
    },
  ];
  const index = indexFiles(files);
  const node = index.nodes.find((candidate) => candidate.name === "getUserById");
  assert.ok(node);
  const result = await runProbe(files, index, node.id, { id: "3" });
  assert.equal(result.errorText, undefined, result.errorText);
  assert.ok(result.returnText?.includes("drizzle-orm/better-sqlite3"));
});

// --- Diff parsing and node mapping ---

import {
  buildDiffState, mapDiffToNodes, mergeFileDiffs, parseUnifiedDiff,
  untrackedFileDiff,
} from "../../shared/src/diff.ts";

const sampleDiff = `diff --git a/server/src/db.ts b/server/src/db.ts
index 1111111..2222222 100644
--- a/server/src/db.ts
+++ b/server/src/db.ts
@@ -50,3 +50,4 @@ export function setTagsForPost
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
 const d = 5;
@@ -151,2 +152,2 @@ export function toPostCard
-  return old;
+  return fresh;
diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -1 +1,2 @@
 # Title
+New line
`;

test("parseUnifiedDiff counts lines and ranges per file", () => {
  const diffs = parseUnifiedDiff(sampleDiff);
  assert.equal(diffs.length, 2);
  const db = diffs[0];
  assert.equal(db.file, "server/src/db.ts");
  assert.equal(db.added, 3);
  assert.equal(db.removed, 2);
  assert.deepEqual(db.ranges, [
    { startLine: 50, endLine: 53 },
    { startLine: 152, endLine: 153 },
  ]);
  assert.equal(diffs[1].added, 1);
});

test("diff maps onto nodes with clipped ranges and counts", () => {
  const index = indexFiles(postFiles);
  const overlapDiff = `diff --git a/server/src/db.ts b/server/src/db.ts
--- a/server/src/db.ts
+++ b/server/src/db.ts
@@ -2,3 +2,4 @@
 export function toPostCard(post: DbPost) {
-  return { id: post.id };
+  return { id: post.id, title: post.title };
+  // extra
 }
`;
  const diffs = mergeFileDiffs([
    ...parseUnifiedDiff(overlapDiff),
    untrackedFileDiff("server/src/new.ts", 4),
  ]);
  const nodes = mapDiffToNodes(index, diffs);
  const card = Object.values(nodes).find((entry) =>
    entry.file === "server/src/db.ts" && entry.changed);
  assert.ok(card);
  assert.ok(card.added >= 1);
  const state = buildDiffState(index, diffs, true);
  assert.equal(state.isGitRepo, true);
  assert.equal(state.files.find((file) => file.untracked)?.added, 4);
  const noRepo = buildDiffState(index, [], false, "Not a git repository.");
  assert.equal(noRepo.isGitRepo, false);
  assert.ok(Object.values(noRepo.nodes).every((entry) => !entry.changed));
});

// --- Drizzle $inferSelect mocks and destructured typed parameters ---

const drizzleFiles = [
  {
    path: "server/src/schema.ts",
    text: `import { sqliteTable, integer, text, blob } from "drizzle-orm/sqlite-core";
export const posts = sqliteTable('posts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  imagePath: text('image_path'),
  commentsAllowed: integer('comments_allowed', { mode: 'boolean' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  meta: text('meta', { mode: 'json' }),
  labels: text('labels').array(),
  cover: blob('cover'),
});
export type DbPost = typeof posts.$inferSelect;
export type NewPost = typeof posts.$inferInsert;
export const users = { id: "id", violationCount: "violation_count" };
export const notifications = { id: "id" };
export const db = {
  transaction: (fn) => fn(db),
  update: () => db, set: () => db, where: () => db, run: () => {},
  insert: () => db, values: () => db,
};`,
  },
  {
    path: "server/src/db.ts",
    text: `import { eq, sql } from "drizzle-orm";
import { db, notifications, users } from "./schema.ts";
import type { DbPost } from "./schema.ts";
export function toPostCard(post: DbPost) {
  return { id: post.id, title: post.title, created: post.createdAt };
}
export function toPostCards(postRows: DbPost[]) {
  return postRows.map((post) => toPostCard(post));
}
export function addNotification(userId: number, type: string, message: string) {
  return db.insert(notifications).values({ userId, type, message }).run();
}
export function recordModerationStrike(userId: number, kind: 'post' | 'comment', reason: string) {
  return db.transaction((tx) => {
    tx.update(users)
      .set({ violationCount: sql\`\${users.violationCount} + 1\` })
      .where(eq(users.id, userId))
      .run();
    return kind + ":" + reason;
  });
}
export function summarize({ id, title }: DbPost) {
  return id + ":" + title;
}
`,
  },
];

test("drizzle $inferSelect expands table columns into the mock", () => {
  const index = indexFiles(drizzleFiles);
  const node = index.nodes.find((candidate) => candidate.name === "toPostCard");
  const input = node?.inputs[0];
  assert.ok(input?.mockTemplate);
  assert.deepEqual(JSON.parse(input.mockTemplate), {
    id: 0,
    title: "",
    imagePath: "",
    commentsAllowed: false,
    createdAt: "2027-01-01T00:00:00.000Z",
    meta: {},
    labels: [],
    cover: "",
  });
  assert.equal(input?.mockNote, "DbPost from posts table in server/src/schema.ts");
  const rows = index.nodes.find((candidate) => candidate.name === "toPostCards");
  const rowsTemplate = JSON.parse(rows?.inputs[0].mockTemplate ?? "null");
  assert.equal(rowsTemplate[0].title, "");
});

test("probe runs db.ts-shaped code: union params, sql template, transaction", async () => {
  const index = indexFiles(drizzleFiles);
  const strike = index.nodes.find(
    (candidate) => candidate.name === "recordModerationStrike");
  assert.ok(strike);
  const result = await runProbe(drizzleFiles, index, strike.id, {
    userId: "1", kind: "post", reason: "spam",
  });
  assert.equal(result.errorText, undefined, result.errorText);
  assert.ok(result.returnText?.startsWith("post:spam"), result.returnText);
});

test("stripTypes removes destructured parameter annotations", () => {
  assert.equal(
    stripTypes("function f({ id, title }: DbPost) { return title; }").trim(),
    "function f({ id, title }) { return title; }");
  assert.equal(
    stripTypes("const f = ({ id }: DbPost = fallback) => id;").trim(),
    "const f = ({ id } = fallback) => id;");
  assert.equal(
    stripTypes("function f([a, b]: [number, string]) { return a; }").trim(),
    "function f([a, b]) { return a; }");
  assert.equal(
    stripTypes("const x = f({ a: 1, b: 2 });").trim(),
    "const x = f({ a: 1, b: 2 });");
});

test("checkMockJson pretty-prints valid JSON and keeps invalid text", () => {
  const good = checkMockJson('{"id":1,"tags":["cat"]}');
  assert.equal(good.valid, true);
  assert.equal(good.text, '{\n  "id": 1,\n  "tags": [\n    "cat"\n  ]\n}\n');
  const bad = checkMockJson('{"id": }');
  assert.equal(bad.valid, false);
  assert.equal(bad.text, '{"id": }');
  assert.ok(bad.error && bad.error.length > 0);
});

test("mockEditorKey separates node and input names", () => {
  assert.notEqual(mockEditorKey("a:b", "c"), mockEditorKey("a", "b:c"));
  assert.equal(mockEditorKey("n1", "post"), mockEditorKey("n1", "post"));
});
