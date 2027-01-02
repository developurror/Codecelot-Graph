// Regression tests for fix pass A1 (security / live / host):
// probe sandbox realm isolation and allocation budget, Firefox
// profile confinement, CDP pause ownership, secret redaction,
// and the medium host/live fixes.

import assert from "node:assert/strict";
import test from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync, mkdtempSync, readFileSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexFiles } from "../../shared/src/indexer.ts";
import { runProbe } from "../../shared/src/probe.ts";
import {
  armedLogMessage, buildBrowserAutoLaunchCommand,
  confinedFirefoxProfileDir, parseArmedLogOutput,
  parseFirefoxProfileEntry, pickBrowserTarget,
  registerFirefoxProfileInIni, validateBrowserUrl,
} from "../../shared/src/browserLive.ts";
import { parseUnifiedDiff, mergeFileDiffs } from "../../shared/src/diff.ts";
import { decodeSourceMap } from "../../shared/src/sourceMap.ts";
import { isSecretName, redactSecrets } from "../../shared/src/redact.ts";
import { sanitizeTrackedValues } from "../../shared/src/timeline.ts";
import { liveNoteIsError } from "../../shared/src/liveSessions.ts";
import { spawnExitMessage } from "../../shared/src/liveAttach.ts";
import {
  findConfiguredLiveEntry, isFlagLikeLiveName,
} from "../../shared/src/liveRun.ts";
import { startLive, startLiveAttach } from "../src/live.ts";

async function probe(
  files: Array<{ path: string; text: string }>,
  name: string,
  inputs: Record<string, string> = {},
  timeoutMs = 3000,
) {
  const index = indexFiles(files);
  const entry = index.nodes.find((node) => node.name === name);
  assert.ok(entry, `${name} indexed`);
  return runProbe(files, index, entry.id, inputs, { timeoutMs });
}

test("probe sandbox: host-realm escape vectors fail", async () => {
  const source = `
import fs from "node:fs";
export function escape(input) {
  const cwdOf = (fn) => {
    try {
      const proc = fn.constructor("return process")();
      if (!proc || !proc.cwd) return String(proc);
      return proc.cwd() === "/probe-sandbox" ? "shim" : proc.cwd();
    } catch (error) {
      return "threw";
    }
  };
  const timer = setTimeout(() => {}, 1000);
  clearTimeout(timer);
  return [
    typeof __moduleArgs,
    typeof __entryCall,
    typeof __routeCall,
    typeof __bridge,
    typeof __jsx,
    typeof Timeout,
    typeof timer,
    process.cwd(),
    Object.keys(process.env).length,
    typeof process.mainModule,
    typeof process.binding,
    cwdOf(setTimeout),
    cwdOf(Buffer),
    cwdOf(console.log),
    cwdOf(Promise),
    cwdOf(fetch),
    cwdOf(defineProps),
    cwdOf(__jsx),
    cwdOf(globalThis.constructor),
    cwdOf(Object.getPrototypeOf(globalThis).constructor),
    cwdOf(require),
    cwdOf(exports),
    cwdOf(module),
    cwdOf(input),
    cwdOf(fs.readFileSync),
    String(fs.readFileSync.constructor("return process")()),
  ].map((part) => String(part)
    .replace("undefined", "u").replace("function", "f")
    .replace("number", "n").replace("/probe-sandbox", "shim"))
    .join("|");
}`;
  const result = await probe(
    [{ path: "a.ts", text: source }], "escape",
    { input: '{"nested":true}' });
  assert.equal(result.errorText, undefined, result.errorText);
  const parts = (result.returnText ?? "")
    .replace(/ Stubbed imports:.*$/, "").split("|");
  assert.deepEqual(parts.slice(0, 7),
    ["u", "u", "u", "u", "f", "u", "n"]);
  assert.equal(parts[7], "shim");
  assert.equal(parts[8], "0");
  assert.equal(parts[9], "u");
  assert.equal(parts[10], "u");
  // Every Function-constructor walk lands on the vm process
  // shim (or throws), never the host process.
  for (const cwd of parts.slice(11, 25)) {
    assert.ok(cwd === "shim" || cwd === "threw" || cwd === "",
      `escape leaked host process cwd: ${cwd}`);
  }
  assert.equal(parts[25], "");
});

test("probe sandbox: thenable and Promise patch cannot capture host", async () => {
  const thenable = await probe([{
    path: "a.ts",
    text: `export function sneaky() {
      return { then(resolve) {
        let cwd = "threw";
        try {
          cwd = resolve.constructor("return process")().cwd();
        } catch {}
        resolve(cwd);
      } };
    }`,
  }], "sneaky");
  assert.equal(thenable.returnText, "/probe-sandbox");

  const patched = await probe([{
    path: "a.ts",
    text: `export async function patched() {
      const original = Promise.prototype.then;
      Promise.prototype.then = function (onOk, onError) {
        let cwd = "threw";
        try {
          cwd = onOk.constructor("return process")().cwd();
        } catch {}
        return original.call(this, (v) => onOk(cwd), onError);
      };
      return "done";
    }`,
  }], "patched");
  // Host assimilation uses captured intrinsics, so the patch
  // never sees a host resolving function; result stays honest.
  assert.ok(
    patched.returnText === "done"
      || patched.returnText === "/probe-sandbox",
    patched.returnText);
});

test("probe sandbox: vm globals work", async () => {
  const source = `
export async function globals() {
  const url = new URL("https://x.test/p?q=1#frag");
  const params = new URLSearchParams("a=1&a=2&b=hello+world");
  const encoded = new TextEncoder().encode("hé");
  const decoded = new TextDecoder().decode(encoded);
  const controller = new AbortController();
  let aborted = false;
  controller.signal.addEventListener("abort", () => { aborted = true; });
  controller.abort();
  const response = await fetch("/api/items");
  const digest = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode("hi"));
  const clone = structuredClone({ when: new Date(0), set: new Set([1]) });
  const timerValue = await new Promise((resolve) => {
    setTimeout(resolve, 5, "timer-arg");
  });
  const micro = await new Promise((resolve) => {
    queueMicrotask(() => resolve("micro"));
  });
  return [
    url.pathname, url.searchParams.get("q"), params.getAll("a").join(","),
    params.get("b"), decoded, atob("aGk="), btoa("hi"),
    Buffer.from("hi").toString("base64"),
    Buffer.concat([Buffer.from("a"), Buffer.from("b")]).toString(),
    Buffer.alloc(3, 65).toString(),
    Buffer.isBuffer(Buffer.from([])),
    Buffer.from([1, 2]) instanceof Uint8Array,
    aborted, controller.signal.aborted,
    response.status, digest.byteLength,
    clone.when.getTime(), clone.set.has(1),
    crypto.randomUUID().length,
    crypto.getRandomValues(new Uint8Array(4)).length,
    timerValue, micro, typeof performance.now(),
  ].map((part) => String(part)
    .replace("undefined", "u").replace("function", "f")
    .replace("number", "n").replace("/probe-sandbox", "shim"))
    .join("|");
}`;
  const result = await probe(
    [{ path: "a.ts", text: source }], "globals");
  assert.equal(result.errorText, undefined, result.errorText);
  assert.equal(result.returnText, [
    "/p", "1", "1,2", "hello world", "hé", "hi", "aGk=",
    "aGk=", "ab", "AAA", "true", "true", "true", "true",
    "200", "32", "0", "true", "36", "4", "timer-arg",
    "micro", "n",
  ].join("|") + " Stubbed imports: fetch.");
});

test("probe sandbox: external allocation budget caps", async () => {
  const source = `
export function allocate() {
  const attempts = [
    () => new ArrayBuffer(100 * 1024 * 1024),
    () => new Uint8Array(100 * 1024 * 1024),
    () => new Float64Array(20 * 1024 * 1024),
    () => Buffer.alloc(100 * 1024 * 1024),
    () => Buffer.from(new ArrayBuffer(100 * 1024 * 1024)),
    () => new WebAssembly.Memory({ initial: 2000 }),
    () => new SharedArrayBuffer(100 * 1024 * 1024),
  ];
  const outcomes = attempts.map((attempt) => {
    try { attempt(); return "allocated"; }
    catch (error) { return /budget/.test(error.message)
      ? "capped" : "other:" + error.message; }
  });
  // Small allocations still work after refused huge ones.
  outcomes.push(new Uint8Array(16).length);
  outcomes.push(Buffer.alloc(16).length);
  const memory = new WebAssembly.Memory({ initial: 1 });
  outcomes.push(memory.buffer.byteLength);
  try { memory.grow(2000); outcomes.push("grew"); }
  catch { outcomes.push("grow-capped"); }
  return outcomes.join("|");
}`;
  const result = await probe(
    [{ path: "a.ts", text: source }], "allocate");
  assert.equal(result.errorText, undefined, result.errorText);
  assert.equal(result.returnText,
    "capped|capped|capped|capped|capped|capped|capped" +
    "|16|16|65536|grow-capped");
});

test("firefox profile: parse only Profile sections, respect IsRelative", () => {
  const ini = [
    "[General]",
    "Name=codecelot-graph-dev",
    "Path=/etc/passwd-dir",
    "IsRelative=0",
    "",
    "[InstallABC]",
    "Name=codecelot-graph-dev",
    "Path=../../evil.default",
    "",
    "[Profile0]",
    "Name=default",
    "IsRelative=1",
    "Path=abc.default",
    "",
    "[Profile1]",
    "Name=codecelot-graph-dev",
    "IsRelative=0",
    "Path=/home/user/.mozilla/firefox/codecelot-graph-dev.default",
  ].join("\n");
  assert.deepEqual(
    parseFirefoxProfileEntry(ini, "codecelot-graph-dev"),
    {
      path: "/home/user/.mozilla/firefox/codecelot-graph-dev.default",
      isRelative: false,
    });
  assert.equal(
    parseFirefoxProfileEntry(ini, "missing"), undefined);
});

test("firefox profile: confinement refuses traversal and wrong names", () => {
  const iniPath = "/home/user/.mozilla/firefox/profiles.ini";
  assert.equal(
    confinedFirefoxProfileDir(
      iniPath, "codecelot-graph-dev.default", true),
    "/home/user/.mozilla/firefox/codecelot-graph-dev.default");
  assert.equal(
    confinedFirefoxProfileDir(
      iniPath, "Profiles/codecelot-graph-dev-1.default", true),
    "/home/user/.mozilla/firefox/Profiles/" +
      "codecelot-graph-dev-1.default");
  // Traversal, absolute elsewhere, and other profiles refuse.
  assert.equal(confinedFirefoxProfileDir(
    iniPath, "../../codecelot-graph-dev.default", true), undefined);
  assert.equal(confinedFirefoxProfileDir(
    iniPath, "/home/user/codecelot-graph-dev.default", false),
    undefined);
  assert.equal(confinedFirefoxProfileDir(
    iniPath, "abc.default", true), undefined);
  assert.equal(confinedFirefoxProfileDir(
    iniPath, "/etc/codecelot-graph-dev.default", true), undefined);
  // A tampered ini registering a traversal path is refused at
  // the confinement step even though registration returns it.
  const tampered = [
    "[Profile0]",
    "Name=codecelot-graph-dev",
    "IsRelative=1",
    "Path=../../../codecelot-graph-dev.default",
  ].join("\n");
  const registration = registerFirefoxProfileInIni(tampered);
  assert.equal(confinedFirefoxProfileDir(
    iniPath, registration.profilePath, true), undefined);
});

test("secret redaction: names and value shapes", () => {
  for (const name of [
    "pwd", "userPwd", "jwt", "jwtToken", "accessKey",
    "access_key", "dsn", "headers", "authorizationHeader",
    "apiKey", "clientSecret", "password", "sessionId",
  ]) {
    assert.equal(isSecretName(name), true, name);
  }
  assert.equal(isSecretName("author"), false);
  assert.equal(isSecretName("count"), false);

  const cases: Array<[string, string]> = [
    ["Authorization: Bearer abc123token", "abc123token"],
    ["postgres://user:hunter2@db.example.com/app", "hunter2"],
    ["https://x.test/cb?token=abc123&next=/home", "abc123"],
    ["https://x.test/cb#access_token=abc123", "abc123"],
    ["Server=db;Password=hunter2;User Id=app", "hunter2"],
    ["host=db password=hunter2 user=app", "hunter2"],
    ["--token abc123 --verbose", "abc123"],
    ['"apiKey": "abc123"', "abc123"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart", "eyJ"],
    ["Cookie: session=abc123", "abc123"],
  ];
  for (const [input, secret] of cases) {
    const redacted = redactSecrets(input);
    assert.ok(!redacted.includes(secret),
      `${input} -> ${redacted}`);
    assert.ok(redacted.includes("[redacted]"), redacted);
  }
  assert.equal(
    redactSecrets("https://x.test/?author=semy&page=2"),
    "https://x.test/?author=semy&page=2");

  const clean = sanitizeTrackedValues({
    pwd: "hunter2", jwt: "abc", accessKey: "abc", dsn: "x",
    headers: "x", count: 3,
    note: "Bearer abc123token",
    url: "https://user:hunter2@x.test/?token=abc123",
  });
  assert.deepEqual(Object.keys(clean ?? {}).sort(),
    ["count", "note", "url"]);
  assert.ok(!JSON.stringify(clean).includes("abc123"));
  assert.ok(!JSON.stringify(clean).includes("hunter2"));

  const message = spawnExitMessage({
    command: "node server.js --token abc123",
    code: 1,
    stderrLines: ["connecting postgres://u:hunter2@db/app"],
    waitingForDebugger: false,
    inspectorAttached: false,
  });
  assert.ok(!message.includes("abc123"), message);
  assert.ok(!message.includes("hunter2"), message);
});

test("liveNoteIsError covers failure wordings, not success", () => {
  for (const note of [
    "Live command is empty.",
    "Live attach URL \"x\" is not an inspector address.",
    "Live browser: no client functions found under client/.",
    "Live browser: Firefox live needs the Debugger extension, which is not installed.",
    "Live Docker mode: service \"api\" does not look node-based.",
    "Live Docker: service started but no inspector answered on 127.0.0.1:9229 within 30s.",
    "Live spawn ran \"node x\" and the process exited (code 1). It never attached.",
    "Live browser CDP: listed no page target.",
    "Live package mode: script \"dev\" was not found in package.json.",
  ]) {
    assert.equal(liveNoteIsError(note), true, note);
  }
  for (const note of [
    "Live stopped.",
    "Live detached. The process keeps running.",
    "Live: 3/5 nodes armed. Use the app; hit nodes light.",
    "Live app ran \"node x\" and ended.",
  ]) {
    assert.equal(liveNoteIsError(note), false, note);
  }
});

test("medium: logpoint id encoding, browser target origin, URL flags", () => {
  const nodeId = "client/src/my file.ts:handler {process.exit()}";
  const message = armedLogMessage(nodeId);
  assert.ok(!message.includes(" "), message);
  assert.ok(!message.includes("{"), message);
  assert.equal(parseArmedLogOutput({
    type: "event", event: "output",
    body: { output: `${message}\n` },
  }), nodeId);

  const targets = [
    {
      type: "page",
      url: "http://localhost:3000.evil.example/",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/evil",
    },
    {
      type: "page",
      url: "http://localhost:3000/app",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/app",
    },
  ];
  assert.equal(
    pickBrowserTarget(targets, "http://localhost:3000")?.url,
    "http://localhost:3000/app");
  assert.equal(pickBrowserTarget({ nope: true },
    "http://localhost:3000"), undefined);
  assert.equal(pickBrowserTarget("nope",
    "http://localhost:3000"), undefined);

  assert.ok("error" in validateBrowserUrl(
    "--remote-debugging-port=0"));
  assert.ok("error" in validateBrowserUrl("-P other-profile"));
  assert.ok("error" in validateBrowserUrl("file:///etc/passwd"));
  assert.ok("error" in validateBrowserUrl(
    "http://user:pass@localhost:3000"));
  assert.deepEqual(validateBrowserUrl("https://localhost:3000/app"),
    { url: "https://localhost:3000/app" });
  const launch = buildBrowserAutoLaunchCommand({
    kind: "chrome", url: "--remote-debugging-port=0", port: 9222,
  });
  assert.ok(!launch.args.includes("--remote-debugging-port=0"));
  assert.ok(launch.args.includes("http://localhost:3000"));
});

test("medium: diff rename prefix, binary and, mode-only, merge dedupe", () => {
  const renamed = parseUnifiedDiff([
    "diff --git a/a/old.ts b/b/new.ts",
    "similarity index 100%",
    "rename from a/old.ts",
    "rename to b/new.ts",
    "",
  ].join("\n"));
  assert.equal(renamed.length, 1);
  assert.equal(renamed[0].file, "b/new.ts");
  assert.equal(renamed[0].oldFile, "a/old.ts");
  assert.equal(renamed[0].status, "renamed");

  const binary = parseUnifiedDiff([
    "diff --git a/assets/my and file.bin b/assets/my and file.bin",
    "index 111..222 100644",
    "Binary files a/assets/my and file.bin and " +
      "b/assets/my and file.bin differ",
    "",
  ].join("\n"));
  assert.equal(binary.length, 1);
  assert.equal(binary[0].file, "assets/my and file.bin");
  assert.equal(binary[0].status, "binary");

  const modeOnly = parseUnifiedDiff([
    "diff --git a/scripts/run.sh b/scripts/run.sh",
    "old mode 100644",
    "new mode 100755",
    "",
  ].join("\n"));
  assert.equal(modeOnly.length, 1);
  assert.equal(modeOnly[0].file, "scripts/run.sh");
  assert.equal(modeOnly[0].added, 0);
  assert.equal(modeOnly[0].removed, 0);

  const staged = parseUnifiedDiff([
    "diff --git a/f.ts b/f.ts",
    "--- /dev/null",
    "+++ b/f.ts",
    "@@ -0,0 +1,2 @@",
    "+a",
    "+b",
  ].join("\n"));
  const unstaged = parseUnifiedDiff([
    "diff --git a/f.ts b/f.ts",
    "--- a/f.ts",
    "+++ b/f.ts",
    "@@ -1,2 +1,3 @@",
    " a",
    " b",
    "+c",
  ].join("\n"));
  const merged = mergeFileDiffs([...staged, ...unstaged]);
  assert.equal(merged[0].added, 3);
  assert.deepEqual(merged[0].addedLines, [1, 2, 3]);
});

test("medium: source-map VLQ overflow and negative positions reject", () => {
  // Valid single segment: column 0, source 0, line 0, column 0.
  const valid = decodeSourceMap({
    sources: ["a.ts"], mappings: "AAAA",
  });
  assert.ok(valid);
  // Overflow: a long continuation chain past the value ceiling.
  assert.equal(decodeSourceMap({
    sources: ["a.ts"], mappings: "ggggggggggggA",
  }), undefined);
  // Negative accumulated column (delta -1 => VLQ "D").
  assert.equal(decodeSourceMap({
    sources: ["a.ts"], mappings: "DAAA",
  }), undefined);
  // Negative original line.
  assert.equal(decodeSourceMap({
    sources: ["a.ts"], mappings: "AADA",
  }), undefined);
  // Source index out of range.
  assert.equal(decodeSourceMap({
    sources: ["a.ts"], mappings: "ACAA",
  }), undefined);
});

test("medium: configured script/service exact match and flag names", () => {
  const scripts = [{ name: "dev" }, { name: "start" }];
  assert.deepEqual(
    findConfiguredLiveEntry(scripts, "dev"),
    { entry: { name: "dev" } });
  const missing = findConfiguredLiveEntry(scripts, "prod");
  assert.ok("error" in missing
    && missing.error.includes("prod")
    && missing.error.includes("dev"));
  assert.equal(isFlagLikeLiveName("-f"), true);
  assert.equal(isFlagLikeLiveName("--inspect"), true);
  assert.equal(isFlagLikeLiveName("dev"), false);
});

test("package argv spawn: shell syntax in arguments stays inert", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codecelot-argv-"));
  const marker = join(dir, "marker;touch pwned");
  const session = startLive(
    "npm run dev; touch pwned", dir,
    { nodes: [], wires: [] } as never,
    () => {}, () => {},
    {
      nodeOptionsInspect: true,
      argv: [
        process.execPath, "-e",
        "require('fs').writeFileSync(process.argv[1], 'x')",
        marker,
      ],
    });
  try {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !existsSync(marker)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(existsSync(marker), "argv entry ran");
    assert.ok(!existsSync(join(dir, "pwned")),
      "shell syntax was not executed");
  } finally {
    session.stop();
  }
});

test("CDP breakpoint error is not counted armed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codecelot-cdp-err-"));
  const source = "function tick() { return 1; }\nsetInterval(tick, 50);\n";
  writeFileSync(join(dir, "app.js"), source);
  const index = indexFiles([{ path: "app.js", text: source }]);
  const node = index.nodes.find((candidate) => candidate.name === "tick");
  assert.ok(node);
  node.range.bodyStartLine = 9999;
  const notes: string[] = [];
  const session = startLive("node app.js", dir, index,
    () => {}, (_running, note) => notes.push(note));
  try {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline
      && !notes.some((note) => note.includes("nodes armed"))) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const banner = notes.find((note) => note.includes("nodes armed"));
    assert.ok(banner, notes.join(" | "));
    assert.match(banner, /0\/1 nodes armed/);
    assert.match(banner, /breakpoint rejected/);
  } finally {
    session.stop();
  }
});

test("CDP attach does not resume a foreign pause", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codecelot-cdp-foreign-"));
  const counter = join(dir, "count.txt");
  const source = [
    "const fs = require('fs');",
    "let count = 0;",
    "function tick() {",
    "  count++;",
    `  fs.writeFileSync(${JSON.stringify(counter)}, String(count));`,
    "}",
    "setInterval(tick, 50);",
  ].join("\n");
  writeFileSync(join(dir, "app.js"), source);
  const index = indexFiles([{ path: "app.js", text: source }]);
  const child: ChildProcess = spawn(process.execPath, [
    "--inspect=127.0.0.1:0", join(dir, "app.js"),
  ], { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
  let foreign: WebSocket | undefined;
  try {
    const wsUrl = await new Promise<string>((resolve, reject) => {
      let stderr = "";
      const timer = setTimeout(
        () => reject(new Error(`no inspector line: ${stderr}`)), 5000);
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
        const match = stderr.match(/ws:\/\/[^\s]+/);
        if (match) {
          clearTimeout(timer);
          resolve(match[0]);
        }
      });
    });
    // A foreign client arms its own breakpoint and holds the
    // pause; our attach must not release it.
    foreign = new WebSocket(wsUrl);
    let nextId = 1;
    const send = (method: string, params: object = {}) => {
      foreign?.send(JSON.stringify({ id: nextId++, method, params }));
    };
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("foreign client never paused")), 8000);
      let armed = false;
      foreign?.addEventListener("open", () => {
        send("Debugger.enable");
      });
      foreign?.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data)) as {
          method?: string;
          params?: { scriptId?: string; url?: string };
        };
        if (!armed && message.method === "Debugger.scriptParsed"
          && message.params?.url?.endsWith("/app.js")
          && message.params.scriptId) {
          armed = true;
          send("Debugger.setBreakpoint", {
            location: {
              scriptId: message.params.scriptId,
              lineNumber: 3,
              columnNumber: 2,
            },
          });
        }
        if (message.method === "Debugger.paused") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    const readCount = () => existsSync(counter)
      ? Number(readFileSync(counter, "utf8")) : 0;
    const before = readCount();
    const session = startLiveAttach(
      { attachUrl: wsUrl }, index, () => {}, () => {});
    try {
      await new Promise((resolve) => setTimeout(resolve, 900));
      const after = readCount();
      assert.equal(after, before,
        "foreign pause must stay paused after attach");
    } finally {
      session.stop();
    }
  } finally {
    foreign?.close();
    child.kill("SIGKILL");
  }
});

test("non-array /json/list answers do not crash attach", async () => {
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ not: "an array" }));
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const notes: string[] = [];
    const session = startLiveAttach(
      { attachUrl: `http://127.0.0.1:${address.port}` },
      { nodes: [], wires: [] } as never,
      () => {}, (_running, note) => notes.push(note));
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && notes.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    session.stop();
    assert.ok(notes.some((note) =>
      note.includes("no debuggable Node target")), notes.join(" | "));
  } finally {
    server.close();
  }
});
