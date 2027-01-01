// Tests for the live runner: compose detection/parsing, override
// generation, package script detection, NODE_OPTIONS construction,
// and a NODE_OPTIONS spawn that attaches without rewriting the
// command. No docker daemon required.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  appendNodeOptions, classifyComposeService, composeOverrideYaml,
  detectPackageScripts, findComposeFile, isNodeService,
  liveRunSourceOrder, parseComposeServices,
} from "../../shared/src/liveRun.ts";
import { startLive } from "../src/live.ts";
import { indexFiles } from "../../shared/src/indexer.ts";

const COMPOSE = `
services:
  server:
    build: .
    command: npm run dev
    environment:
      - NODE_OPTIONS=--max-old-space-size=512
      - PORT=3000
    ports:
      - "3000:3000"
  db:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: secret
  worker:
    image: node:22-alpine
    command:
      - node
      - worker.js
networks:
  default:
`;

test("compose file detection prefers docker-compose.yml", () => {
  assert.equal(findComposeFile(["compose.yml", "docker-compose.yml"]),
    "docker-compose.yml");
  assert.equal(findComposeFile(["compose.yaml"]), "compose.yaml");
  assert.equal(findComposeFile(["package.json"]), undefined);
});

test("compose services parse with image, command, NODE_OPTIONS", () => {
  const services = parseComposeServices(COMPOSE);
  assert.deepEqual(services.map((s) => s.name), ["server", "db", "worker"]);
  assert.equal(services[0].command, "npm run dev");
  assert.equal(services[0].nodeOptions, "--max-old-space-size=512");
  assert.equal(services[1].image, "postgres:16");
  assert.equal(services[2].command, "node worker.js");
  assert.equal(isNodeService(services[0]), true);
  assert.equal(isNodeService(services[1]), false);
  assert.equal(isNodeService(services[2]), true);
  assert.equal(isNodeService({ name: "x", image: "redis" }), false);
  assert.equal(isNodeService({ name: "x" }), false);
});

test("build service is judged by its Dockerfile, not compose image/command", () => {
  const [palette] = parseComposeServices(`
services:
  palette:
    build: .
    ports:
      - "3000:3000"
`);
  assert.deepEqual(palette.build, { context: "." });
  const dockerfile = `
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN npm ci && npm run build
FROM node:22-bookworm-slim
WORKDIR /app
COPY --from=build /app/server/dist ./server/dist
CMD ["node", "server/dist/index.js"]
`;
  assert.equal(classifyComposeService(palette, dockerfile).status, "node");
  assert.equal(isNodeService(palette, dockerfile), true);
});

test("compose build context, dockerfile, and target parse", () => {
  const [api] = parseComposeServices(`
services:
  api:
    build:
      context: ./server
      dockerfile: Dockerfile.dev
      target: runtime
`);
  assert.deepEqual(api.build, {
    context: "./server",
    dockerfile: "Dockerfile.dev",
    target: "runtime",
  });
  const dockerfile = `
FROM node:22 AS build
RUN npm run build
FROM nginx:alpine AS web
COPY --from=build /app/dist /usr/share/nginx/html
FROM node:22-alpine AS runtime
CMD node dist/index.js
`;
  assert.equal(classifyComposeService(api, dockerfile).status, "node");
});

test("Dockerfile CMD can confirm Node on a custom final stage", () => {
  const service = { name: "palette", build: { context: "." } };
  const dockerfile = `
FROM custom/runtime:latest
COPY . .
ENTRYPOINT ["/usr/local/bin/node", "server/dist/index.js"]
`;
  assert.equal(classifyComposeService(service, dockerfile).status, "node");
});

test("missing or inconclusive Dockerfile allows build service with warning", () => {
  const service = { name: "palette", build: { context: "." } };
  const missing = classifyComposeService(service);
  assert.equal(missing.status, "unknown");
  assert.match(missing.warning ?? "", /Trying anyway/);
  assert.match(missing.warning ?? "", /NODE_OPTIONS is harmless/);

  const inconclusive = classifyComposeService(service, `
FROM custom/runtime:latest
CMD ["./start.sh"]
`);
  assert.equal(inconclusive.status, "unknown");
  assert.match(inconclusive.warning ?? "", /no inspector will answer/);
});

test("positively non-Node services still hard reject", () => {
  assert.equal(
    classifyComposeService({ name: "db", image: "postgres:16" }).status,
    "non-node");
  assert.equal(
    classifyComposeService({ name: "web", image: "nginx:alpine" }).status,
    "non-node");
  assert.equal(classifyComposeService(
    { name: "web", build: { context: "." } },
    "FROM nginx:alpine\nCMD [\"nginx\", \"-g\", \"daemon off;\"]\n",
  ).status, "non-node");
  assert.equal(
    classifyComposeService({ name: "custom", image: "example/app" }).status,
    "unknown");
});

test("compose override publishes localhost inspector via NODE_OPTIONS only", () => {
  const [server] = parseComposeServices(COMPOSE);
  const yaml = composeOverrideYaml(server);
  assert.match(yaml, /services:\n  server:/);
  assert.match(yaml, /"127\.0\.0\.1:9229:9229"/);
  // Existing NODE_OPTIONS preserved, inspector appended, command
  // untouched (no command key in the override).
  assert.match(yaml,
    /NODE_OPTIONS: "--max-old-space-size=512 --inspect=0\.0\.0\.0:9229"/);
  assert.doesNotMatch(yaml, /command:/);
  const plain = composeOverrideYaml({ name: "api" });
  assert.match(plain, /NODE_OPTIONS: "--inspect=0\.0\.0\.0:9229"/);
});

test("appendNodeOptions preserves and never duplicates --inspect", () => {
  assert.equal(appendNodeOptions(undefined, "--inspect=127.0.0.1:9229"),
    "--inspect=127.0.0.1:9229");
  assert.equal(
    appendNodeOptions("--max-old-space-size=512", "--inspect=127.0.0.1:9229"),
    "--max-old-space-size=512 --inspect=127.0.0.1:9229");
  assert.equal(
    appendNodeOptions("--inspect=0.0.0.0:9229", "--inspect=127.0.0.1:9229"),
    "--inspect=0.0.0.0:9229");
});

test("package scripts detect preferred live candidates first", () => {
  const scripts = detectPackageScripts(JSON.stringify({
    scripts: {
      build: "tsc", test: "node --test",
      start: "node server.js", dev: "tsx watch src/server.ts",
    },
  }));
  assert.deepEqual(scripts.map((s) => s.name),
    ["dev", "start", "build", "test"]);
  assert.deepEqual(detectPackageScripts("not json"), []);
  assert.deepEqual(detectPackageScripts("{}"), []);
});

test("live run source order: compose, package, command; explicit first", () => {
  assert.deepEqual(liveRunSourceOrder({
    configured: "auto", hasCompose: true, hasPackageScripts: true,
  }), ["compose", "package", "command"]);
  assert.deepEqual(liveRunSourceOrder({
    configured: "auto", hasCompose: false, hasPackageScripts: true,
  }), ["package", "command"]);
  assert.deepEqual(liveRunSourceOrder({
    configured: "package", hasCompose: true, hasPackageScripts: true,
  }), ["package", "compose", "command"]);
  assert.deepEqual(liveRunSourceOrder({
    configured: "compose", hasCompose: false, hasPackageScripts: false,
  }), ["command"]);
});

test("NODE_OPTIONS spawn attaches without rewriting the command", async () => {
  const files = [{
    path: "src/app.ts",
    text: "export function tick() { return 1; }\n" +
      "setInterval(() => tick(), 50);\n",
  }];
  const index = indexFiles(files);
  const lit: string[] = [];
  const notes: string[] = [];
  // A shell command, not a bare node command: inspector must ride
  // in through NODE_OPTIONS. Port 19229 avoids clashing with a
  // developer's real inspector on 9229.
  const session = startLive(
    "node -e \"setInterval(() => {}, 1000)\"",
    process.cwd(), index,
    (nodeId) => lit.push(nodeId),
    (_running, note) => notes.push(note),
    { nodeOptionsInspect: true, inspectPort: 19229 });
  try {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline
      && !notes.some((note) => note.includes("inspector attached"))) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(
      notes.some((note) => note.includes("inspector attached")),
      notes.join(" | "));
  } finally {
    session.stop();
  }
});

test("stop kills a spawned process group that ignores SIGTERM", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "codecelot-live-stop-"));
  const pidFile = path.join(dir, "pid");
  const script =
    "const fs=require('fs');" +
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));` +
    "process.on('SIGTERM', () => {});" +
    "setInterval(() => {}, 1000);";
  const notes: string[] = [];
  const session = startLive(
    `node -e ${JSON.stringify(script)}`, dir, indexFiles([]),
    () => {}, (_running, note) => notes.push(note),
    { nodeOptionsInspect: true, inspectPort: 19230 });
  try {
    const deadline = Date.now() + 8000;
    let pid = 0;
    while (Date.now() < deadline && !pid) {
      try {
        pid = Number(readFileSync(pidFile, "utf8"));
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    assert.ok(pid > 0, notes.join(" | "));
    session.stop();
    session.stop(); // idempotent
    const killDeadline = Date.now() + 5000;
    let alive = true;
    while (Date.now() < killDeadline && alive) {
      try {
        process.kill(pid, 0);
        await new Promise((resolve) => setTimeout(resolve, 100));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, "SIGTERM-ignoring child survived Stop");
  } finally {
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
