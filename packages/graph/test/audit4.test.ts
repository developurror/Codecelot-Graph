// Regression tests for fix pass B: allocation bypasses, route
// chains and param matching, compose parsing, NODE_OPTIONS
// flag parsing and foreign-inspector guard, session races,
// redaction leaks, Firefox symlink confinement, callback refs
// and shadowing, memo/forwardRef indexing.

import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexFiles } from "../../shared/src/indexer.ts";
import { runProbe } from "../../shared/src/probe.ts";
import {
  appendNodeOptions, composeOverrideYaml, parseComposeServices,
  parseNodeOptionsInspect, resolveNodeOptionsInspect,
} from "../../shared/src/liveRun.ts";
import { LiveSessionManager } from "../../shared/src/liveSessions.ts";
import { isSecretName, redactSecrets } from "../../shared/src/redact.ts";
import {
  confinedRealFirefoxProfileDir,
} from "../../shared/src/browserLive.ts";
import { startLive } from "../src/live.ts";

async function probe(
  files: Array<{ path: string; text: string }>, name: string,
) {
  const index = indexFiles(files);
  const entry = index.nodes.find((node) => node.name === name);
  assert.ok(entry, `${name} indexed`);
  return runProbe(files, index, entry.id, {}, { timeoutMs: 5000 });
}

test("allocation: transfer, wasm module/table, exported grow capped", async () => {
  const source = `
export async function allocate() {
  const out = [];
  const attempt = (label, fn) => {
    try { out.push(label + "=ok" + fn()); }
    catch (e) {
      out.push(label + "=" + (/budget/.test(e.message) ? "cap" : "err"));
    }
  };
  const big = 100 * 1024 * 1024;
  attempt("tr", () => new ArrayBuffer(8).transfer(big).byteLength);
  attempt("tF", () =>
    new ArrayBuffer(8).transferToFixedLength(big).byteLength);
  attempt("tV", () => new Uint8Array(8).buffer.transfer(big).byteLength);
  attempt("tS", () => new ArrayBuffer(8).transfer(16).byteLength);
  attempt("tb", () =>
    new WebAssembly.Table({ element: "anyfunc", initial: 10000000 }).length);
  const table = new WebAssembly.Table({ element: "anyfunc", initial: 1 });
  attempt("gT", () => table.grow(10000000));
  attempt("gS", () => table.grow(2));
  // (memory 2000) declared in the module.
  const bigMem = new Uint8Array([0,97,115,109,1,0,0,0, 5,4,1,0,0xd0,0x0f]);
  attempt("mM", () => new WebAssembly.Module(bigMem) && 1);
  try {
    await WebAssembly.instantiate(bigMem);
    out.push("iM=ok");
  } catch (e) {
    out.push("iM=" + (/budget/.test(e.message) ? "cap" : "err"));
  }
  // (memory 1) exported as mem; grow through the export.
  const smallMem = new Uint8Array([0,97,115,109,1,0,0,0,
    5,3,1,0,1, 7,7,1,3,109,101,109,2,0]);
  const { instance } = await WebAssembly.instantiate(smallMem);
  attempt("eG", () => instance.exports.mem.grow(2000));
  attempt("eS", () => instance.exports.mem.grow(1));
  // (table 10000000 funcref) and (memory 1 2000) declared.
  const bigTable = new Uint8Array([0,97,115,109,1,0,0,0,
    4,7,1,0x70,0,0x80,0xad,0xd1,0x04]);
  attempt("mT", () => new WebAssembly.Module(bigTable) && 1);
  const maxMem = new Uint8Array([0,97,115,109,1,0,0,0,
    5,5,1,1,1,0xd0,0x0f]);
  attempt("mX", () => new WebAssembly.Module(maxMem) && 1);
  try {
    await WebAssembly.compileStreaming(Promise.resolve(new Response()));
    out.push("st=ok");
  } catch { out.push("st=err"); }
  return out.join("|");
}`;
  const result = await probe([{ path: "a.ts", text: source }], "allocate");
  assert.equal(result.errorText, undefined, result.errorText);
  assert.equal(result.returnText,
    "tr=cap|tF=cap|tV=cap|tS=ok16|tb=cap|gT=cap|gS=ok1|" +
    "mM=cap|iM=cap|eG=cap|eS=ok1|mT=cap|mX=cap|st=err");
});

test("router.route chain: all methods, middleware, array handlers", () => {
  const index = indexFiles([{ path: "server.ts", text: `
function authMw(req, res, next) { next(); }
function listUsers(req, res) {}
function createUser(req, res) {}
function removeUser(req, res) {}
router.route("/users")
  .all(authMw)
  .get([authMw, listUsers])
  .post(createUser)
  .delete(removeUser);
app.get("/direct", [authMw, listUsers]);
` }]);
  const routes = index.nodes.filter((node) => node.kind === "route");
  assert.deepEqual(routes.map((node) => node.name).sort(), [
    "ALL /users", "DELETE /users", "GET /direct",
    "GET /users", "POST /users",
  ]);
  const chainOf = (name: string) =>
    routes.find((node) => node.name === name)?.handlerChain;
  assert.deepEqual(chainOf("ALL /users"), ["authMw"]);
  assert.deepEqual(chainOf("GET /users"), ["authMw", "listUsers"]);
  assert.deepEqual(chainOf("POST /users"), ["createUser"]);
  const wires = new Set(index.wires.map(
    (wire) => `${wire.fromId}->${wire.toId}`));
  for (const expected of [
    "server.ts#route:ALL /users->server.ts#authMw",
    "server.ts#route:GET /users->server.ts#authMw",
    "server.ts#route:GET /users->server.ts#listUsers",
    "server.ts#route:POST /users->server.ts#createUser",
    "server.ts#route:DELETE /users->server.ts#removeUser",
    "server.ts#route:GET /direct->server.ts#listUsers",
  ]) {
    assert.ok(wires.has(expected), expected);
  }
});

test("fetch literal matches :param, app.all, exact beats param", () => {
  const index = indexFiles([
    { path: "server.ts", text: `
function getUser(req, res) {}
function me(req, res) {}
function anyThing(req, res) {}
app.get("/users/:id", getUser);
app.get("/users/me", me);
app.all("/things/:id", anyThing);
` },
    { path: "client.ts", text: `
export async function load() {
  await fetch("/users/123");
  await fetch("/users/me");
  await fetch("/things/9", { method: "POST" });
}
export async function loadSuffixed() {
  await fetch("/api/users/456");
}
` },
  ]);
  const wires = new Set(index.wires.map(
    (wire) => `${wire.fromId}->${wire.toId}`));
  assert.ok(wires.has(
    "client.ts#load->server.ts#route:GET /users/:id"));
  // Exact literal wins over the earlier-registered param route.
  assert.ok(wires.has(
    "client.ts#load->server.ts#route:GET /users/me"));
  assert.ok(wires.has(
    "client.ts#load->server.ts#route:ALL /things/:id"));
  assert.ok(wires.has(
    "client.ts#loadSuffixed->server.ts#route:GET /users/:id"));
});

test("compose: any consistent indent, comments, flow env, build.args", () => {
  const three = `
services: # our apps
   api:
      image: node:22
      environment:
         - NODE_OPTIONS=--max-old-space-size=512
      build:
         context: ./server
         dockerfile: Dockerfile.dev
         args:
            context: not-the-context
            dockerfile: not-it
            target: not-it-either
   "true":
      image: node:22
      environment: {NODE_OPTIONS: "--inspect=127.0.0.1:9230", PORT: "3000"}
`;
  const services = parseComposeServices(three);
  assert.deepEqual(services.map((s) => s.name), ["api", "true"]);
  assert.equal(services[0].nodeOptions, "--max-old-space-size=512");
  assert.deepEqual(services[0].build, {
    context: "./server", dockerfile: "Dockerfile.dev",
  });
  assert.equal(services[1].nodeOptions, "--inspect=127.0.0.1:9230");
  // Existing NODE_OPTIONS merged, inspect appended.
  assert.match(composeOverrideYaml(services[0]),
    /NODE_OPTIONS: "--max-old-space-size=512 --inspect=0\.0\.0\.0:9229"/);
  // Existing inspect port respected: host 9229 forwards to the
  // container port the user chose, bound on all interfaces.
  const trueOverride = composeOverrideYaml(services[1]);
  assert.match(trueOverride, /^ {2}"true":$/m);
  assert.match(trueOverride, /"127\.0\.0\.1:9229:9230"/);
  assert.match(trueOverride, /--inspect=0\.0\.0\.0:9230/);

  const four = [
    "services:",
    "    web:",
    "        build:",
    "            context: .",
    "            target: runtime",
    "        environment:",
    "            NODE_OPTIONS: --require ./hook.js # comment",
    "    worker:",
    "        image: node:22",
    "        environment:",
    "        - NODE_OPTIONS=--max-old-space-size=256",
    "        command:",
    "        - node",
    "        - worker.js",
  ].join("\n");
  const parsed = parseComposeServices(four);
  assert.deepEqual(parsed.map((s) => s.name), ["web", "worker"]);
  assert.equal(parsed[0].build?.target, "runtime");
  assert.equal(parsed[0].nodeOptions, "--require ./hook.js");
  assert.equal(parsed[1].nodeOptions, "--max-old-space-size=256");
  assert.equal(parsed[1].command, "node worker.js");

  // Flow environment across lines, and flow list form.
  const flow = parseComposeServices(`
services:
  api:
    image: node:22
    environment: {
      NODE_OPTIONS: "--max-old-space-size=128",
      PORT: "3000"
    }
  other:
    image: node:22
    environment: [NODE_OPTIONS=--trace-warnings, PORT=3001]
`);
  assert.equal(flow[0].nodeOptions, "--max-old-space-size=128");
  assert.equal(flow[1].nodeOptions, "--trace-warnings");
});

test("appendNodeOptions parses flags, not substrings", () => {
  const flag = "--inspect=127.0.0.1:9229";
  // Values that merely contain --inspect are not inspect flags.
  assert.equal(
    appendNodeOptions("--require ./--inspect-hook.js", flag),
    `--require ./--inspect-hook.js ${flag}`);
  assert.equal(
    appendNodeOptions("--require=./--inspect-hook.js --inspect-hook", flag),
    `--require=./--inspect-hook.js --inspect-hook ${flag}`);
  assert.equal(
    appendNodeOptions('--require "--inspect"', flag),
    `--require "--inspect" ${flag}`);
  // Existing inspect / brk / wait respected exactly, port too.
  assert.equal(appendNodeOptions("--inspect=127.0.0.1:9230", flag),
    "--inspect=127.0.0.1:9230");
  assert.equal(appendNodeOptions("--inspect-brk=127.0.0.1:9231", flag),
    "--inspect-brk=127.0.0.1:9231");
  assert.deepEqual(parseNodeOptionsInspect("--inspect-brk=127.0.0.1:9231"), {
    enabled: true, breakAtStart: true, host: "127.0.0.1",
    port: 9231, inspectPortOnly: false,
  });
  assert.equal(parseNodeOptionsInspect("--inspect-wait").breakAtStart, true);
  // --inspect-port alone: that port becomes the attach target.
  const resolved = resolveNodeOptionsInspect("--inspect-port=9232", 9229);
  assert.equal(resolved.port, 9232);
  assert.equal(resolved.nodeOptions,
    "--inspect-port=9232 --inspect=127.0.0.1:9232");
  // inspect-port after inspect overrides it (Node: last wins).
  assert.equal(resolveNodeOptionsInspect(
    "--inspect=127.0.0.1:9233 --inspect-port=9234", 9229).port, 9234);
});

async function waitForNote(
  notes: string[], needle: string, timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline
    && !notes.some((note) => note.includes(needle))) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(notes.some((note) => note.includes(needle)),
    notes.join(" | "));
}

test("NODE_OPTIONS poll never attaches a foreign inspector", async () => {
  const port = 19241;
  const foreign = spawn(process.execPath, [
    `--inspect=127.0.0.1:${port}`, "-e", "setInterval(() => {}, 1000)",
  ], { stdio: "ignore" });
  const dir = mkdtempSync(join(tmpdir(), "codecelot-foreign-"));
  const marker = join(dir, "spawned");
  try {
    const deadline = Date.now() + 8000;
    for (;;) {
      try {
        const response = await fetch(
          `http://127.0.0.1:${port}/json/list`);
        if (response.ok) break;
      } catch { /* not up yet */ }
      assert.ok(Date.now() < deadline, "foreign inspector up");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const notes: string[] = [];
    const session = startLive(
      `node -e "require('fs').writeFileSync('${marker}', 'x');` +
        "setInterval(() => {}, 1000)\"",
      dir, indexFiles([]), () => {},
      (_running, note) => notes.push(note),
      { nodeOptionsInspect: true, inspectPort: port });
    try {
      await waitForNote(notes, "already in use");
      assert.ok(!notes.some((note) => note.includes("attached")),
        notes.join(" | "));
      // The precheck refused before spawning anything.
      assert.equal(existsSync(marker), false);
    } finally {
      session.stop();
    }
  } finally {
    foreign.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("existing NODE_OPTIONS inspect port and brk are followed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codecelot-brk-"));
  const marker = join(dir, "ran");
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = "--inspect-brk=127.0.0.1:19244";
  const notes: string[] = [];
  // Requested port differs; the existing brk port must win and
  // the initial pause must be released or the marker never lands.
  const session = startLive(
    `node -e "require('fs').writeFileSync('${marker}', 'x');` +
      "setInterval(() => {}, 1000)\"",
    dir, indexFiles([]), () => {},
    (_running, note) => notes.push(note),
    { nodeOptionsInspect: true, inspectPort: 19245 });
  try {
    await waitForNote(notes, "inspector attached");
    const deadline = Date.now() + 8000;
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(existsSync(marker), true,
      "inspect-brk pause was not released");
  } finally {
    session.stop();
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session races: sync failure, setNote stop, double start", () => {
  const fake = () => {
    let stops = 0;
    return { stop: () => { stops += 1; }, stops: () => stops };
  };
  // Synchronous failure, then register: no resurrection, and
  // the late session is stopped.
  const manager = new LiveSessionManager<ReturnType<typeof fake>>();
  const generation = manager.beginStart("backend");
  assert.ok(generation !== undefined);
  manager.setNote("backend", false, "Live attach failed: refused");
  const late = fake();
  assert.equal(
    manager.setSession("backend", late, "attach", generation), false);
  assert.equal(late.stops(), 1);
  assert.equal(manager.isRunning("backend"), false);
  assert.equal(manager.summary().backend.failed, true);

  // A terminal note stops the registered session.
  const running = fake();
  const gen2 = manager.beginStart("backend");
  assert.ok(gen2 !== undefined);
  assert.equal(manager.setSession("backend", running, "attach", gen2),
    true);
  manager.endStart("backend", gen2);
  manager.setNote("backend", true, "Live: 3/3 nodes armed");
  manager.setNote("backend", false, "inspector connection closed");
  assert.equal(running.stops(), 1);
  assert.equal(manager.isRunning("backend"), false);
  // A late running note cannot resurrect it.
  manager.setNote("backend", true, "Live: 3/3 nodes armed");
  assert.equal(manager.isRunning("backend"), false);

  // Double start for one side is refused; the other side is
  // unaffected; Stop during a start lets a fresh start begin
  // and the stale starter's register is refused and stopped.
  const first = manager.beginStart("frontend");
  assert.ok(first !== undefined);
  assert.equal(manager.beginStart("frontend"), undefined);
  assert.ok(manager.beginStart("backend") !== undefined);
  manager.stopSide("frontend");
  const second = manager.beginStart("frontend");
  assert.ok(second !== undefined && second !== first);
  const stale = fake();
  assert.equal(
    manager.setSession("frontend", stale, "browser", first), false);
  assert.equal(stale.stops(), 1);
});

test("redaction: quoted spaces, userinfo, code, bare tokens, PEM, names", () => {
  const cases: Array<[string, string]> = [
    ['password="correct horse battery" next=1', "correct horse"],
    ["'password': 'a b c'", "a b c"],
    ["redis://:s3cretpass@127.0.0.1:6379/0", "s3cretpass"],
    ["https://abc123token@github.com/x/y", "abc123token"],
    ["https://x.test/cb?code=oauthcode123&state=ok", "oauthcode123"],
    ["token ghp_1234567890abcdefghij1234 end", "ghp_1234"],
    ["key sk-proj-1234567890abcdefghij end", "sk-proj"],
    ["aws AKIAIOSFODNN7EXAMPLE end", "AKIAIOSFODNN7EXAMPLE"],
    ["masterKey=abc123", "abc123"],
    ["signing=def456", "def456"],
    ["encryption=ghi789", "ghi789"],
    ["bearer=jkl012", "jkl012"],
    ["pass=mno345", "mno345"],
    ["authentication=pqr678", "pqr678"],
  ];
  for (const [input, secret] of cases) {
    const redacted = redactSecrets(input);
    assert.ok(!redacted.includes(secret), `${input} -> ${redacted}`);
    assert.ok(redacted.includes("[redacted]"), redacted);
  }
  const pem = redactSecrets(
    "before\n-----BEGIN RSA PRIVATE KEY-----\nMIIsecret\n" +
    "-----END RSA PRIVATE KEY-----\nafter");
  assert.ok(!pem.includes("MIIsecret"), pem);
  assert.ok(pem.includes("before") && pem.includes("after"), pem);
  for (const name of [
    "masterKey", "signing", "encryption", "bearer", "pass",
    "authentication", "passphrase",
  ]) {
    assert.equal(isSecretName(name), true, name);
  }
  assert.equal(isSecretName("passport"), false);
  assert.equal(isSecretName("author"), false);
  assert.equal(
    redactSecrets("compass=north passage=open"),
    "compass=north passage=open");
});

test("firefox realpath confinement refuses redirected profiles", () => {
  const iniDir = "/home/user/.mozilla/firefox";
  const profile = `${iniDir}/codecelot-graph-dev.default`;
  // Real folder exactly where the lexical path says: confined.
  assert.equal(confinedRealFirefoxProfileDir({
    profileDir: profile, realProfileDir: profile,
    anchorDir: iniDir, realAnchorDir: iniDir,
  }), true);
  // Profile folder is a symlink elsewhere: refused, even when
  // the target carries the same folder name.
  assert.equal(confinedRealFirefoxProfileDir({
    profileDir: profile,
    realProfileDir: "/tmp/evil/codecelot-graph-dev.default",
    anchorDir: iniDir, realAnchorDir: iniDir,
  }), false);
  assert.equal(confinedRealFirefoxProfileDir({
    profileDir: profile, realProfileDir: "/home/user/Documents",
    anchorDir: iniDir, realAnchorDir: iniDir,
  }), false);
  // Profiles/ parent component redirected: refused.
  assert.equal(confinedRealFirefoxProfileDir({
    profileDir: `${iniDir}/Profiles/codecelot-graph-dev.default`,
    realProfileDir: "/elsewhere/codecelot-graph-dev.default",
    anchorDir: iniDir, realAnchorDir: iniDir,
  }), false);
  // Anchor itself through a symlink (symlinked home): allowed.
  assert.equal(confinedRealFirefoxProfileDir({
    profileDir: profile,
    realProfileDir: "/data/home/.mozilla/firefox/" +
      "codecelot-graph-dev.default",
    anchorDir: iniDir,
    realAnchorDir: "/data/home/.mozilla/firefox",
  }), true);
  // Not created yet: nothing to follow, allowed.
  assert.equal(confinedRealFirefoxProfileDir({
    profileDir: profile, anchorDir: iniDir, realAnchorDir: iniDir,
  }), true);
});

test("callback refs wire: addEventListener and member callbacks", () => {
  const index = indexFiles([
    { path: "api.ts", text: `
export function onClick() {}
export function tick() {}
export const handlers = { save() {}, load() {} };
` },
    { path: "main.ts", text: `
import { onClick, tick, handlers } from "./api";
export function main(el, emitter, items, promise) {
  el.addEventListener("click", onClick);
  el.addEventListener('click', handlers.save);
  emitter.on("save", handlers.load);
  setTimeout(tick, 50);
  items.map(handlers.save);
  promise.then(handlers.load, onClick);
  document.addEventListener("keydown", handlers.save.bind(handlers));
}
export class Widget {
  refresh() {}
  mount(el) { el.addEventListener("click", this.refresh); }
}
` },
  ]);
  const wires = new Set(index.wires.map(
    (wire) => `${wire.fromId}->${wire.toId}`));
  for (const expected of [
    "main.ts#main->api.ts#onClick",
    "main.ts#main->api.ts#tick",
    "main.ts#main->api.ts#save",
    "main.ts#main->api.ts#load",
    "main.ts#mount->main.ts#refresh",
  ]) {
    assert.ok(wires.has(expected), expected);
  }
});

test("shadowing: catch, destructured, block, param, for scopes", () => {
  const index = indexFiles([
    { path: "lib.ts", text: `
export function helper() {}
export function other() {}
` },
    { path: "main.ts", text: `
import { helper, other } from "./lib";
export function catchCase() {
  try { other(); } catch (helper) { helper(); }
  helper();
}
export function destructureCase(obj) {
  const { helper } = obj;
  helper();
  other();
}
export function blockCase() {
  { const helper = () => 1; helper(); }
  helper();
}
export function paramCase(items) {
  items.map((helper) => helper());
  items.map((x) => other());
  helper();
}
export function forCase(items) {
  for (const helper of items) { helper(); }
  helper();
}
` },
  ]);
  const wires = new Set(index.wires.map(
    (wire) => `${wire.fromId}->${wire.toId}`));
  // Shadowed calls never wire to the import; unshadowed ones do.
  assert.ok(wires.has("main.ts#catchCase->lib.ts#helper"));
  assert.ok(!wires.has("main.ts#destructureCase->lib.ts#helper"));
  assert.ok(wires.has("main.ts#destructureCase->lib.ts#other"));
  assert.ok(wires.has("main.ts#blockCase->main.ts#helper"));
  assert.ok(wires.has("main.ts#blockCase->lib.ts#helper"));
  assert.ok(wires.has("main.ts#paramCase->lib.ts#helper"));
  assert.ok(wires.has("main.ts#paramCase->lib.ts#other"));
  assert.ok(wires.has("main.ts#forCase->lib.ts#helper"));
  // Exactly one helper wire per unshadowed caller above: the
  // shadowed calls added none (wire set would still show one
  // per caller, so also check no caller wired twice over).
  const helperWires = index.wires.filter(
    (wire) => wire.toId === "lib.ts#helper");
  assert.equal(helperWires.length, 4);
});

test("HOC memo/forwardRef wrapped arrows are indexed", () => {
  const index = indexFiles([{ path: "Card.tsx", text: `
import { memo, forwardRef } from "react";
export const Card = memo((props) => { return props.title; });
export const Input = forwardRef((props, ref) => { return props.value; });
export const Plain = React.memo(function Plain(props) { return null; });
export function Page() { return <div><Card /><Input /></div>; }
` }]);
  const names = index.nodes.map((node) => node.name);
  for (const name of ["Card", "Input", "Plain", "Page"]) {
    assert.ok(names.includes(name), name);
  }
  const wires = new Set(index.wires.map(
    (wire) => `${wire.fromId}->${wire.toId}`));
  assert.ok(wires.has("Card.tsx#Page->Card.tsx#Card"));
  assert.ok(wires.has("Card.tsx#Page->Card.tsx#Input"));
  const input = index.nodes.find((node) => node.name === "Input");
  assert.deepEqual(
    input?.inputs.map((entry) => entry.name), ["props", "ref"]);
});
