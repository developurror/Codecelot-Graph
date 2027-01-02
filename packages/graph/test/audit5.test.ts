// Regression tests for fix pass C: redaction ReDoS bounds and
// provider shapes, allocation valueOf/getter flips and
// per-instance Wasm charge, compose quoted NODE_OPTIONS and
// BOM, session resurrection invariant, HEAD/OPTIONS routes.

import assert from "node:assert/strict";
import test from "node:test";
import { indexFiles } from "../../shared/src/indexer.ts";
import { runProbe } from "../../shared/src/probe.ts";
import {
  composeOverrideYaml, parseComposeServices,
} from "../../shared/src/liveRun.ts";
import { LiveSessionManager } from "../../shared/src/liveSessions.ts";
import {
  isSecretName, redactSecrets, REDACT_MAX_CHARS,
} from "../../shared/src/redact.ts";
import { sanitizeTrackedValues } from "../../shared/src/timeline.ts";

async function probe(
  files: Array<{ path: string; text: string }>, name: string,
) {
  const index = indexFiles(files);
  const entry = index.nodes.find((node) => node.name === name);
  assert.ok(entry, `${name} indexed`);
  return runProbe(files, index, entry.id, {}, { timeoutMs: 8000 });
}

test("redaction: 100k hostile shapes stay fast and bounded", () => {
  const shapes: Array<[string, string]> = [
    ["long word", "a".repeat(100_000)],
    ["repeated eyJ", "eyJ".repeat(30_000)],
    ["url no match",
      `${"a".repeat(50_000)}://${"b".repeat(50_000)}:c`],
    ["unterminated quotes", 'password="aaaa '.repeat(6_000)],
    ["repeated BEGIN", "-----BEGIN ".repeat(8_000)],
    ["flag-like words", `--${"a".repeat(50)} `.repeat(1_500)],
    ["query name", `?${"a".repeat(100_000)}`],
  ];
  for (const [label, shape] of shapes) {
    const started = Date.now();
    const out = redactSecrets(shape);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `${label} took ${elapsed}ms`);
    assert.ok(out.length <= REDACT_MAX_CHARS + 1,
      `${label} output ${out.length}`);
  }
  // A secret early in a huge text still redacts; the tail is
  // dropped, never printed unredacted.
  const early = redactSecrets(
    `token ghp_1234567890abcdefghij1234 ${"x".repeat(100_000)}`);
  assert.ok(!early.includes("ghp_1234"), early.slice(0, 80));
  assert.ok(early.endsWith("…"), early.slice(-10));
  // A credential cut by the bound before its "@" fails closed.
  const prefix = "x".repeat(REDACT_MAX_CHARS - 40);
  const cut = redactSecrets(
    `${prefix} postgres://user:hunter2hunter2hunter2@db/app`);
  assert.ok(!cut.includes("hunter2"), cut.slice(-60));
  // A quoted secret longer than a small cap still goes whole.
  const longQuoted = redactSecrets(
    `apiKey="${"a ".repeat(3000)}" next=1`);
  assert.ok(!longQuoted.includes("a a"), longQuoted.slice(0, 40));
  assert.ok(longQuoted.includes("next=1"), longQuoted);
});

test("redaction: provider shapes, otp/pin/cvv, connect.sid, --pass", () => {
  const cases: Array<[string, string]> = [
    ["glpat-1234567890abcdefghij end", "glpat-1234"],
    ["npm_1234567890abcdefghij1234567890abcd end", "npm_1234"],
    ["sk_live_1234567890abcdefghij end", "sk_live_1234"],
    ["rk_test_1234567890abcdefghij end", "rk_test_1234"],
    ["SG.1234567890abcdefghijkl." +
      "1234567890abcdefghij1234567890abcdefghij123 end", "SG.1234"],
    ["AIza1234567890abcdefghij1234567890abc end", "AIza1234"],
    ["ya29.1234567890abcdefghij end", "ya29.1234"],
    ["https://discord.com/api/webhooks/123456789/" +
      "abcdef-token_123 end", "abcdef-token"],
    ["https://hooks.slack.com/services/T123ABC/B456DEF/" +
      "abcdefghijklmnopqrstuvwx end", "abcdefghijklmnopqrstuvwx"],
    ["https://example.com/hooks/webhook/" +
      "abcdef1234567890token end", "abcdef1234567890token"],
    ["otp=123456", "123456"],
    ["pin=4321", "4321"],
    ["cvv=123", "123"],
    ["userPin=9999", "9999"],
    ["pinCode=1111", "1111"],
    ["cvv2=222", "222"],
    ["OTP=123456", "123456"],
    ["connect.sid=s%3Aabc123.def456; Path=/", "abc123"],
    ["--pass hunter2 --verbose", "hunter2"],
    ["--pass=abc123", "abc123"],
    ["--otp 123456", "123456"],
    ["https://x.test/?pin=1234&shipping=fast", "1234"],
  ];
  for (const [input, secret] of cases) {
    const redacted = redactSecrets(input);
    assert.ok(!redacted.includes(secret), `${input} -> ${redacted}`);
    assert.ok(redacted.includes("[redacted]"), redacted);
    assert.ok(!redacted.includes("[redacted]]"), redacted);
  }
  // Publishable keys and innocent names stay readable.
  assert.equal(
    redactSecrets("pk_live_1234567890abcdefghij"),
    "pk_live_1234567890abcdefghij");
  assert.equal(
    redactSecrets(
      "shipping=fast opinion=open passage=open compass=north"),
    "shipping=fast opinion=open passage=open compass=north");
  for (const name of ["otp", "userPin", "pin_code", "cvv",
    "connect.sid"]) {
    assert.equal(isSecretName(name), true, name);
  }
  for (const name of ["shipping", "opinion", "passport"]) {
    assert.equal(isSecretName(name), false, name);
  }
});

test("timeline: truncate before redact, bounded entry scan", () => {
  const started = Date.now();
  const clean = sanitizeTrackedValues({
    note: `Bearer abc123token ${"a".repeat(100_000)}`,
    plain: "b".repeat(100_000),
  });
  assert.ok(Date.now() - started < 1000, "100k values fast");
  assert.ok(!JSON.stringify(clean).includes("abc123token"));
  assert.ok((clean?.plain.length ?? 0) <= 120);

  const many: Record<string, unknown> = {};
  for (let i = 0; i < 100_000; i++) many[`password${i}`] = "x";
  const scanStarted = Date.now();
  assert.equal(sanitizeTrackedValues(many), undefined);
  assert.ok(Date.now() - scanStarted < 1000, "entry scan bounded");
});

test("allocation: valueOf/getter flips coerce and snapshot once", async () => {
  const source = `
export function flips() {
  const out = [];
  const attempt = (label, fn) => {
    try { out.push(label + "=ok" + fn()); }
    catch (e) {
      out.push(label + "=" + (/budget/.test(e.message) ? "cap" : "err"));
    }
  };
  const flip = (first, later) => {
    let calls = 0;
    return { valueOf() { return calls++ === 0 ? first : later; } };
  };
  const big = 100 * 1024 * 1024;
  attempt("ab", () => new ArrayBuffer(flip(8, big)).byteLength);
  attempt("abMax", () => new ArrayBuffer(8, {
    get maxByteLength() { return this._n = (this._n || 0) + 1, this._n === 1 ? 8 : big; },
  }).maxByteLength);
  attempt("tr", () => new ArrayBuffer(8).transfer(flip(16, big)).byteLength);
  attempt("str", () => new Uint8Array("16").length);
  let lengthCalls = 0;
  attempt("taLen", () => new Uint8Array({
    get length() { return lengthCalls++ === 0 ? 4 : big; },
    0: 1, 1: 2, 2: 3, 3: 4,
  }).length);
  let bufferCalls = 0;
  attempt("bufFrom", () => Buffer.from({
    get length() { return bufferCalls++ === 0 ? 3 : big; },
    0: 65, 1: 66, 2: 67,
  }).length);
  attempt("concat", () => Buffer.concat(
    [Buffer.from("ab")], flip(2, big)).length);
  let initialCalls = 0;
  attempt("mem", () => new WebAssembly.Memory({
    get initial() { return initialCalls++ === 0 ? 1 : 2000; },
  }).buffer.byteLength / 65536);
  let maximumCalls = 0;
  const capped = new WebAssembly.Memory({
    initial: 1,
    get maximum() { return maximumCalls++ === 0 ? 1 : 2000; },
  });
  attempt("memGrow", () => capped.grow(100));
  attempt("growFlip", () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    memory.grow(flip(1, 2000));
    return memory.buffer.byteLength / 65536;
  });
  let tableCalls = 0;
  attempt("table", () => new WebAssembly.Table({
    element: "anyfunc",
    get initial() { return tableCalls++ === 0 ? 2 : 10000000; },
  }).length);
  attempt("global", () => {
    let calls = 0;
    const global = new WebAssembly.Global({
      get value() { return calls++ === 0 ? "i32" : "f64"; },
      mutable: true,
    }, 3);
    return global.value;
  });
  return out.join("|");
}`;
  const result = await probe([{ path: "a.ts", text: source }], "flips");
  assert.equal(result.errorText, undefined, result.errorText);
  assert.equal(result.returnText,
    "ab=ok8|abMax=ok8|tr=ok16|str=ok16|taLen=ok4|bufFrom=ok3|" +
    "concat=ok2|mem=ok1|memGrow=err|growFlip=ok2|table=ok2|" +
    "global=ok3");
});

test("allocation: iterable typed arrays charge while materializing", async () => {
  const source = `
export function iterableCap() {
  const out = [];
  const small = new Uint8Array(new Set([1, 2, 3]));
  out.push("set=" + small.length + ":" + small[2]);
  // Reserve most of the budget so the iterable cap trips
  // after a bounded number of elements.
  const held = new ArrayBuffer(60 * 1024 * 1024);
  function* gen() { while (true) yield 1; }
  try {
    new Float64Array(gen());
    out.push("iter=ok");
  } catch (e) {
    out.push("iter=" + (/budget/.test(e.message) ? "cap" : "err"));
  }
  return out.join("|") + ":" + (held.byteLength > 0);
}`;
  const result = await probe(
    [{ path: "a.ts", text: source }], "iterableCap");
  assert.equal(result.errorText, undefined, result.errorText);
  assert.equal(result.returnText, "set=3:3|iter=cap:true");
});

test("allocation: patched byteLength getter cannot shrink charge", async () => {
  const source = `
export function patchedGetter() {
  const out = [];
  Object.defineProperty(ArrayBuffer.prototype, "byteLength", {
    get() { return 8; }, configurable: true,
  });
  const attempt = (label, fn) => {
    try { fn(); out.push(label + "=ok"); }
    catch (e) {
      out.push(label + "=" + (/budget/.test(e.message) ? "cap" : "err"));
    }
  };
  let buffer = new ArrayBuffer(32 * 1024 * 1024);
  attempt("t1", () => { buffer = buffer.transfer(); });
  attempt("t2", () => { buffer = buffer.transfer(); });
  return out.join("|");
}`;
  const result = await probe(
    [{ path: "a.ts", text: source }], "patchedGetter");
  assert.equal(result.errorText, undefined, result.errorText);
  // 32 MB construct + 32 MB transfer = budget; the next
  // transfer is over, however small the patched getter claims.
  assert.equal(result.returnText, "t1=ok|t2=cap");
});

test("wasm: declared memory charged per instance, not per module", async () => {
  const source = `
export async function instances() {
  const out = [];
  const attempt = (label, fn) => {
    try { const value = fn(); out.push(label + "=ok"); return value; }
    catch (e) {
      out.push(label + "=" + (/budget/.test(e.message) ? "cap" : "err"));
      return undefined;
    }
  };
  // (memory 1) exported as mem.
  const smallMem = new Uint8Array([0,97,115,109,1,0,0,0,
    5,3,1,0,1, 7,7,1,3,109,101,109,2,0]);
  const small = await WebAssembly.compile(smallMem);
  attempt("c1", () => new WebAssembly.Instance(small));
  attempt("c2", () => new WebAssembly.Instance(small));
  const { module } = await WebAssembly.instantiate(smallMem);
  attempt("c3", () => new WebAssembly.Instance(module));
  // (memory 600): 39 MB per instance. Compiling is free;
  // the first instance fits, the second is over budget.
  const bigMem = new Uint8Array([0,97,115,109,1,0,0,0,
    5,4,1,0,0xd8,0x04]);
  const big = attempt("compile", () => new WebAssembly.Module(bigMem));
  attempt("i1", () => new WebAssembly.Instance(big));
  attempt("i2", () => new WebAssembly.Instance(big));
  try {
    await WebAssembly.instantiate(big);
    out.push("i3=ok");
  } catch (e) {
    out.push("i3=" + (/budget/.test(e.message) ? "cap" : "err"));
  }
  return out.join("|");
}`;
  const result = await probe(
    [{ path: "a.ts", text: source }], "instances");
  assert.equal(result.errorText, undefined, result.errorText);
  assert.equal(result.returnText,
    "c1=ok|c2=ok|c3=ok|compile=ok|i1=ok|i2=cap|i3=cap");
});

test("compose: quoted NODE_OPTIONS forms and BOM", () => {
  const forms = [
    '      - "NODE_OPTIONS=--inspect=127.0.0.1:9231"',
    "      - 'NODE_OPTIONS=--inspect=127.0.0.1:9232'",
    '      - "NODE_OPTIONS=--require ./hook.js ' +
      '--inspect=127.0.0.1:9233"',
    '      "NODE_OPTIONS": "--inspect=127.0.0.1:9234"',
    "      'NODE_OPTIONS': '--inspect=127.0.0.1:9235'",
    '      - NODE_OPTIONS="--inspect=127.0.0.1:9236"',
  ];
  for (const env of forms) {
    const services = parseComposeServices(
      "services:\n  api:\n    image: node:22\n" +
      `    environment:\n${env}\n`);
    assert.match(services[0].nodeOptions ?? "",
      /--inspect=127\.0\.0\.1:923\d/, env);
  }
  const flow = parseComposeServices(
    "services:\n  api:\n    image: node:22\n" +
    '    environment: {"NODE_OPTIONS": ' +
    '"--inspect=127.0.0.1:9241"}\n' +
    "  web:\n    image: node:22\n" +
    '    environment: ["NODE_OPTIONS=' +
    '--inspect=127.0.0.1:9242", "PORT=3000"]\n');
  assert.deepEqual(flow.map((service) => service.nodeOptions), [
    "--inspect=127.0.0.1:9241",
    "--inspect=127.0.0.1:9242",
  ]);
  // Quoted property key.
  const quotedKey = parseComposeServices(
    "services:\n  api:\n    image: node:22\n" +
    '    "environment":\n' +
    "      NODE_OPTIONS: --max-old-space-size=512\n");
  assert.equal(quotedKey[0].nodeOptions, "--max-old-space-size=512");
  // BOM before services: is not indentation; the existing
  // inspect port inside the quoted form is still respected
  // by the override (host 9229 forwards to 9231).
  const bom = parseComposeServices(
    "\uFEFFservices:\n  api:\n    image: node:22\n" +
    "    environment:\n" +
    '      - "NODE_OPTIONS=--inspect=127.0.0.1:9231"\n');
  assert.equal(bom.length, 1);
  assert.equal(bom[0].nodeOptions, "--inspect=127.0.0.1:9231");
  assert.match(composeOverrideYaml(bom[0]),
    /"127\.0\.0\.1:9229:9231"/);
});

test("session resurrection invariant: only beginStart reopens", () => {
  const fake = () => {
    let stops = 0;
    return { stop: () => { stops += 1; }, stops: () => stops };
  };
  const manager = new LiveSessionManager<ReturnType<typeof fake>>();
  const generation = manager.beginStart("backend");
  assert.ok(generation !== undefined);
  const session = fake();
  assert.equal(
    manager.setSession("backend", session, "attach", generation),
    true);
  manager.endStart("backend", generation);
  manager.setNote("backend", true, "Live: armed", generation);

  // Stop, then every late signal from the stopped start:
  // running note, bare register, stale-generation register.
  manager.stopSide("backend");
  manager.setNote("backend", false, "Live backend stopped.");
  assert.equal(manager.summary().backend.note,
    "Live backend stopped.");
  manager.setNote("backend", true, "Live: armed");
  manager.setNote("backend", true, "Live: armed", generation);
  const late = fake();
  assert.equal(manager.setSession("backend", late, "attach"), false);
  assert.equal(late.stops(), 1);
  const stale = fake();
  assert.equal(
    manager.setSession("backend", stale, "attach", generation),
    false);
  assert.equal(stale.stops(), 1);
  assert.equal(manager.isRunning("backend"), false);

  // A bare generation bump ends the side the same way.
  const gen2 = manager.beginStart("backend");
  assert.ok(gen2 !== undefined);
  manager.bumpGeneration("backend");
  manager.setNote("backend", true, "Live: armed");
  const afterBump = fake();
  assert.equal(
    manager.setSession("backend", afterBump, "attach"), false);
  assert.equal(afterBump.stops(), 1);
  assert.equal(manager.isRunning("backend"), false);

  // beginStart reopens; a stale terminal note from an older
  // generation cannot kill the new start.
  const gen3 = manager.beginStart("backend");
  assert.ok(gen3 !== undefined);
  manager.setNote("backend", false, "old session closed", generation);
  assert.equal(manager.isStarting("backend"), true);
  const fresh = fake();
  assert.equal(
    manager.setSession("backend", fresh, "attach", gen3), true);
  manager.endStart("backend", gen3);
  assert.equal(manager.isRunning("backend"), true);

  // Terminal note, then bare register: refused and stopped.
  manager.setNote("backend", false, "inspector closed", gen3);
  assert.equal(fresh.stops(), 1);
  const zombie = fake();
  assert.equal(manager.setSession("backend", zombie, "attach"), false);
  assert.equal(zombie.stops(), 1);
  assert.equal(manager.isRunning("backend"), false);
});

test("HEAD and OPTIONS routes index, chain, and wire", () => {
  const index = indexFiles([
    { path: "server.ts", text: `
function pingHead(req, res) {}
function corsOptions(req, res) {}
function itemHead(req, res) {}
app.head("/ping", pingHead);
app.options("/cors", corsOptions);
router.route("/items/:id").head(itemHead).options(corsOptions);
` },
    { path: "client.ts", text: `
export async function load() {
  await fetch("/ping", { method: "HEAD" });
  await fetch("/cors", { method: "OPTIONS" });
  await api.head("/items/7");
  await api.options("/cors");
}
` },
  ]);
  const routes = index.nodes.filter((node) => node.kind === "route");
  assert.deepEqual(routes.map((node) => node.name).sort(), [
    "HEAD /items/:id", "HEAD /ping",
    "OPTIONS /cors", "OPTIONS /items/:id",
  ]);
  const wires = new Set(index.wires.map(
    (wire) => `${wire.fromId}->${wire.toId}`));
  for (const expected of [
    "server.ts#route:HEAD /ping->server.ts#pingHead",
    "server.ts#route:OPTIONS /cors->server.ts#corsOptions",
    "server.ts#route:HEAD /items/:id->server.ts#itemHead",
    "client.ts#load->server.ts#route:HEAD /ping",
    "client.ts#load->server.ts#route:OPTIONS /cors",
    "client.ts#load->server.ts#route:HEAD /items/:id",
  ]) {
    assert.ok(wires.has(expected), expected);
  }
});
