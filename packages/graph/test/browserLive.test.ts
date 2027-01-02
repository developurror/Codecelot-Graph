// Frontend live: browser debug config, web root detection,
// Vite script matching, client arming, user-action lighting,
// auto-continue, CDP page target picking, DAP .vue frames.
import test from "node:test";
import assert from "node:assert/strict";
import { indexFiles } from "../../shared/src/indexer.ts";
import {
  assessSourceMaps, browserAttachFailureGuidance,
  browserAutoLaunchFailureGuidance,
  buildBrowserAttachConfig, buildBrowserAutoLaunchCommand,
  buildBrowserDebugConfig, waitForPortListening,
  clientArmableNodes, resolveBrowserAttachPort,
  classifyFirefoxExecutable, firefoxLaunchFailureGuidance,
  FIREFOX_DEV_PROFILE_NAME, FIREFOX_DEV_PROFILE_PREFS,
  firefoxDevProfileDir, registerFirefoxProfileInIni,
  classifyFirefoxLock, firefoxProfilesIniPath,
  parseFirefoxProfilePath,
  parseParentLockPid, resolveFirefoxProfileDir,
  firefoxPathDiagnostic, resolveHomeDir, resolveRealHomeDir,
  firefoxTmpDir, pickFirefoxExecutable,
  detectWebRoot, firefoxPathMappings, frontendScriptUrls,
  armedLogMessage, isWithinHitCooldown, parseArmedLogOutput,
  ourArmedLogpoints, cleanupRetryTargets,
  LOGPOINT_CLEANUP_RETRY_MS,
  pickBrowserTarget, pickMainBundle, shouldAutoContinue,
  userActionNodesFor, viteScriptMatchesFile,
} from "../../shared/src/browserLive.ts";
import { stackFrameNodes } from "../../shared/src/vscodeDebug.ts";
import { normalizeSettings, validateSetting } from
  "../../shared/src/settings.ts";

const FILES = [
  {
    path: "client/src/views/Feed.vue",
    text: [
      "<template>",
      '  <button @click="loadList">Reload</button>',
      "</template>",
      "<script setup lang=\"ts\">",
      "import { feed } from '../api';",
      "async function loadList() {",
      "  return feed(1);",
      "}",
      "</script>",
    ].join("\n"),
  },
  {
    path: "client/src/api.ts",
    text: [
      "export async function feed(page: number) {",
      "  return page;",
      "}",
    ].join("\n"),
  },
  {
    path: "server/src/routes/feed.ts",
    text: [
      "export function handler() {",
      "  return 1;",
      "}",
    ].join("\n"),
  },
];

test("browser debug config is js-debug chrome launch with webRoot", () => {
  const config = buildBrowserDebugConfig({
    url: "http://localhost:3000",
    webRoot: "/ws/client",
  });
  assert.equal(config.type, "chrome");
  assert.equal(config.request, "launch");
  assert.equal(config.url, "http://localhost:3000");
  assert.equal(config.webRoot, "/ws/client");
  assert.equal(config.sourceMaps, true);
  const fork = buildBrowserDebugConfig({
    url: "", webRoot: "/ws", debugType: "pwa-chrome",
  });
  assert.equal(fork.type, "pwa-chrome");
  assert.equal(fork.url, "http://localhost:3000");
});

test("web root detection finds client/ in a compose layout", () => {
  const root = detectWebRoot([
    { dir: "", files: ["docker-compose.yml", "Dockerfile"] },
    {
      dir: "client",
      files: ["index.html", "vite.config.ts", "package.json", "src"],
    },
    { dir: "server", files: ["package.json", "src"] },
  ]);
  assert.equal(root, "client");
  assert.equal(detectWebRoot([
    { dir: "", files: ["index.html", "vite.config.ts"] },
    { dir: "client", files: ["index.html"] },
  ]), "");
  assert.equal(detectWebRoot([
    { dir: "", files: ["README.md"] },
    { dir: "server", files: ["package.json"] },
  ]), undefined);
});

test("vite served scripts match client files, bundles do not", () => {
  assert.equal(viteScriptMatchesFile(
    "http://localhost:3000/src/views/Feed.vue?vue&type=script&lang.ts",
    "client/src/views/Feed.vue"), true);
  assert.equal(viteScriptMatchesFile(
    "http://localhost:5173/src/api.ts",
    "client/src/api.ts"), true);
  assert.equal(viteScriptMatchesFile(
    "http://localhost:5173/@fs/home/user/report/client/src/api.ts",
    "client/src/api.ts"), true);
  assert.equal(viteScriptMatchesFile(
    "http://localhost:3000/assets/index-a1b2c3.js",
    "client/src/api.ts"), false);
  assert.equal(viteScriptMatchesFile(
    "http://localhost:5173/node_modules/.vite/deps/vue.js",
    "client/src/api.ts"), false);
  assert.equal(viteScriptMatchesFile(
    "http://localhost:5173/src/other/api.ts",
    "client/src/api.ts"), false);
  assert.equal(viteScriptMatchesFile(
    "http://localhost:5173/api.ts",
    "client/src/api.ts"), false);
});

test("client armable nodes scope to web root functions", () => {
  const index = indexFiles(FILES);
  const armable = clientArmableNodes(index, "client");
  const names = armable.map((node) => node.name).sort();
  assert.deepEqual(names, ["feed", "loadList"]);
  assert.equal(clientArmableNodes(index, "").length, 3);
});

test("user action circles resolve through handler wires", () => {
  const index = indexFiles(FILES);
  const loadList = index.nodes.find((node) => node.name === "loadList");
  assert.ok(loadList);
  const actions = userActionNodesFor(index, loadList.id);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].name, "User action");
  assert.equal(actions[0].range.file, "client/src/views/Feed.vue");
});

test("auto-continue only for our armed browser breakpoints", () => {
  const armed = new Set(["node-1"]);
  assert.equal(shouldAutoContinue({
    sessionIsOurs: true, reason: "breakpoint",
    topNodeId: "node-1", armedNodeIds: armed,
  }), true);
  assert.equal(shouldAutoContinue({
    sessionIsOurs: true, reason: "breakpoint",
    topNodeId: "user-bp-node", armedNodeIds: armed,
  }), false);
  assert.equal(shouldAutoContinue({
    sessionIsOurs: true, reason: "step",
    topNodeId: "node-1", armedNodeIds: armed,
  }), false);
  assert.equal(shouldAutoContinue({
    sessionIsOurs: false, reason: "breakpoint",
    topNodeId: "node-1", armedNodeIds: armed,
  }), false);
});

test("browser CDP target picks matching page, skips workers", () => {
  const targets = [
    {
      type: "service_worker", url: "http://localhost:3000/sw.js",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/sw",
    },
    {
      type: "page", url: "http://localhost:3000/feed",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/1",
    },
    {
      type: "page", url: "https://example.com/",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/2",
    },
  ];
  assert.equal(
    pickBrowserTarget(targets, "http://localhost:3000")?.url,
    "http://localhost:3000/feed");
  assert.equal(pickBrowserTarget([], "http://localhost:3000"), undefined);
  assert.equal(pickBrowserTarget("nope", "http://localhost:3000"), undefined);
});

test("DAP frames with vite .vue URLs map to client nodes", () => {
  const index = indexFiles(FILES);
  const loadList = index.nodes.find((node) => node.name === "loadList");
  assert.ok(loadList);
  const mapped = stackFrameNodes(index, [
    {
      id: 1, name: "loadList",
      source: {
        path: "http://localhost:3000/src/views/Feed.vue?vue&type=script",
      },
      line: loadList.range.bodyStartLine ?? loadList.range.startLine,
    },
    {
      id: 2, name: "feed",
      source: { path: "/ws/client/src/api.ts" },
      line: 2,
    },
  ], (absolute) => absolute.startsWith("/ws/")
    ? absolute.slice(4) : undefined);
  assert.deepEqual(mapped.map((entry) => entry.node.name),
    ["loadList", "feed"]);
});

test("browser settings validate and default", () => {
  const settings = normalizeSettings({});
  assert.equal(settings.liveBrowserUrl, "http://localhost:3000");
  assert.equal(settings.liveBrowserDebugType, "chrome");
  assert.equal(settings.liveBrowserCdpUrl, "http://127.0.0.1:9222");
  assert.deepEqual(
    validateSetting("liveRunSource", "browser"),
    { key: "liveRunSource", value: "browser" });
  assert.deepEqual(
    validateSetting("liveBrowserWebRoot", "client"),
    { key: "liveBrowserWebRoot", value: "client" });
});

test("browser kind configs: chromium family and firefox", () => {
  const base = { url: "http://localhost:3000", webRoot: "/ws/client" };
  assert.equal(buildBrowserDebugConfig({ ...base, kind: "edge" }).type,
    "msedge");
  const opera = buildBrowserDebugConfig({ ...base, kind: "opera" });
  assert.equal(opera.type, "chrome");
  assert.equal(opera.runtimeExecutable, "opera");
  assert.equal(buildBrowserDebugConfig({ ...base, kind: "brave" })
    .runtimeExecutable, "brave-browser");
  assert.equal(buildBrowserDebugConfig({
    ...base, kind: "chromium", executable: "/opt/chromium/chrome",
  }).runtimeExecutable, "/opt/chromium/chrome");
  const firefox = buildBrowserDebugConfig({
    ...base, kind: "firefox", debugType: "chrome",
    executable: "/usr/bin/firefox",
  });
  assert.equal(firefox.type, "firefox");
  assert.equal(firefox.firefoxExecutable, "/usr/bin/firefox");
  assert.equal(firefox.runtimeExecutable, undefined);
  assert.equal(validateSetting("liveBrowserKind", "firefox")?.value,
    "firefox");
  assert.equal(validateSetting("liveBrowserKind", "safari"), undefined);
  assert.equal(normalizeSettings({ liveBrowserKind: "opera" })
    .liveBrowserKind, "opera");
});

test("firefox config carries reAttach and pathMappings", () => {
  const config = buildBrowserDebugConfig({
    url: "http://localhost:3000/", webRoot: "/ws/client",
    kind: "firefox",
  });
  assert.equal(config.reAttach, true);
  assert.deepEqual(config.pathMappings, [
    { url: "http://localhost:3000/", path: "/ws/client/" },
    { url: "http://localhost:3000/src/", path: "/ws/client/src/" },
  ]);
  assert.deepEqual(
    firefoxPathMappings("http://localhost:5173", "/ws/client/"),
    [
      { url: "http://localhost:5173/", path: "/ws/client/" },
      { url: "http://localhost:5173/src/", path: "/ws/client/src/" },
    ]);
  const chrome = buildBrowserDebugConfig({
    url: "http://localhost:3000", webRoot: "/ws/client",
  });
  assert.deepEqual(chrome.pathMapping, {
    "/": "/ws/client", "/src": "/ws/client/src",
  });
  assert.equal(chrome.reAttach, undefined);
});

test("source-map preflight judges production bundles", () => {
  const prodHtml = '<script type="module" crossorigin ' +
    'src="/assets/index-a1b2c3.js"></script>';
  const scripts = frontendScriptUrls(
    prodHtml, "http://localhost:3000/");
  assert.deepEqual(scripts,
    ["http://localhost:3000/assets/index-a1b2c3.js"]);
  assert.equal(pickMainBundle(scripts), scripts[0]);
  const unmapped = assessSourceMaps(
    prodHtml, "http://localhost:3000/", "console.log(1)");
  assert.equal(unmapped.status, "unmapped");
  assert.match(unmapped.warning ?? "", /sourcemap: true/);
  assert.match(unmapped.warning ?? "", /rebuild/);
  const mapped = assessSourceMaps(
    prodHtml, "http://localhost:3000/",
    "x();\n//# sourceMappingURL=index-a1b2c3.js.map");
  assert.equal(mapped.status, "mapped");
  assert.equal(mapped.warning, undefined);
  const devHtml = '<script type="module" src="/@vite/client">' +
    '</script><script type="module" src="/src/main.ts"></script>';
  assert.equal(assessSourceMaps(
    devHtml, "http://localhost:5173/").status, "dev");
  assert.equal(assessSourceMaps(
    "<html></html>", "http://localhost:3000/").status, "unknown");
});

test("firefox install detection prefers native over snap shim", () => {
  // Ubuntu /usr/bin/firefox shim resolves into the snap.
  assert.equal(classifyFirefoxExecutable({
    path: "/usr/bin/firefox",
    exists: true,
    realPath: "/snap/firefox/current/usr/lib/firefox/firefox",
  }), "snap");
  const picked = pickFirefoxExecutable([
    { path: "/usr/bin/firefox", exists: true,
      realPath: "/snap/firefox/current/usr/lib/firefox/firefox" },
    { path: "/opt/firefox/firefox", exists: true },
    { path: "/snap/bin/firefox", exists: true },
  ]);
  assert.deepEqual(picked, { path: "/opt/firefox/firefox", kind: "native" });
  assert.equal(pickFirefoxExecutable([
    { path: "/snap/bin/firefox", exists: true },
  ])?.kind, "snap");
  assert.equal(pickFirefoxExecutable([
    { path: "/usr/bin/firefox", exists: false },
  ]), undefined);
});

test("firefox tmpDir avoids snap-blocked locations", () => {
  assert.equal(firefoxTmpDir({
    kind: "snap",
    globalStorageDir: "/home/u/.config/Code/User/globalStorage/x",
    homeDir: "/home/u",
  }), "/home/u/snap/firefox/common/codecelot-graph-firefox");
  assert.equal(firefoxTmpDir({
    kind: "native",
    globalStorageDir: "/home/u/.config/Code/User/globalStorage/x",
    homeDir: "/home/u",
  }), "/home/u/.config/Code/User/globalStorage/x/firefox-profile");
  const config = buildBrowserDebugConfig({
    url: "http://localhost:3000", webRoot: "/ws/client",
    kind: "firefox", executable: "/snap/bin/firefox",
    tmpDir: "/home/u/snap/firefox/common/codecelot-graph-firefox",
  });
  assert.equal(config.tmpDir,
    "/home/u/snap/firefox/common/codecelot-graph-firefox");
  assert.equal(config.firefoxExecutable, "/snap/bin/firefox");
});

test("firefox launch failure guidance names snap and port 6000", () => {
  const snap = firefoxLaunchFailureGuidance({
    executable: "/snap/bin/firefox", kind: "snap",
  });
  assert.match(snap, /ECONNREFUSED/);
  assert.match(snap, /snap/);
  assert.match(snap, /non-snap/);
  assert.match(snap, /backend side is unaffected/);
  assert.match(firefoxLaunchFailureGuidance({}), /port 6000/);
});

test("browser attach config: firefox running instance on 6000", () => {
  const config = buildBrowserAttachConfig({
    url: "http://localhost:3000/", webRoot: "/ws/frontend",
    kind: "firefox",
  });
  assert.equal(config.type, "firefox");
  assert.equal(config.request, "attach");
  assert.equal(config.port, 6000);
  assert.equal(config.url, "http://localhost:3000/");
  assert.equal(config.webRoot, "/ws/frontend");
  assert.deepEqual(config.pathMappings, [
    { url: "http://localhost:3000/", path: "/ws/frontend/" },
    { url: "http://localhost:3000/src/", path: "/ws/frontend/src/" },
  ]);
  // No controlled profile in attach mode.
  assert.equal(config.tmpDir, undefined);
  assert.equal(config.firefoxExecutable, undefined);
  assert.equal(buildBrowserAttachConfig({
    url: "http://localhost:3000", webRoot: "/ws/frontend",
    kind: "firefox", attachPort: 6001,
  }).port, 6001);
});

test("browser attach config: chromium family on 9222", () => {
  const chrome = buildBrowserAttachConfig({
    url: "http://localhost:3000", webRoot: "/ws/frontend",
    kind: "chrome", attachPort: 6000,
  });
  assert.equal(chrome.type, "chrome");
  assert.equal(chrome.request, "attach");
  // Setting default 6000 is Firefox's; Chromium uses 9222.
  assert.equal(chrome.port, 9222);
  assert.deepEqual(chrome.pathMapping, {
    "/": "/ws/frontend", "/src": "/ws/frontend/src",
  });
  assert.equal(buildBrowserAttachConfig({
    url: "http://localhost:3000", webRoot: "/ws/frontend",
    kind: "edge",
  }).type, "msedge");
  assert.equal(buildBrowserAttachConfig({
    url: "http://localhost:3000", webRoot: "/ws/frontend",
    kind: "brave", attachPort: 9333,
  }).port, 9333);
  assert.equal(resolveBrowserAttachPort("firefox", undefined), 6000);
  assert.equal(resolveBrowserAttachPort("opera", undefined), 9222);
});

test("browser attach failure guidance names exact setup steps", () => {
  const firefox = browserAttachFailureGuidance({
    kind: "firefox", port: 6000, url: "http://localhost:3000",
  });
  assert.match(firefox, /devtools\.debugger\.remote-enabled = true/);
  assert.match(firefox, /devtools\.chrome\.enabled = true/);
  assert.match(firefox, /firefox -start-debugger-server/);
  assert.match(firefox, /snap build takes the same command/);
  assert.match(firefox, /detaches only; Firefox keeps running/);
  const chrome = browserAttachFailureGuidance({
    kind: "chrome", port: 9222, url: "http://localhost:3000",
  });
  assert.match(chrome, /--remote-debugging-port=9222/);
  assert.match(chrome, /detaches only/);
});

test("browser attach settings validate and default", () => {
  const settings = normalizeSettings({});
  assert.equal(settings.liveBrowserAttachPort, 6000);
  assert.deepEqual(
    validateSetting("liveFrontendSource", "browserAttach"),
    { key: "liveFrontendSource", value: "browserAttach" });
  assert.deepEqual(
    validateSetting("liveBrowserAttachPort", 6001),
    { key: "liveBrowserAttachPort", value: 6001 });
  assert.equal(
    validateSetting("liveBrowserAttachPort", 99999)?.value, 65535);
  assert.equal(validateSetting("liveBrowserAttachPort", "6000"), undefined);
  assert.equal(normalizeSettings({
    liveFrontendSource: "browserAttach", liveBrowserAttachPort: 6002,
  }).liveFrontendSource, "browserAttach");
});

test("attach auto-launch command per browser family", () => {
  assert.deepEqual(buildBrowserAutoLaunchCommand({
    kind: "firefox", url: "http://localhost:3000", port: 6000,
    executable: "/snap/bin/firefox",
    profileDir: "/home/u/snap/firefox/common/codecelot-graph-dev-profile",
  }), {
    command: "/snap/bin/firefox",
    args: [
      "--profile",
      "/home/u/snap/firefox/common/codecelot-graph-dev-profile",
      "--new-instance",
      "-start-debugger-server", "6000", "http://localhost:3000",
    ],
  });
  // URL and port come from settings, not hardcoded.
  const custom = buildBrowserAutoLaunchCommand({
    kind: "firefox", url: "http://localhost:5173/app", port: 6001,
  });
  assert.ok(custom.args.includes("6001"));
  assert.equal(custom.args[custom.args.length - 1],
    "http://localhost:5173/app");
  assert.equal(buildBrowserAutoLaunchCommand({
    kind: "firefox", url: "http://localhost:3000", port: 6000,
  }).command, "firefox");
  const chrome = buildBrowserAutoLaunchCommand({
    kind: "chrome", url: "http://localhost:3000", port: 9222,
    userDataDir: "/tmp/profile",
  });
  assert.equal(chrome.command, "google-chrome");
  assert.ok(chrome.args.includes("--remote-debugging-port=9222"));
  assert.ok(chrome.args.includes("--user-data-dir=/tmp/profile"));
  assert.equal(chrome.args[chrome.args.length - 1],
    "http://localhost:3000");
  assert.equal(buildBrowserAutoLaunchCommand({
    kind: "edge", url: "http://localhost:3000", port: 9222,
    executable: "/opt/msedge/msedge",
  }).command, "/opt/msedge/msedge");
});

test("waitForPortListening polls until listening or deadline", async () => {
  let checks = 0;
  const ok = await waitForPortListening({
    check: async () => ++checks >= 3,
    timeoutMs: 1000, intervalMs: 1,
    sleep: async () => {},
  });
  assert.equal(ok, true);
  assert.equal(checks, 3);
  const never = await waitForPortListening({
    check: async () => false,
    timeoutMs: 5, intervalMs: 1,
    sleep: async () => new Promise((r) => setTimeout(r, 2)),
  });
  assert.equal(never, false);
  const cancelled = await waitForPortListening({
    check: async () => false,
    isCancelled: () => true,
    sleep: async () => {},
  });
  assert.equal(cancelled, false);
});

test("auto-launch failure guidance: running instance, flags, spawn", () => {
  const firefox = browserAutoLaunchFailureGuidance({
    kind: "firefox", port: 6000, url: "http://localhost:3000",
  });
  assert.match(firefox, /separate dev profile, --new-instance/);
  assert.match(firefox, /should not need quitting/);
  assert.match(firefox, /quit Firefox completely/);
  const spawn = browserAutoLaunchFailureGuidance({
    kind: "firefox", port: 6000, url: "http://localhost:3000",
    executable: "/nope/firefox", spawnError: "spawn /nope/firefox ENOENT",
  });
  assert.match(spawn, /could not start Firefox/);
  assert.match(spawn, /Frontend browser executable/);
});

test("auto-launch setting defaults on and validates", () => {
  assert.equal(normalizeSettings({}).liveBrowserAutoLaunch, true);
  assert.deepEqual(
    validateSetting("liveBrowserAutoLaunch", false),
    { key: "liveBrowserAutoLaunch", value: false });
  assert.equal(validateSetting("liveBrowserAutoLaunch", "yes"), undefined);
  assert.equal(normalizeSettings({ liveBrowserAutoLaunch: false })
    .liveBrowserAutoLaunch, false);
});

test("firefox dev profile dir respects snap confinement, prefs seeded", () => {
  assert.equal(firefoxDevProfileDir({
    kind: "snap", globalStorageDir: "/home/u/.config/Code/User/globalStorage/x",
    homeDir: "/home/u",
  }), "/home/u/snap/firefox/common/codecelot-graph-dev-profile");
  assert.equal(firefoxDevProfileDir({
    kind: "native", globalStorageDir: "/storage", homeDir: "/home/u",
  }), "/storage/firefox-dev-profile");
  assert.match(FIREFOX_DEV_PROFILE_PREFS,
    /devtools\.debugger\.remote-enabled", true/);
  assert.match(FIREFOX_DEV_PROFILE_PREFS,
    /devtools\.chrome\.enabled", true/);
  assert.match(FIREFOX_DEV_PROFILE_PREFS,
    /devtools\.debugger\.prompt-connection", false/);
});

test("snap firefox: registered named profile, not --profile path", () => {
  // -no-remote was removed in Firefox 131; --new-instance and
  // a profiles.ini-registered name are the supported route.
  assert.deepEqual(buildBrowserAutoLaunchCommand({
    kind: "firefox", url: "http://localhost:3000", port: 6000,
    executable: "/snap/bin/firefox",
    profileName: FIREFOX_DEV_PROFILE_NAME,
    profileDir: "/ignored",
  }).args, [
    "-P", "codecelot-graph-dev", "--new-instance",
    "-start-debugger-server", "6000", "http://localhost:3000",
  ]);
  assert.equal(firefoxProfilesIniPath({
    kind: "snap", homeDir: "/home/u",
  }), "/home/u/snap/firefox/common/.mozilla/firefox/profiles.ini");
  const ini = [
    "[Profile1]", "Name=default-release", "IsRelative=1",
    "Path=abc.default-release", "",
    "[Profile0]", "Name=codecelot-graph-dev", "IsRelative=1",
    "Path=xyz.codecelot-graph-dev", "Default=1", "",
    "[General]", "StartWithLastProfile=1",
  ].join("\n");
  assert.equal(parseFirefoxProfilePath(ini, "codecelot-graph-dev"),
    "xyz.codecelot-graph-dev");
  assert.equal(parseFirefoxProfilePath(ini, "missing"), undefined);
  assert.equal(resolveFirefoxProfileDir(
    "/home/u/snap/firefox/common/.mozilla/firefox/profiles.ini",
    "xyz.codecelot-graph-dev"),
  "/home/u/snap/firefox/common/.mozilla/firefox/" +
    "xyz.codecelot-graph-dev");
  assert.equal(resolveFirefoxProfileDir("/a/profiles.ini", "/abs/p"),
    "/abs/p");
});

test("stale parentlock pid parsing and stderr in guidance", () => {
  assert.equal(parseParentLockPid("127.0.1.1:+12345"), 12345);
  assert.equal(parseParentLockPid("garbage"), undefined);
  const guidance = browserAutoLaunchFailureGuidance({
    kind: "firefox", port: 6000, url: "http://localhost:3000",
    stderrTail: "Firefox is already running",
  });
  assert.match(guidance, /already running/);
  assert.match(guidance, /quit Firefox completely/);
});

test("firefox lock classification: stale vs live vs none", () => {
  assert.equal(classifyFirefoxLock({ lockPresent: false }), "none");
  assert.equal(classifyFirefoxLock({
    lockPresent: true, pid: 123, pidAlive: true,
  }), "live");
  assert.equal(classifyFirefoxLock({
    lockPresent: true, pid: 123, pidAlive: false,
  }), "stale");
  assert.equal(classifyFirefoxLock({ lockPresent: true }), "stale");
});

test("resolveRealHomeDir strips snap/flatpak VS Code HOME", () => {
  assert.equal(resolveRealHomeDir("/home/u"), "/home/u");
  assert.equal(resolveRealHomeDir("/home/u/snap/code/common"),
    "/home/u");
  assert.equal(resolveRealHomeDir(
    "/home/u/.var/app/com.visualstudio.code"), "/home/u");
  assert.equal(firefoxProfilesIniPath({
    kind: "snap",
    homeDir: resolveRealHomeDir("/home/u/snap/code/common"),
  }), "/home/u/snap/firefox/common/.mozilla/firefox/profiles.ini");
});

test("profiles.ini manual registration preserves existing setup", () => {
  // Semy's shape: one default profile, no dev entry, plus
  // [General] and a dedicated-profile [Install...] section.
  const ini = [
    "[Profile0]", "Name=default", "IsRelative=1",
    "Path=x2b14xuo.default", "Default=1", "",
    "[General]", "StartWithLastProfile=1", "Version=2", "",
    "[InstallFDC34C9F024745EB]", "Default=x2b14xuo.default",
    "Locked=1", "",
  ].join("\n");
  const registered = registerFirefoxProfileInIni(ini);
  assert.equal(registered.changed, true);
  assert.equal(registered.profilePath,
    "codecelot-graph-dev.default");
  // Existing content preserved byte-for-byte as a prefix; the
  // dev profile is appended, never Default, installs.ini
  // territory ([Install...]) untouched.
  assert.ok(registered.text.startsWith(ini));
  assert.match(registered.text,
    /\[Profile1\]\nName=codecelot-graph-dev\nIsRelative=1\nPath=codecelot-graph-dev\.default\n$/);
  assert.equal(
    parseFirefoxProfilePath(registered.text, "codecelot-graph-dev"),
    "codecelot-graph-dev.default");
  // Idempotent: second registration writes nothing.
  const again = registerFirefoxProfileInIni(registered.text);
  assert.equal(again.changed, false);
  assert.equal(again.text, registered.text);
});

test("profiles.ini registration: gaps, CRLF, repair, collision", () => {
  const gapped = [
    "[Profile10]", "Name=default-release", "IsRelative=1",
    "Path=abc.default-release", "",
    "[Profile2]", "Name=other", "IsRelative=1",
    "Path=codecelot-graph-dev.default",
  ].join("\r\n");
  const registered = registerFirefoxProfileInIni(gapped);
  assert.equal(registered.profilePath,
    "codecelot-graph-dev-1.default");
  assert.match(registered.text,
    /\[Profile11\]\r\nName=codecelot-graph-dev\r\n/);
  // Same-name section missing Path is repaired in place.
  const broken = [
    "[Profile0]", "Name=codecelot-graph-dev", "",
    "[General]", "StartWithLastProfile=1",
  ].join("\n");
  const repaired = registerFirefoxProfileInIni(broken);
  assert.equal(repaired.changed, true);
  assert.equal(
    parseFirefoxProfilePath(repaired.text, "codecelot-graph-dev"),
    "codecelot-graph-dev.default");
  assert.match(repaired.text, /\[General\]/);
});

test("ubuntu firefox shim script classifies as snap", () => {
  // /usr/bin/firefox -> /usr/lib/firefox/firefox.sh execs the
  // snap. Classifying it native skipped profiles.ini
  // registration entirely: no entry ever appeared.
  assert.equal(classifyFirefoxExecutable({
    path: "/usr/bin/firefox", exists: true,
    realPath: "/usr/lib/firefox/firefox.sh",
  }), "snap");
  assert.equal(classifyFirefoxExecutable({
    path: "/usr/bin/firefox", exists: true,
    realPath: "/usr/lib/firefox/firefox", isSnapShim: true,
  }), "snap");
  const picked = pickFirefoxExecutable([
    { path: "/usr/bin/firefox", exists: true,
      realPath: "/usr/lib/firefox/firefox.sh" },
    { path: "/snap/bin/firefox", exists: true,
      realPath: "/snap/firefox/current/firefox" },
  ]);
  assert.deepEqual(picked, { path: "/snap/bin/firefox", kind: "snap" });
  // A real native install still beats the snap.
  assert.equal(pickFirefoxExecutable([
    { path: "/opt/firefox/firefox", exists: true },
    { path: "/snap/bin/firefox", exists: true },
  ])?.kind, "native");
});

test("home anchoring: passwd wins over rewritten HOME", () => {
  assert.equal(resolveHomeDir({
    envHome: "/home/u/snap/code/common", passwdHome: "/home/u",
  }), "/home/u");
  assert.equal(resolveHomeDir({
    envHome: "/home/u/snap/code/current", passwdHome: undefined,
  }), "/home/u");
  assert.equal(resolveHomeDir({
    envHome: "/home/u/snap/code/1234", passwdHome: "",
  }), "/home/u");
  assert.equal(resolveHomeDir({
    envHome: "/home/u/.var/app/com.visualstudio.code",
    passwdHome: "/home/u",
  }), "/home/u");
  assert.equal(resolveHomeDir({ envHome: "/home/u" }), "/home/u");
  assert.equal(firefoxProfilesIniPath({
    kind: "snap",
    homeDir: resolveHomeDir({
      envHome: "/home/u/snap/code/common", passwdHome: "/home/u",
    }),
  }), "/home/u/snap/firefox/common/.mozilla/firefox/profiles.ini");
  const diagnostic = firefoxPathDiagnostic({
    profilesIniPath:
      "/home/u/snap/firefox/common/.mozilla/firefox/profiles.ini",
    envHome: "/home/u/snap/code/common", passwdHome: "/home/u",
    executable: "/snap/bin/firefox", kind: "snap",
  });
  assert.match(diagnostic, /profiles\.ini: \/home\/u\/snap\/firefox/);
  assert.match(diagnostic, /HOME=\/home\/u\/snap\/code\/common/);
  assert.match(diagnostic, /passwd home=\/home\/u/);
  assert.match(diagnostic, /firefox: \/snap\/bin\/firefox \(snap\)/);
  assert.match(browserAutoLaunchFailureGuidance({
    kind: "firefox", port: 6000, url: "http://localhost:3000",
    diagnostic,
  }), /Paths used -- profiles\.ini:/);
});

test("armed logpoints carry node id through DAP output", () => {
  const message = {
    type: "event", event: "output",
    body: { category: "stdout",
      output: armedLogMessage("client/src/api.ts:feed") + "\n" },
  };
  assert.equal(parseArmedLogOutput(message),
    "client/src/api.ts:feed");
  assert.equal(parseArmedLogOutput({
    type: "event", event: "output",
    body: { output: "ordinary console log\n" },
  }), undefined);
  assert.equal(parseArmedLogOutput({
    type: "event", event: "stopped", body: {},
  }), undefined);
  assert.equal(parseArmedLogOutput(undefined), undefined);
});

test("browser configs suppress debug view and console", () => {
  for (const config of [
    buildBrowserDebugConfig({
      url: "http://localhost:3000", webRoot: "/app/client",
      kind: "firefox",
    }),
    buildBrowserAttachConfig({
      url: "http://localhost:3000", webRoot: "/app/client",
      kind: "firefox",
    }),
    buildBrowserDebugConfig({
      url: "http://localhost:3000", webRoot: "/app/client",
      kind: "brave",
    }),
  ]) {
    assert.equal(config.suppressDebugView, true);
    assert.equal(config.internalConsoleOptions, "neverOpen");
  }
});

test("hit cooldown throttles hot nodes only", () => {
  assert.equal(isWithinHitCooldown(undefined, 1000), false);
  assert.equal(isWithinHitCooldown(1000, 1100), true);
  assert.equal(isWithinHitCooldown(1000, 1250), false);
  assert.equal(isWithinHitCooldown(1000, 2000), false);
});

test("logpoint cleanup targets ours only, never user breakpoints", () => {
  const ours = { logMessage: armedLogMessage("client/src/api.ts:feed") };
  const userBreakpoint = { logMessage: undefined };
  const userLogpoint = { logMessage: "my own {value}" };
  const editedOurs = { logMessage: "edited by the user" };
  assert.deepEqual(
    ourArmedLogpoints([ours, userBreakpoint, userLogpoint, editedOurs]),
    [ours]);
  assert.deepEqual(ourArmedLogpoints([]), []);
});

test("cleanup retry matches identity, spares newer session set", () => {
  const oldSet = [
    { logMessage: armedLogMessage("a") },
    { logMessage: armedLogMessage("b") },
  ];
  // Newer session re-armed the same nodes: same messages, new
  // objects. The old cleanup retry must not sweep them.
  const newSet = [
    { logMessage: armedLogMessage("a") },
    { logMessage: armedLogMessage("b") },
  ];
  const listed = [oldSet[1], ...newSet];
  assert.deepEqual(cleanupRetryTargets(oldSet, listed), [oldSet[1]]);
  assert.deepEqual(cleanupRetryTargets(oldSet, newSet), []);
  assert.deepEqual(cleanupRetryTargets([], listed), []);
  assert.ok(LOGPOINT_CLEANUP_RETRY_MS.length >= 2);
  assert.ok(LOGPOINT_CLEANUP_RETRY_MS.every((ms) => ms > 0));
});
