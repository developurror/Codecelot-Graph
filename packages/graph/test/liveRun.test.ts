// Tests for the live runner: compose detection/parsing, override
// generation, package script detection, NODE_OPTIONS construction,
// and a NODE_OPTIONS spawn that attaches without rewriting the
// command. No docker daemon required.

import assert from "node:assert/strict";
import test from "node:test";
import {
  appendNodeOptions, composeOverrideYaml, detectPackageScripts,
  findComposeFile, isNodeService, liveRunSourceOrder,
  parseComposeServices,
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
