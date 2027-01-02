// Specs for the indexer and probe, run against small inline fixtures.
// These are the minimum acceptance checks for steps 2 and 5.

import assert from "node:assert/strict";
import test from "node:test";
import { indexFiles } from "../../shared/src/indexer.ts";
import { parseMockValue, runProbe } from "../../shared/src/probe.ts";
import { checkMockJson, mockEditorKey } from "../../shared/src/mockJson.ts";

const files = [
  {
    path: "src/items.ts",
    text: `export interface Item { name: string; rank: number }
export function sortItems(items: Item[]) {
  return [...items].sort((a, b) => a.rank - b.rank);
}`,
  },
  {
    path: "src/export.ts",
    text: `import { sortItems } from "./items.ts";
export async function exportReport(reportId: string, items: Item[], format: 'json' | 'css', includeNames: boolean) {
  const sorted = sortItems(items);
  return sorted.map((item) => item.name).join(",");
}`,
  },
  {
    path: "src/ReportCard.tsx",
    text: `import { exportReport } from "./export.ts";
export function ReportCard() {
  return <button onClick={() => exportReport("rep_1", [], "json", true)}>Export</button>;
}`,
  },
];

test("index finds blocks, wires, entry points, external callers", () => {
  const index = indexFiles(files);
  const names = index.nodes.map((node) => node.name);
  assert.ok(names.includes("exportReport"));
  assert.ok(names.includes("sortItems"));
  assert.ok(names.includes("User action"));
  const entry = index.nodes.find((node) => node.name === "exportReport");
  assert.equal(entry?.entryPoint, true);
  assert.deepEqual(entry?.inputs.map((input) => input.name),
    ["reportId", "items", "format", "includeNames"]);
  assert.equal(entry?.inputs[0].typeText, "string");
  const wire = index.wires.find((candidate) =>
    candidate.fromId.endsWith("#exportReport") &&
    candidate.toId.endsWith("#sortItems"));
  assert.equal(wire?.confidence, "resolved");
});

test("mock values parse by type", () => {
  assert.equal(parseMockValue("true", "boolean"), true);
  assert.equal(parseMockValue("42", "number"), 42);
  assert.deepEqual(parseMockValue("[red, teal]", "Item[]"), ["red", "teal"]);
  assert.equal(parseMockValue("json", "'json' | 'css'"), "json");
});

test("probe runs the chain and records values per node", async () => {
  const index = indexFiles(files);
  const entry = index.nodes.find((node) => node.name === "exportReport");
  assert.ok(entry);
  const result = await runProbe(files, index, entry.id, {
    reportId: "rep_42",
    items: '[{"name":"red","rank":0},{"name":"teal","rank":180}]',
    format: "json",
    includeNames: "true",
  });
  assert.equal(result.errorText, undefined);
  assert.equal(result.returnText, "red,teal");
  const sort = result.results.find((entryResult) =>
    entryResult.nodeId.endsWith("#sortItems"));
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
async function setTagsForPost(itemId: number, tagNames: string[]) {
  const rows = await db.insert(schema.tags).values(
    tagNames.map((name) => ({ itemId, name }))).returning();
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
    itemId: "0",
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
export function toItemCard(post: DbPost) {
  return { id: post.id, title: post.title, author: post.author.username,
    tags: post.tags.join(","), created: post.createdAt };
}
export function toItemCards(postRows: DbPost[]) {
  return postRows.map((post) => toItemCard(post));
}
export function mystery(thing: NotDeclared) { return thing; }`,
  },
];

test("index resolves DbPost into a structured mock template", () => {
  const index = indexFiles(postFiles);
  const node = index.nodes.find((candidate) => candidate.name === "toItemCard");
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
  const rows = index.nodes.find((candidate) => candidate.name === "toItemCards");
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
  const node = index.nodes.find((candidate) => candidate.name === "toItemCard");
  assert.ok(node);
  const mock = JSON.parse(node.inputs[0].mockTemplate ?? "{}");
  mock.id = 7;
  mock.title = "Cat post";
  mock.author.username = "semy";
  mock.tags = ["cat", "report"];
  const result = await runProbe(postFiles, index, node.id, {
    post: JSON.stringify(mock),
  });
  assert.equal(result.errorText, undefined);
  assert.ok(result.returnText?.includes('"id":7'));
  assert.ok(result.returnText?.includes('"author":"semy"'));
  assert.ok(result.returnText?.includes('"tags":"cat,report"'));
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
      "const Dir = { Up: 0, Down: 5, Left: 6, \"0\": \"Up\", \"5\": \"Down\", \"6\": \"Left\" };"],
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
@@ -151,2 +152,2 @@ export function toItemCard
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
  // Ranges cover changed lines only; hunk context (50, 53) is not
  // a change and must not mark nodes.
  assert.deepEqual(db.ranges, [
    { startLine: 51, endLine: 52 },
    { startLine: 152, endLine: 152 },
  ]);
  assert.equal(diffs[1].added, 1);
});

test("diff maps onto nodes with clipped ranges and counts", () => {
  const index = indexFiles(postFiles);
  const overlapDiff = `diff --git a/server/src/db.ts b/server/src/db.ts
--- a/server/src/db.ts
+++ b/server/src/db.ts
@@ -2,3 +2,4 @@
 export function toItemCard(post: DbPost) {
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
export function toItemCard(post: DbPost) {
  return { id: post.id, title: post.title, created: post.createdAt };
}
export function toItemCards(postRows: DbPost[]) {
  return postRows.map((post) => toItemCard(post));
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
  const node = index.nodes.find((candidate) => candidate.name === "toItemCard");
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
  const rows = index.nodes.find((candidate) => candidate.name === "toItemCards");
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

// --- Vue client: SFC components, template wiring, stores, fetch routes ---

// Inline Vue material: no shipped example app, tests carry their own.
const vueFiles = [
  { path: "client/src/components/ItemCard.vue", text: `<script setup lang="ts">
import { useSessionStore } from "../stores/session";
import { deleteItem } from "../api";
const props = defineProps<{ itemId: number; title: string; ownerName: string }>();
const emit = defineEmits<{
  (event: "deleted", itemId: number): void;
  (event: "opened", itemId: number): void;
}>();
const session = useSessionStore();
//
//
//
async function removeItem() {
  await deleteItem(props.itemId);
  emit("deleted", props.itemId);
}
function openItem() { emit("opened", props.itemId); }
</script>
<template>
  <article>
    <h3>{{ title }}</h3>
    <p>by {{ ownerName }}</p>
    <button type="button" @click="openItem">Open</button>
    <button type="button" @click="removeItem">Delete</button>
    <button type="button" @click="session.logout">Sign out</button>
  </article>
</template>` },
  { path: "client/src/views/ListView.vue", text: `<script setup lang="ts">
import { onMounted, ref } from "vue";
import ItemCard from "../components/ItemCard.vue";
import { fetchItems } from "../api";
const items = ref<Array<{ id: number; title: string }>>([]);
async function loadList() { items.value = await fetchItems(); }
onMounted(loadList);
</script>
<template>
  <main>
    <button type="button" @click="loadList">Refresh</button>
    <ItemCard v-for="item in items" :key="item.id" :item-id="item.id"
      :title="item.title" owner-name="owner" />
  </main>
</template>` },
  { path: "client/src/stores/session.ts", text: `
import { defineStore } from "pinia";
import { ref } from "vue";
export const useSessionStore = defineStore("session", () => {
  const username = ref("");
  async function login(name: string) {
    const response = await fetch("/api/login", {
      method: "POST", body: JSON.stringify({ name }) });
    username.value = name;
    return response.ok;
  }
  function logout() { username.value = ""; }
  return { username, login, logout };
});` },
  { path: "client/src/api.ts", text: `
export async function fetchItems() {
  const response = await fetch("/api/items");
  return response.json();
}
export async function deleteItem(itemId: number) {
  return fetch(\`/api/items/\${itemId}\`, { method: "DELETE" });
}` },
  { path: "server/src/routes/items.ts", text: `
declare const router: {
  get: (path: string, handler: unknown) => void;
  post: (path: string, handler: unknown) => void;
  delete: (path: string, handler: unknown) => void;
};
export function listItems() { return []; }
export function removeItemById(itemId: number) { return { deleted: itemId }; }
export function loginUser(name: string) { return { name }; }
router.get("/api/items", listItems);
router.delete("/api/items/:id", removeItemById);
router.post("/api/login", loginUser);` },
];

test("vue component indexed with props, emits, handlers, child usage", () => {
  const index = indexFiles(vueFiles);
  const card = index.nodes.find((node) => node.name === "ItemCard");
  assert.equal(card?.kind, "component");
  assert.deepEqual(card?.inputs.map((input) => input.name),
    ["itemId", "title", "ownerName"]);
  assert.equal(card?.inputs[0].typeText, "number");
  assert.deepEqual(card?.emits, ["deleted", "opened"]);
  // Script functions inside the SFC are nodes with true line numbers.
  const remove = index.nodes.find((node) => node.name === "removeItem");
  assert.ok(remove);
  assert.equal(remove.range.file, "client/src/components/ItemCard.vue");
  assert.ok(remove.range.startLine > 10, `line ${remove.range.startLine}`);
  // Template @click handlers are external callers; handler is entry.
  const userWire = index.wires.find((wire) =>
    wire.fromId.includes("#external:") && wire.toId === remove.id);
  assert.ok(userWire, "User action -> removeItem wire");
  assert.equal(remove.entryPoint, true);
  // Dotted store handler @click="session.logout" reaches the store action.
  const logout = index.nodes.find((node) => node.name === "logout");
  assert.ok(index.wires.some((wire) =>
    wire.fromId.includes("#external:") && wire.toId === logout?.id));
  // ListView uses <ItemCard> and is an entry point view.
  const feed = index.nodes.find((node) => node.name === "ListView");
  assert.equal(feed?.kind, "component");
  assert.equal(feed?.entryPoint, true);
  const usage = index.wires.find((wire) =>
    wire.fromId === feed?.id && wire.toId === card?.id);
  assert.equal(usage?.confidence, "resolved");
});

test("pinia store node wired from component and actions indexed", () => {
  const index = indexFiles(vueFiles);
  const store = index.nodes.find((node) => node.name === "useSessionStore");
  assert.equal(store?.kind, "store");
  const card = index.nodes.find((node) => node.name === "ItemCard");
  assert.ok(index.wires.some((wire) =>
    wire.fromId === card?.id && wire.toId === store?.id),
    "ItemCard -> useSessionStore");
  assert.ok(index.nodes.some((node) => node.name === "login"));
});

test("client fetch calls wire to matching route nodes and handlers", () => {
  const index = indexFiles(vueFiles);
  const wireTo = (fromName: string, routeName: string) => {
    const from = index.nodes.find((node) => node.name === fromName);
    const route = index.nodes.find((node) => node.name === routeName);
    return index.wires.find((wire) =>
      wire.fromId === from?.id && wire.toId === route?.id);
  };
  assert.equal(wireTo("fetchItems", "GET /api/items")?.confidence, "resolved");
  // Template literal ${itemId} normalizes to :id.
  assert.equal(wireTo("deleteItem", "DELETE /api/items/:id")?.confidence, "resolved");
  assert.equal(wireTo("login", "POST /api/login")?.confidence, "resolved");
  // Route registration wires to its handler function.
  const route = index.nodes.find((node) => node.name === "GET /api/items");
  const handler = index.nodes.find((node) => node.name === "listItems");
  assert.ok(index.wires.some((wire) =>
    wire.fromId === route?.id && wire.toId === handler?.id));
});

test("fetch with /api prefix split only guesses the route", () => {
  const index = indexFiles([
    { path: "client/src/api.ts", text:
      "export async function load() { return fetch('/api/items'); }" },
    { path: "server/src/routes.ts", text:
      "declare const router: any;\nrouter.get('/items', () => []);" },
  ]);
  const load = index.nodes.find((node) => node.name === "load");
  const route = index.nodes.find((node) => node.name === "GET /items");
  const wire = index.wires.find((candidate) =>
    candidate.fromId === load?.id && candidate.toId === route?.id);
  assert.equal(wire?.confidence, "guessed");
});

test("probe runs a function inside a .vue script setup", async () => {
  const files = [{
    path: "client/src/components/Counter.vue",
    text: `<script setup lang="ts">
import { ref } from "vue";
const props = defineProps<{ start: number }>();
const emit = defineEmits<{ (event: "changed", value: number): void }>();
const count = ref(props.start);
function addToCount(amount: number) {
  return amount * 2 + 1;
}
</script>
<template><button @click="addToCount(1)">{{ count }}</button></template>`,
  }];
  const index = indexFiles(files);
  const add = index.nodes.find((node) => node.name === "addToCount");
  assert.ok(add);
  const result = await runProbe(files, index, add.id, { amount: "20" });
  assert.equal(result.errorText, undefined, result.errorText);
  assert.ok(result.returnText?.startsWith("41"), result.returnText);
  // The component node itself honestly refuses to probe.
  const component = index.nodes.find((node) => node.kind === "component");
  assert.ok(component);
  const refused = await runProbe(files, index, component.id, {});
  assert.ok(refused.errorText?.includes("component node"), refused.errorText);
});

// --- Live attach (Docker): URL parsing, path mapping, real attach ---

import {
  attachErrorNote, mapContainerPath, parseAttachUrl, parsePathMap,
  rewriteWsHost, scriptMatchesFile,
} from "../../shared/src/liveAttach.ts";
import { startLiveAttach } from "../src/live.ts";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("parseAttachUrl accepts the shapes users type", () => {
  assert.deepEqual(parseAttachUrl("http://127.0.0.1:9229"), {
    httpBase: "http://127.0.0.1:9229", host: "127.0.0.1", port: 9229,
  });
  assert.equal(parseAttachUrl("127.0.0.1:9229")?.port, 9229);
  assert.equal(parseAttachUrl("localhost")?.httpBase, "http://localhost:9229");
  const ws = parseAttachUrl("ws://127.0.0.1:9229/abc-123");
  assert.equal(ws?.webSocketUrl, "ws://127.0.0.1:9229/abc-123");
  assert.equal(parseAttachUrl(""), undefined);
  assert.equal(parseAttachUrl("http://127.0.0.1:99999"), undefined);
  assert.equal(parseAttachUrl("ftp://127.0.0.1:9229"), undefined);
});

test("rewriteWsHost keeps the debugger path, fixes container host", () => {
  assert.equal(
    rewriteWsHost("ws://172.17.0.2:9229/abc-123", "127.0.0.1", 9229),
    "ws://127.0.0.1:9229/abc-123");
});

test("path map and script matching cover container layouts", () => {
  const map = parsePathMap({ "/app": "server", "/app/client": "client" });
  // Longest prefix wins.
  assert.equal(mapContainerPath("/app/client/src/api.ts", map),
    "client/src/api.ts");
  assert.equal(mapContainerPath("/app/src/db.ts", map), "server/src/db.ts");
  assert.deepEqual(parsePathMap("/app=server, /srv="),
    [["/app", "server"], ["/srv", ""]]);
  // Suffix match without any map: /app/server/src/db.ts ~ server/src/db.ts
  assert.equal(scriptMatchesFile(
    "file:///app/server/src/db.ts", "server/src/db.ts", []), true);
  // Even with a map that rewrites the prefix, suffix matching still
  // lands on the same workspace file.
  assert.equal(scriptMatchesFile(
    "file:///app/server/src/db.ts", "server/src/db.ts", map), true);
  assert.equal(scriptMatchesFile(
    "file:///app/src/db.ts", "server/src/db.ts", map), true);
  // Compiled extension, same folders.
  assert.equal(scriptMatchesFile(
    "file:///app/server/src/db.js", "server/src/db.ts", []), true);
  // Different file does not match.
  assert.equal(scriptMatchesFile(
    "file:///app/server/src/other.ts", "server/src/db.ts", []), false);
  assert.ok(attachErrorNote("http://127.0.0.1:9229", "fetch failed")
    .includes("--inspect=0.0.0.0:9229"));
});

test("attach lights nodes in a running process, detach keeps it alive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codecelot-attach-"));
  const scriptPath = join(dir, "app.js");
  writeFileSync(scriptPath, [
    "function tick() { return Date.now(); }",
    "setInterval(tick, 50);",
    "",
  ].join("\n"));
  const child = spawn(process.execPath,
    ["--inspect=127.0.0.1:0", scriptPath],
    { stdio: ["ignore", "ignore", "pipe"] });
  try {
    const inspectorUrl = await new Promise<string>((resolve, reject) => {
      let buffer = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        const match = buffer.match(/ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (match) resolve(`http://127.0.0.1:${match[1]}`);
      });
      child.on("exit", () => reject(new Error("child exited early")));
      setTimeout(() => reject(new Error("no inspector line")), 5000);
    });
    const index = indexFiles([{
      path: "app.js",
      text: "function tick() { return Date.now(); }\nsetInterval(tick, 50);\n",
    }]);
    const tick = index.nodes.find((node) => node.name === "tick");
    assert.ok(tick);
    const lit: string[] = [];
    const states: string[] = [];
    const session = startLiveAttach(
      { attachUrl: inspectorUrl }, index,
      (nodeId) => lit.push(nodeId),
      (_running, note) => states.push(note));
    const deadline = Date.now() + 5000;
    while (!lit.includes(tick.id) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(lit.includes(tick.id),
      `expected tick lit, got ${JSON.stringify(lit)} states ${states.join(" | ")}`);
    session.stop();
    await new Promise((resolve) => setTimeout(resolve, 200));
    // Detach must not kill the attached process.
    assert.equal(child.exitCode, null);
    assert.ok(states.some((note) => note.includes("keeps running")));
  } finally {
    child.kill();
  }
});

test("attach to a dead inspector reports plain instructions", async () => {
  const index = indexFiles([{ path: "app.js", text: "function tick() {}" }]);
  const note = await new Promise<string>((resolve) => {
    startLiveAttach({ attachUrl: "http://127.0.0.1:1" }, index,
      () => {}, (running, text) => { if (!running) resolve(text); });
    setTimeout(() => resolve("timed out"), 5000);
  });
  assert.ok(note.includes("could not reach"), note);
  assert.ok(note.includes("9229"), note);
});

// --- Scopes and hierarchy layout ---

import { breadcrumbs, buildScopeView, scopeKey } from "../../shared/src/scope.ts";
import {
  GRID_SIZE, NODE_MAX_WIDTH, NODE_WIDTH, cardWidthFor,
  depthsById, layoutHierarchy, snapToGrid,
} from "../../shared/src/layout.ts";
import type { GraphIndex } from "../../shared/src/types.ts";

const scopeIndex: GraphIndex = {
  filesScanned: 4,
  indexMillis: 1,
  nodes: [
    { id: "app", name: "App", kind: "component", entryPoint: true, inputs: [], sideEffects: [], confidence: "resolved", range: { file: "client/src/App.vue", startLine: 1, endLine: 40 } },
    { id: "feed", name: "Feed", kind: "component", entryPoint: true, inputs: [], sideEffects: [], confidence: "resolved", range: { file: "client/src/views/Feed.vue", startLine: 1, endLine: 90 } },
    { id: "loadList", name: "loadList", kind: "function", entryPoint: false, inputs: [], sideEffects: ["network"], confidence: "resolved", range: { file: "client/src/views/Feed.vue", startLine: 30, endLine: 45 } },
    { id: "card", name: "ItemCard", kind: "component", entryPoint: false, inputs: [], sideEffects: [], confidence: "resolved", range: { file: "client/src/components/ItemCard.vue", startLine: 1, endLine: 60 } },
    { id: "route", name: "GET /feed", kind: "route", entryPoint: true, inputs: [], sideEffects: [], confidence: "resolved", range: { file: "server/src/routes/feed.ts", startLine: 17, endLine: 30 } },
    { id: "toCards", name: "toItemCards", kind: "function", entryPoint: false, inputs: [], sideEffects: [], confidence: "resolved", range: { file: "server/src/db.ts", startLine: 102, endLine: 151 } },
  ],
  wires: [
    { fromId: "app", toId: "feed", confidence: "resolved" },
    { fromId: "feed", toId: "card", confidence: "resolved" },
    { fromId: "feed", toId: "loadList", confidence: "resolved" },
    { fromId: "loadList", toId: "route", confidence: "guessed" },
    { fromId: "route", toId: "toCards", confidence: "resolved" },
  ],
};

test("app scope aggregates top-level groups and counted wires", () => {
  const view = buildScopeView(scopeIndex, { level: "app" });
  assert.deepEqual(view.nodes.map((node) => node.name).sort(), ["client", "server"]);
  const client = view.nodes.find((node) => node.name === "client");
  assert.equal(client?.memberIds.length, 4);
  assert.deepEqual(client?.drill, { level: "folder", path: "client" });
  assert.equal(view.wires.length, 1);
  assert.equal(view.wires[0].count, 1);
  assert.equal(view.wires[0].confidence, "guessed");
});

test("folder scope shows subfolders, files, and outside edge stubs", () => {
  const view = buildScopeView(scopeIndex, { level: "folder", path: "client/src" });
  const names = view.nodes.map((node) => node.name).sort();
  assert.deepEqual(names, ["App.vue", "components", "server/src/routes", "views"]);
  const stub = view.nodes.find((node) => node.edge);
  assert.equal(stub?.name, "server/src/routes");
  assert.deepEqual(stub?.memberIds, ["route"]);
  const views = view.nodes.find((node) => node.name === "views");
  assert.deepEqual(views?.drill, { level: "folder", path: "client/src/views" });
});

test("file scope shows blocks plus dashed outside neighbours", () => {
  const view = buildScopeView(scopeIndex,
    { level: "file", path: "client/src/views/Feed.vue" });
  const byName = new Map(view.nodes.map((node) => [node.name, node]));
  assert.equal(byName.get("Feed")?.edge, undefined);
  assert.equal(byName.get("loadList")?.realNodeId, "loadList");
  assert.equal(byName.get("App")?.edge, true);
  assert.equal(byName.get("GET /feed")?.edge, true);
  assert.deepEqual(byName.get("ItemCard")?.drill,
    { level: "component", nodeId: "card" });
});

test("component scope and breadcrumbs", () => {
  const view = buildScopeView(scopeIndex, { level: "component", nodeId: "feed" });
  assert.ok(view.nodes.some((node) => node.name === "loadList" && !node.edge));
  const trail = breadcrumbs(scopeIndex, { level: "component", nodeId: "feed" });
  assert.deepEqual(trail.map((crumb) => crumb.label),
    ["App", "client", "src", "views", "Feed.vue", "Feed"]);
  assert.equal(scopeKey({ level: "folder", path: "client/src" }), "folder:client/src");
});

test("hierarchy depth: parents above children, entries at top", () => {
  const depth = depthsById(scopeIndex.nodes, scopeIndex.wires);
  assert.equal(depth.get("app"), 0);
  assert.equal(depth.get("feed"), 1);
  assert.equal(depth.get("card"), 2);
  assert.equal(depth.get("loadList"), 2);
  assert.equal(depth.get("route"), 3);
  assert.equal(depth.get("toCards"), 4);
});

test("hierarchy layout orders children under parents", () => {
  const nodes = [
    { id: "root", name: "main", entryPoint: true },
    { id: "b", name: "B", entryPoint: false },
    { id: "a", name: "A", entryPoint: false },
    { id: "bChild", name: "bChild", entryPoint: false },
    { id: "aChild", name: "aChild", entryPoint: false },
  ];
  const wires = [
    { fromId: "root", toId: "b" }, { fromId: "root", toId: "a" },
    { fromId: "b", toId: "bChild" }, { fromId: "a", toId: "aChild" },
  ];
  const layout = layoutHierarchy(nodes, wires);
  const at = (id: string) => layout.placed.find((placed) => placed.node.id === id);
  assert.ok((at("root")?.y ?? 0) < (at("a")?.y ?? 0));
  assert.ok((at("a")?.y ?? 0) < (at("aChild")?.y ?? 0));
  // A sorts before B, and aChild stays on A's side (no crossing).
  assert.ok((at("a")?.x ?? 0) < (at("b")?.x ?? 0));
  assert.ok((at("aChild")?.x ?? 0) < (at("bChild")?.x ?? 0));
});

test("snapToGrid rounds to the dotted grid spacing", () => {
  assert.equal(GRID_SIZE, 22);
  assert.equal(snapToGrid(0), 0);
  assert.equal(snapToGrid(10), 0);
  assert.equal(snapToGrid(12), 22);
  assert.equal(snapToGrid(100), 110);
  assert.equal(snapToGrid(-30), -22);
});

test("card width grows for title room, capped, external fixed", () => {
  assert.equal(cardWidthFor({ name: "dismiss", kind: "method" }),
    NODE_WIDTH);
  const wide = cardWidthFor({
    name: "onDeletedNotification", kind: "method", entryPoint: true,
  });
  assert.ok(wide > NODE_WIDTH && wide <= NODE_MAX_WIDTH);
  assert.equal(cardWidthFor({
    name: "x".repeat(200), kind: "function",
  }), NODE_MAX_WIDTH);
  assert.equal(cardWidthFor({
    name: "User action", kind: "external", entryPoint: true,
  }), NODE_WIDTH);
});

test("layout spaces variable card widths without overlap", () => {
  const nodes = [
    { id: "a", name: "a", entryPoint: true, width: 340 },
    { id: "b", name: "b", entryPoint: true, width: 236 },
  ];
  const layout = layoutHierarchy(nodes, []);
  const a = layout.placed.find((placed) => placed.node.id === "a");
  const b = layout.placed.find((placed) => placed.node.id === "b");
  assert.ok(a && b);
  assert.equal(a.width, 340);
  assert.ok(b.x >= a.x + a.width);
  assert.ok(layout.width >= b.x + b.width);
});
