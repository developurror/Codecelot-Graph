// Side panel per tab/kind, route handler chain indexing, and the
// mock req/res route probe.
import test from "node:test";
import assert from "node:assert/strict";
import { indexFiles } from "../../shared/src/indexer.ts";
import { panelKindFor, routeMockParams } from "../../shared/src/panel.ts";
import { runProbe } from "../../shared/src/probe.ts";

test("panel kind follows tab and node kind, no dead controls", () => {
  assert.equal(panelKindFor("debug", "function"), "probe");
  assert.equal(panelKindFor("debug", "method"), "probe");
  assert.equal(panelKindFor("debug", "route"), "route");
  assert.equal(panelKindFor("debug", "component"), "handlers");
  assert.equal(panelKindFor("debug", "store"), "handlers");
  assert.equal(panelKindFor("debug", "external"), "about");
  assert.equal(panelKindFor("edition", "route"), "about");
  assert.equal(panelKindFor("edition", "function"), "about");
  assert.equal(panelKindFor("performance", "function"), "performance");
  assert.equal(panelKindFor("performance", "route"), "performance");
  assert.equal(panelKindFor("diff", "function"), "diff");
  assert.equal(panelKindFor("edition", "group"), "group");
  assert.equal(panelKindFor("debug", "file"), "group");
  assert.equal(panelKindFor("diff", "group"), "diff");
  assert.deepEqual(routeMockParams("PATCH /posts/:id/comments/:commentId"),
    { id: "1", commentId: "1" });
});

const ROUTE_FILES = [
  {
    path: "server/routes/feed.ts",
    text: [
      "import { Router } from 'express';",
      "import { requireAuth } from '../middleware.ts';",
      "const router = Router();",
      "const upload = { single: () => (req: any, res: any, next: any) => next() };",
      "export function toCards(page: number) { return ['card-' + page]; }",
      "router.get('/feed', requireAuth, (req: any, res: any) => {",
      "  res.json({ cards: toCards(Number(req.query.page ?? 1)) });",
      "});",
      "router.patch('/:id', requireAuth, upload.single('image'),",
      "  (req: any, res: any) => {",
      "    res.status(403).json({ error: 'no ' + req.params.id });",
      "  });",
      "export default router;",
    ].join("\n"),
  },
  {
    path: "server/middleware.ts",
    text: "export function requireAuth(req: any, res: any, next: any) {" +
      " if (!req.headers.authorization) {" +
      " res.status(401).json({ error: 'auth' }); return; } next(); }",
  },
];

test("route nodes carry the handler chain and wire middleware", () => {
  const index = indexFiles(ROUTE_FILES);
  const feed = index.nodes.find((node) => node.name === "GET /feed");
  assert.deepEqual(feed?.handlerChain, ["requireAuth", "handler (inline)"]);
  const patch = index.nodes.find((node) => node.name === "PATCH /:id");
  assert.deepEqual(patch?.handlerChain,
    ["requireAuth", "upload.single()", "handler (inline)"]);
  const auth = index.nodes.find((node) => node.name === "requireAuth");
  assert.ok(index.wires.some(
    (wire) => wire.fromId === feed?.id && wire.toId === auth?.id));
});

test("route probe runs the chain with mock req/res", async () => {
  const index = indexFiles(ROUTE_FILES);
  const feed = index.nodes.find((node) => node.name === "GET /feed");
  assert.ok(feed);
  const ok = await runProbe(ROUTE_FILES, index, feed.id, {
    query: '{"page": 2}',
    headers: '{"authorization": "x"}',
  });
  assert.equal(ok.errorText, undefined);
  assert.match(ok.returnText ?? "", /^200 .*card-2/);
  assert.ok(ok.results.some((entry) => entry.nodeId === feed.id
    && entry.status === "ok"));

  // Middleware short-circuits without auth, captured as the response.
  const denied = await runProbe(ROUTE_FILES, index, feed.id, {});
  assert.match(denied.returnText ?? "", /^401 .*auth/);

  const patch = index.nodes.find((node) => node.name === "PATCH /:id");
  assert.ok(patch);
  const forbidden = await runProbe(ROUTE_FILES, index, patch.id, {
    headers: '{"authorization": "x"}',
  });
  assert.match(forbidden.returnText ?? "", /^403 .*no 1/);

  const badMock = await runProbe(ROUTE_FILES, index, feed.id, {
    query: "not json",
  });
  assert.match(badMock.errorText ?? "", /Mock request is not valid/);
});

test("probe results carry per-call p95", async () => {
  const files = [
    { path: "b.ts", text: "export function twice(n: number) { return n * 2; }" },
    {
      path: "a.ts",
      text: "import { twice } from './b.ts';" +
        " export function main() { return twice(1) + twice(2); }",
    },
  ];
  const index = indexFiles(files);
  const main = index.nodes.find((node) => node.name === "main");
  assert.ok(main);
  const result = await runProbe(files, index, main.id, {});
  const twice = result.results.find(
    (entry) => entry.nodeId.endsWith("#twice"));
  assert.equal(twice?.callCount, 2);
  assert.equal(typeof twice?.selfP95Millis, "number");
});
