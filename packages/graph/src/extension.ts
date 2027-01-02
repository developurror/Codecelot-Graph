// Codecelot Graph extension host.
// Indexes the workspace, serves the webview panel, handles navigation,
// probe runs, live lighting, and per-node performance budgets.
// Stable VS Code APIs only, so forks can run the same extension.

import * as vscode from "vscode";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync,
  readFileSync, readdirSync, readlinkSync, realpathSync,
  renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { connect } from "node:net";
import * as path from "node:path";
import { indexFiles, type SourceFile } from "../../shared/src/indexer.js";
import { ProbeClient } from "./probeClient.js";
import {
  buildDiffState, mergeFileDiffs, parseUnifiedDiff, untrackedFileDiff,
  type FileDiff,
} from "../../shared/src/diff.ts";
import { checkMockJson, mockEditorKey } from "../../shared/src/mockJson.ts";
import type {
  GraphIndex, GraphSettings, HostMessage, SavedLayouts, WebviewDiagnostics,
  WebviewMessage,
} from "../../shared/src/types.js";
import {
  clientGroupMapping, formatDiagnostics, resolveLiveNodeId,
  sanitizeDiagnosticText, type DiagnosticHit,
} from "../../shared/src/diagnostics.ts";
import {
  normalizeSettings, validateSetting,
} from "../../shared/src/settings.ts";
import {
  startLive, startLiveAttach, startLiveBrowserAttach,
  type LiveSession,
} from "./live.js";
import {
  BROWSER_KIND_LABELS, BROWSER_SESSION_NAME,
  assessSourceMaps, browserAttachFailureGuidance,
  browserAutoLaunchFailureGuidance,
  buildBrowserAttachConfig, buildBrowserAutoLaunchCommand,
  buildBrowserDebugConfig, waitForPortListening,
  clientArmableNodes, resolveBrowserAttachPort,
  detectWebRoot, pickMainBundle, frontendScriptUrls,
  FIREFOX_EXECUTABLE_CANDIDATES, firefoxLaunchFailureGuidance,
  FIREFOX_DEV_PROFILE_NAME, FIREFOX_DEV_PROFILE_PREFS,
  FIREFOX_PROFILE_LOCK_FILES, registerFirefoxProfileInIni,
  firefoxDevProfileDir, firefoxProfilesIniPath,
  classifyFirefoxLock, firefoxTmpDir,
  parseParentLockPid, pickFirefoxExecutable,
  firefoxPathDiagnostic, resolveHomeDir,
  armedLogMessage, isArmedLogMessage, isWithinHitCooldown,
  parseArmedLogOutput, planArming,
  ourArmedLogpoints, cleanupRetryTargets,
  LOGPOINT_CLEANUP_RETRY_MS,
  shouldAutoContinue, userActionNodesFor, validateBrowserUrl,
  confinedFirefoxProfileDir, confinedRealFirefoxProfileDir,
  isFirefoxDevProfileDirName,
  parseFirefoxProfileEntry,
  type FirefoxInstallKind,
  type FrontendPreflight, type WebRootCandidate,
} from "../../shared/src/browserLive.ts";
import {
  inspectorListHasTarget, parseAttachUrl,
} from "../../shared/src/liveAttach.ts";
import {
  breakpointCountsByNode, dapVariablesToValues, parseStoppedEvent,
  stackFrameNodes, type DapStackFrame,
} from "../../shared/src/vscodeDebug.ts";
import {
  diagnosticCountsByNode, type ScmSummary,
} from "../../shared/src/surfaces.ts";
import {
  LiveSessionManager, liveSideForChoice, type LiveSide,
} from "../../shared/src/liveSessions.ts";
import {
  classifyComposeService, composeOverrideYaml, detectPackageScripts,
  dockerDaemonGuidance, dockerSubprocessEnv, isDockerDaemonFailure,
  findComposeFile, findConfiguredLiveEntry,
  isFlagLikeLiveName, liveRunSourceOrder, parseComposeServices,
  parseNodeOptionsInspect,
  type ComposeService, type NodeServiceClassification,
  type PackageScript,
} from "../../shared/src/liveRun.ts";
import { redactSecrets } from "../../shared/src/redact.ts";

const CONFIG = {
  maxFiles: 400,
  includeGlob: "**/*.{ts,tsx,js,jsx,mjs,vue}",
  excludeGlob:
    "**/{node_modules,dist,out,.git,build,coverage,.next,.nuxt," +
    ".output,.cache,.turbo,vendor,target}/**",
  // Files over this size are skipped with a note in the index;
  // they are almost always bundles or generated code.
  maxFileBytes: 1_000_000,
  gitMaxBuffer: 16 * 1024 * 1024,
};

function safeRealpath(candidate: string): string | undefined {
  try {
    return realpathSync(candidate);
  } catch {
    return undefined;
  }
}

// Firefox profile paths anchor to the passwd home, never env
// HOME alone: a snap/flatpak VS Code host can carry a
// rewritten HOME, and registration would land -- and verify
// -- in a tree Firefox never reads.
function passwdHomeDir(): string | undefined {
  try {
    return userInfo().homedir || undefined;
  } catch {
    return undefined;
  }
}

function anchoredHomeDir(): string {
  return resolveHomeDir({
    envHome: homedir(), passwdHome: passwdHomeDir(),
  });
}

// Ubuntu's /usr/bin/firefox is a shim script
// (/usr/lib/firefox/firefox.sh) that execs the snap. Its
// realpath looks native, which used to skip profiles.ini
// registration entirely. Read the head and classify honestly.
function isSnapShimScript(candidate: string): boolean {
  try {
    const head = readFileSync(candidate, "utf8").slice(0, 4096);
    return /snap (?:run|exec)[^\n]*firefox/.test(head)
      || head.includes("/snap/bin/firefox");
  } catch {
    return false;
  }
}

function detectFirefox(configured?: string) {
  const paths = configured
    ? [configured] : FIREFOX_EXECUTABLE_CANDIDATES;
  return pickFirefoxExecutable(paths.map((candidate) => {
    const realPath = safeRealpath(candidate);
    return {
      path: candidate,
      exists: configured ? true : existsSync(candidate),
      realPath,
      isSnapShim: isSnapShimScript(realPath ?? candidate),
    };
  }));
}

// Symlink confinement for a dev profile folder, checked
// before seeding, creating, or recursively deleting it: the
// folder itself or a component under the anchor (Profiles/)
// being a symlink means the real folder is somewhere the
// lexical name does not say, and writing/deleting through it
// would touch that other place. The anchor itself may resolve
// through a symlink (symlinked home). Returns an error string
// or undefined when confined.
function firefoxProfileSymlinkError(
  profileDir: string, anchorDir?: string,
): string | undefined {
  const anchor = anchorDir ?? path.dirname(profileDir);
  try {
    // Every existing component below the anchor.
    const relative = path.relative(anchor, profileDir);
    if (relative.startsWith("..")) {
      return `dev profile ${profileDir} is outside ${anchor}`;
    }
    let current = anchor;
    for (const part of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      let stat;
      try {
        stat = lstatSync(current);
      } catch {
        break; // does not exist yet; nothing to follow
      }
      if (stat.isSymbolicLink()) {
        return `dev profile path ${current} is a symlink to ` +
          `${readlinkSync(current)}; refusing to seed or ` +
          "delete through it. Remove the symlink, then " +
          "Start live again";
      }
    }
    const realProfile = existsSync(profileDir)
      ? safeRealpath(profileDir) : undefined;
    const realAnchor = existsSync(anchor)
      ? safeRealpath(anchor) : undefined;
    if (!confinedRealFirefoxProfileDir({
      profileDir, realProfileDir: realProfile,
      anchorDir: anchor, realAnchorDir: realAnchor,
    })) {
      return `dev profile ${profileDir} resolves to ` +
        `${realProfile ?? "an unexpected place"}; refusing ` +
        "to seed or delete through a redirected profile folder";
    }
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

// Seed debugger prefs into a dev profile without clobbering
// changes made inside it: append only the missing lines.
function seedFirefoxDevPrefs(profileDir: string): string | undefined {
  if (!isFirefoxDevProfileDirName(profileDir)) {
    return `refusing to seed prefs in unexpected folder ${profileDir}`;
  }
  const symlinkError = firefoxProfileSymlinkError(profileDir);
  if (symlinkError) return symlinkError;
  try {
    mkdirSync(profileDir, { recursive: true });
    const afterError = firefoxProfileSymlinkError(profileDir);
    if (afterError) return afterError;
    const prefsPath = path.join(profileDir, "prefs.js");
    try {
      if (lstatSync(prefsPath).isSymbolicLink()) {
        return `refusing to seed prefs through symlinked ` +
          `${prefsPath}`;
      }
    } catch { /* no prefs.js yet */ }
    const existing = existsSync(prefsPath)
      ? readFileSync(prefsPath, "utf8") : "";
    const missing = FIREFOX_DEV_PROFILE_PREFS.split("\n")
      .filter((line) => line && !existing.includes(
        line.split(",")[0].replace('user_pref("', "")));
    if (!existing) writeFileSync(prefsPath, FIREFOX_DEV_PROFILE_PREFS);
    else if (missing.length) {
      appendFileSync(prefsPath, missing.join("\n") + "\n");
    }
    // Verify: a profile Firefox cannot see is worse than a
    // loud failure -- it silently falls back to the locked
    // default profile ("already running" dialog).
    if (!existsSync(prefsPath)) {
      return `profile prefs not created at ${prefsPath}`;
    }
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

// Register the dev profile in profiles.ini ourselves.
// Asking Firefox (-CreateProfile) silently does nothing while
// Firefox is running, which left the profile unregistered and
// the launch falling back to the locked default profile.
// Manual registration works beside a running Firefox: append
// one [ProfileN] section (existing sections, [Install...]
// dedicated-profile entries and installs.ini untouched, the
// dev profile never becomes Default), back the original up
// once, write atomically, then re-read and verify the entry
// is really there before launching by name. Any failure is
// loud, with the exact path, instead of a doomed launch.
function registerFirefoxDevProfile(
  iniPath: string,
): { profileDir: string; iniMtimeMs: number } | { error: string } {
  try {
    if (!existsSync(iniPath)) {
      return {
        error: `profiles.ini not found at ${iniPath}; launch ` +
          "Firefox once normally so it creates its profile " +
          "folder, then Start live again",
      };
    }
    const registration = registerFirefoxProfileInIni(
      readFileSync(iniPath, "utf8"));
    // Confine before creating/seeding/deleting anything: a
    // profiles.ini Path outside the ini folder, or with an
    // unexpected folder name, is refused outright. The ini is
    // user-editable text; repair recursively deletes this
    // folder, so it must provably be our dev profile.
    const existingEntry = parseFirefoxProfileEntry(
      readFileSync(iniPath, "utf8"), FIREFOX_DEV_PROFILE_NAME);
    const profileDir = confinedFirefoxProfileDir(
      iniPath, registration.profilePath,
      existingEntry?.isRelative ?? true);
    if (!profileDir) {
      return {
        error: `dev profile Path=${registration.profilePath} in ` +
          `${iniPath} does not resolve to the expected ` +
          "codecelot-graph-dev*.default folder inside the " +
          "profiles.ini folder; refusing to use it. Fix or " +
          "remove that profile entry, then Start live again",
      };
    }
    const iniDir = path.dirname(iniPath);
    const symlinkError = firefoxProfileSymlinkError(
      profileDir, iniDir);
    if (symlinkError) return { error: symlinkError };
    mkdirSync(profileDir, { recursive: true });
    const afterError = firefoxProfileSymlinkError(
      profileDir, iniDir);
    if (afterError) return { error: afterError };
    if (registration.changed) {
      const backupPath = `${iniPath}.codecelot-graph.bak`;
      if (!existsSync(backupPath)) {
        copyFileSync(iniPath, backupPath);
      }
      const tmpPath = `${iniPath}.codecelot-graph.tmp`;
      writeFileSync(tmpPath, registration.text);
      renameSync(tmpPath, iniPath);
    }
    const verifiedEntry = parseFirefoxProfileEntry(
      readFileSync(iniPath, "utf8"), FIREFOX_DEV_PROFILE_NAME);
    const verified = verifiedEntry?.path;
    if (verified !== registration.profilePath
      || !confinedFirefoxProfileDir(
        iniPath, verified ?? "", verifiedEntry?.isRelative ?? true)) {
      return {
        error: `dev profile registration did not stick in ` +
          `${iniPath} (expected Path=` +
          `${registration.profilePath}, re-read found ` +
          `${verified ?? "no entry"}); Firefox may have ` +
          "rewritten profiles.ini, Start live again",
      };
    }
    if (!existsSync(profileDir)) {
      return {
        error: `dev profile folder missing at ${profileDir} ` +
          `after registering it in ${iniPath}`,
      };
    }
    // Verify at the anchored path itself: content carries the
    // entry and the file on disk is the one we just wrote.
    const iniStat = statSync(iniPath);
    if (registration.changed
      && iniStat.mtimeMs < Date.now() - 60_000) {
      return {
        error: `profiles.ini at ${iniPath} has an old ` +
          `mtime (${new Date(iniStat.mtimeMs).toISOString()}) ` +
          "after writing; the write landed in a different " +
          "tree than this path reads from",
      };
    }
    return { profileDir, iniMtimeMs: iniStat.mtimeMs };
  } catch (error) {
    return {
      error: `${iniPath}: ` +
        (error instanceof Error ? error.message : String(error)),
    };
  }
}

function firefoxLockState(profileDir: string) {
  for (const name of FIREFOX_PROFILE_LOCK_FILES) {
    const lockPath = path.join(profileDir, name);
    if (!existsSync(lockPath)) continue;
    let pid: number | undefined;
    try {
      pid = parseParentLockPid(readlinkSync(lockPath));
    } catch { /* regular file lock: no pid */ }
    let pidAlive = false;
    if (pid !== undefined) {
      try {
        process.kill(pid, 0);
        pidAlive = true;
      } catch { /* dead */ }
    }
    return classifyFirefoxLock({ lockPresent: true, pid, pidAlive });
  }
  return classifyFirefoxLock({ lockPresent: false });
}

function anyFirefoxProcessRunning(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("pgrep", ["-x", "firefox"], { timeout: 5_000 },
      (error, stdout) => resolve(!error && stdout.trim().length > 0));
  });
}

// A failed first launch leaves a stale .parentlock in the dev
// profile; every later launch then shows "Firefox is already
// running, but is not responding" -- even after quitting
// Firefox fully, because the lock file stays. When the lock
// is stale and no Firefox process runs, delete the whole dev
// profile directory (ours and disposable; it may also be
// half-created under snap) and let it be recreated clean.
// Stale lock but Firefox running: remove lock files only.
// Live lock: hands off.
async function repairFirefoxDevProfile(
  profileDir: string,
): Promise<void> {
  // Recursive delete only ever targets a folder whose name is
  // provably our dev profile; anything else is hands off.
  if (!isFirefoxDevProfileDirName(profileDir)) return;
  try {
    if (lstatSync(profileDir).isSymbolicLink()) {
      // Delete the link itself, never its target: a fresh
      // real folder can be created in its place.
      unlinkSync(profileDir);
      return;
    }
  } catch { /* does not exist yet */ }
  if (firefoxProfileSymlinkError(profileDir)) return;
  const state = firefoxLockState(profileDir);
  if (state !== "stale") return;
  if (!await anyFirefoxProcessRunning()) {
    try {
      if (!firefoxProfileSymlinkError(profileDir)) {
        rmSync(profileDir, { recursive: true, force: true });
      }
    } catch { /* fall through to lock removal */ }
  }
  for (const name of FIREFOX_PROFILE_LOCK_FILES) {
    try {
      rmSync(path.join(profileDir, name), { force: true });
    } catch { /* already gone */ }
  }
}

let panel: vscode.WebviewPanel | undefined;
let sidebarView: vscode.WebviewView | undefined;
let currentIndex: GraphIndex | undefined;
let currentFiles: SourceFile[] = [];
// Backend and frontend live sessions run simultaneously, keyed
// by side: starting/stopping one never touches the other. Each
// side has its own generation so Stop/replace invalidates only
// that side's in-flight start.
const liveSessions = new LiveSessionManager<LiveSession>();
let livePickerOpen = false;
let livePickerCancellation: vscode.CancellationTokenSource | undefined;

// Broadcast combined live state: running when any side runs,
// note carries each side's line (armed counts included).
function postLiveState(noteOverride?: string, reset = false): void {
  diagLog(
    `liveState running=${liveSessions.anyRunning()} reset=${reset} ` +
    `note=${noteOverride ?? liveSessions.combinedNote()}`);
  post({
    type: "liveState",
    running: liveSessions.anyRunning(),
    note: redactSecrets(noteOverride ?? liveSessions.combinedNote()),
    failed: liveSessions.anyFailed() || undefined,
    reset: reset || undefined,
    sessions: liveSessions.summary(),
  });
}
let refreshSequence = 0;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let errorDecoration: vscode.TextEditorDecorationType | undefined;
let currentDiffFiles: FileDiff[] = [];
let probeClient: ProbeClient | undefined;
// Browser live session we started through the VS Code debugger:
// the debug session, the editor breakpoints we added for client
// nodes (removed on stop; the user's own are never touched), and
// the armed node ids whose hits auto-continue after lighting.
let browserDebugSession: vscode.DebugSession | undefined;
let browserArmedBreakpoints: vscode.SourceBreakpoint[] = [];
let browserArmedNodeIds = new Set<string>();
// Armed id -> file+line at arm time, for stale-id resolution.
let browserArmedLocations = new Map<string, { file: string; line: number }>();
// Last lit time per armed node: hot nodes light at most once
// per cooldown window instead of flooding timeline/webview.
const browserHitCooldown = new Map<string, number>();
// For launch-failure diagnosis: when our browser session
// started, whether it ever hit a node, and (Firefox) which
// install kind launched, so an early termination can name
// the likely cause instead of a generic "session ended".
let browserSessionStartedAt = 0;
let browserSessionHit = false;
let browserFirefoxKind: FirefoxInstallKind | undefined;
let browserFirefoxExecutable: string | undefined;
// Attach mode (running instance) vs launch: stop/termination
// notes differ — attach detaches only, browser keeps running.
let browserAttachMode = false;
let browserAttachPort = 6000;
// Stop landed while startDebugging was in flight and the
// session had not surfaced yet: stop it the moment it does.
let browserStopOnStartUntil = 0;
// When the current logpoint set was armed; a terminating old
// session must not sweep a newer set armed after it started.
let browserArmedAt = 0;
let probeSequence = 0;

// Remove exactly these logpoints (ours only, by log-message
// prefix -- a tracked breakpoint whose message the user edited
// is theirs now), then verify against VS Code's eventually
// consistent breakpoint list and retry the still-listed ones
// on a short schedule. Identity matching keeps a newer
// session's fresh logpoints safe from an older cleanup.
// Returns how many were targeted.
function removeLogpointSet(
  targets: readonly vscode.SourceBreakpoint[],
  reason: string,
): number {
  const ours = [...new Set(ourArmedLogpoints(targets))];
  if (!ours.length) return 0;
  vscode.debug.removeBreakpoints(ours);
  // Immediate verify: one synchronous re-remove for the common
  // case where the list has not caught up yet (also the only
  // chance deactivate gets).
  const stillListed = cleanupRetryTargets(
    ours, vscode.debug.breakpoints);
  if (stillListed.length) {
    vscode.debug.removeBreakpoints(stillListed);
  }
  diagLog(
    `logpoint cleanup (${reason}): removed=${ours.length} ` +
    `still-listed=${cleanupRetryTargets(
      ours, vscode.debug.breakpoints).length}`);
  for (const delay of LOGPOINT_CLEANUP_RETRY_MS) {
    const timer = setTimeout(() => {
      const lingering = cleanupRetryTargets(
        ours, vscode.debug.breakpoints);
      if (!lingering.length) return;
      vscode.debug.removeBreakpoints(lingering);
      diagLog(
        `logpoint cleanup retry (${reason}): ` +
        `re-removed=${lingering.length} still-listed=` +
        `${cleanupRetryTargets(ours, vscode.debug.breakpoints).length}`);
      postBreakpoints();
    }, delay);
    timer.unref?.();
  }
  postBreakpoints();
  return ours.length;
}

// Sweep every logpoint of ours currently listed (tracked set
// plus orphans from a reload/reinstall/previous host) and
// clear the armed state. User breakpoints never match the
// prefix, so they are untouched. Returns how many were removed.
function clearArmedLogpoints(reason: string): number {
  const listed = vscode.debug.breakpoints.filter(
    (bp): bp is vscode.SourceBreakpoint =>
      bp instanceof vscode.SourceBreakpoint);
  const removed = removeLogpointSet(
    [...browserArmedBreakpoints, ...listed], reason);
  browserArmedBreakpoints = [];
  browserArmedNodeIds = new Set();
  browserArmedLocations = new Map();
  browserHitCooldown.clear();
  browserArmedAt = 0;
  diagLogpointSummary =
    `logpoints-present=0 armed=0 (cleaned up: ${reason})`;
  postBreakpoints();
  return removed;
}

// Clear armed state only when it still belongs to this set: a
// stale session stopping late must not wipe a newer session's
// armed ids (its logpoints are removed by identity either way).
function clearArmedStateIfCurrent(
  added: readonly vscode.SourceBreakpoint[],
): void {
  if (browserArmedBreakpoints !== added) return;
  browserArmedBreakpoints = [];
  browserArmedNodeIds = new Set();
  browserArmedLocations = new Map();
  browserHitCooldown.clear();
  browserArmedAt = 0;
  diagLogpointSummary = "logpoints-present=0 armed=0 (cleaned up)";
}

// Open mock JSON editors, one per structured input. The document
// object is tracked, not only its uri, so untitled save-as (which
// retargets the same document to a file) keeps syncing.
interface MockEditor {
  nodeId: string;
  inputName: string;
  document: vscode.TextDocument;
  syncTimer: ReturnType<typeof setTimeout> | undefined;
}
const mockEditors = new Map<string, MockEditor>();

// Read workspace source files for indexing. Oversized files are
// skipped and counted; the note travels with the index.
async function readWorkspaceFiles(): Promise<{
  files: SourceFile[]; skipped: string[];
}> {
  const uris = await vscode.workspace.findFiles(
    CONFIG.includeGlob, CONFIG.excludeGlob, CONFIG.maxFiles);
  const files: SourceFile[] = [];
  const skipped: string[] = [];
  for (const uri of uris) {
    const relative = vscode.workspace.asRelativePath(uri);
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > CONFIG.maxFileBytes) {
        skipped.push(relative);
        continue;
      }
    } catch {
      // Stat failed; try reading anyway below.
    }
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      if (bytes.byteLength > CONFIG.maxFileBytes) {
        skipped.push(relative);
        continue;
      }
      files.push({
        path: relative,
        text: Buffer.from(bytes).toString("utf8"),
      });
    } catch {
      skipped.push(relative);
    }
  }
  if (uris.length >= CONFIG.maxFiles) {
    skipped.push(`(file list capped at ${CONFIG.maxFiles})`);
  }
  return { files, skipped };
}

// Send one message to every open graph surface (panel and sidebar).
function post(message: HostMessage): void {
  if (message.type === "error") diagError(message.message);
  void panel?.webview.postMessage(message);
  void sidebarView?.webview.postMessage(message);
}

// --- Diagnostics -------------------------------------------------
// Output channel + ring buffers behind Copy diagnostics: host
// hits posted, webview acks/flash mounts received, errors. One
// pasteable blob beats screenshots when a flash is a dud.
let diagChannel: vscode.OutputChannel | undefined;
let diagHits: DiagnosticHit[] = [];
let diagErrors: string[] = [];
let diagDroppedByCooldown = 0;
let diagIndexRefreshes = 0;
let diagAckLatest = "";
let diagLogpointSummary = "not armed yet this session";
const diagPending = new Map<number, WebviewDiagnostics[]>();
let diagRequestSeq = 0;

function diagRoots(): string[] {
  return [
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "",
    anchoredHomeDir(),
  ].filter(Boolean);
}

function diagLog(line: string): void {
  diagChannel?.appendLine(
    `${new Date().toISOString()} ${sanitizeDiagnosticText(line, diagRoots())}`);
}

function diagError(message: string): void {
  diagErrors = [...diagErrors, message].slice(-20);
  diagLog(`error: ${message}`);
}

// Post one live hit, resolving a stale armed id against the
// current index first (re-index after an edit can change ids;
// the timeline would record it but no card would ever flash).
function postLiveEvent(
  side: LiveSide, rawNodeId: string,
  options: {
    label?: string; values?: Record<string, string>;
    source?: "live" | "debugger";
  } = {},
): string {
  let nodeId = rawNodeId;
  let resolvedFrom: string | undefined;
  if (currentIndex) {
    const resolved = resolveLiveNodeId(currentIndex, rawNodeId);
    nodeId = resolved.nodeId;
    if (resolved.remapped) resolvedFrom = rawNodeId;
    // Still unknown: fall back to the armed breakpoint's
    // file+line, which survives renames.
    if (!currentIndex.nodes.some((node) => node.id === nodeId)) {
      const armedAt = browserArmedLocations.get(rawNodeId);
      const byLocation = armedAt && currentIndex.nodes.find((node) =>
        node.range.file === armedAt.file
        && armedAt.line >= node.range.startLine
        && armedAt.line <= node.range.endLine);
      if (byLocation) {
        resolvedFrom = rawNodeId;
        nodeId = byLocation.id;
      }
    }
  }
  const knownInIndex = !!currentIndex?.nodes
    .some((node) => node.id === nodeId);
  diagHits = [...diagHits, {
    atMillis: Date.now(), side, nodeId, label: options.label,
    resolvedFrom, knownInIndex,
  }].slice(-500);
  diagLog(
    `hit ${side} ${nodeId}${options.label ? ` (${options.label})` : ""}` +
    `${resolvedFrom ? ` remapped-from=${resolvedFrom}` : ""}` +
    `${knownInIndex ? "" : " UNKNOWN-IN-INDEX"}`);
  post({
    type: "liveEvent", nodeId, atMillis: Date.now(),
    values: options.values, source: options.source, side,
    label: options.label,
  });
  return nodeId;
}

// Copy diagnostics: ask every open surface for its report,
// combine with host state, clipboard + Output channel.
async function copyDiagnostics(
  context: vscode.ExtensionContext,
): Promise<void> {
  const requestId = ++diagRequestSeq;
  diagPending.set(requestId, []);
  post({ type: "requestDiagnostics", requestId });
  // Surfaces answer fast; wait a beat to collect both.
  await new Promise((resolve) => setTimeout(resolve, 800));
  const webviews = diagPending.get(requestId) ?? [];
  diagPending.delete(requestId);
  const settings = readSettings(context);
  const summary = liveSessions.summary();
  const armed = (side: LiveSide) => {
    const match = /(\d+(?:\/\d+)?)\s+(?:client node\(s\)|nodes) armed/
      .exec(summary[side].note);
    return match ? match[1] : "unknown";
  };
  const blob = formatDiagnostics({
    extensionVersion: String(
      context.extension.packageJSON.version ?? "unknown"),
    generatedAt: new Date().toISOString(),
    settings: {
      visualDebugger: settings.visualDebugger,
      highlightDurationMs: settings.highlightDurationMs,
      liveBackendSource: settings.liveBackendSource,
      liveFrontendSource: settings.liveFrontendSource,
      liveBrowserKind: settings.liveBrowserKind,
      liveBrowserUrl: settings.liveBrowserUrl,
      liveComposeService: settings.liveComposeService || "(auto)",
      gridOn: settings.gridOn,
      hideFilteredDefault: settings.hideFilteredDefault,
    },
    live: summary,
    armedCounts: { backend: armed("backend"), frontend: armed("frontend") },
    indexNodes: currentIndex?.nodes.length ?? 0,
    indexWires: currentIndex?.wires.length ?? 0,
    indexRefreshes: diagIndexRefreshes,
    clientGroup: currentIndex
      ? clientGroupMapping(currentIndex, browserArmedNodeIds)
      : undefined,
    logpointSummary: diagLogpointSummary,
    hits: diagHits,
    droppedByCooldown: diagDroppedByCooldown,
    errors: diagErrors,
    webviews,
    roots: diagRoots(),
  });
  diagChannel?.appendLine(blob);
  await vscode.env.clipboard.writeText(blob);
  void vscode.window.showInformationMessage(
    "Codecelot Graph diagnostics copied — paste the whole blob. " +
    "It is also in the Codecelot Graph Output channel.");
}

// Current settings: workspace configuration, with the older
// workspaceState grid preference as fallback until it is written
// to configuration from the Settings tab.
function readSettings(context: vscode.ExtensionContext): GraphSettings {
  const config = vscode.workspace.getConfiguration("codecelotGraph");
  const raw: Record<string, unknown> = {};
  for (const key of [
    "visualDebugger", "highlightDurationMs", "gridOn", "hideFilteredDefault", "liveRunSource", "liveBackendSource", "liveFrontendSource",
    "liveComposeFile",
    "liveComposeService", "livePackageScript", "liveCommand",
    "liveAttachUrl", "liveBrowserUrl", "liveBrowserKind",
    "liveBrowserExecutable", "liveBrowserDebugType",
    "liveBrowserWebRoot", "liveBrowserCdpUrl", "liveBrowserAttachPort",
    "liveBrowserAutoLaunch",
    "probeTimeoutMs", "mockDefaultView",
  ]) {
    const inspected = config.inspect(key);
    const value = inspected?.workspaceValue ?? inspected?.globalValue;
    if (value !== undefined) raw[key] = value;
  }
  if (raw.gridOn === undefined) {
    raw.gridOn = context.workspaceState.get<boolean>("gridOn", true);
  }
  return normalizeSettings(raw);
}

// Visual debugger switch, read straight from configuration so
// tracker handlers (which have no extension context) can gate
// on it. Default on: it is the main feature.
function visualDebuggerEnabled(): boolean {
  return vscode.workspace.getConfiguration("codecelotGraph")
    .get<boolean>("visualDebugger", true);
}

// Turning the visual debugger off mid-session: remove armed
// logpoints and end our frontend browser session so nothing
// of ours stays in the user's debugger. Their own sessions
// and breakpoints are never touched.
function disableVisualDebugger(): void {
  // stopSide runs the registered stop (removes its logpoint
  // set); the sweep after it catches in-flight arming and
  // orphans so nothing of ours lingers with the switch off.
  liveSessions.stopSide("frontend");
  clearArmedLogpoints("visual debugger off");
  const session = browserDebugSession;
  browserDebugSession = undefined;
  if (session) void vscode.debug.stopDebugging(session);
  postBreakpoints();
}

// True when the graph is visible somewhere (panel or sidebar).
function graphOpen(): boolean {
  return panel !== undefined || sidebarView !== undefined;
}

// Re-index and push the fresh graph plus saved budgets to the webview.
async function refreshIndex(context: vscode.ExtensionContext): Promise<void> {
  // Sequenced: a slow earlier refresh never overwrites a newer one.
  const sequence = ++refreshSequence;
  const { files, skipped } = await readWorkspaceFiles();
  if (sequence !== refreshSequence) return;
  currentFiles = files;
  currentIndex = indexFiles(currentFiles);
  diagIndexRefreshes += 1;
  diagLog(
    `index refresh #${diagIndexRefreshes}: ${currentIndex.nodes.length} ` +
    `node(s), ${currentIndex.wires.length} wire(s), armed frontend ` +
    `${browserArmedNodeIds.size} (${[...browserArmedNodeIds].filter((id) =>
      currentIndex?.nodes.some((node) => node.id === id)).length} ` +
    "still in index)");
  if (skipped.length > 0) {
    currentIndex.skippedFiles =
      (currentIndex.skippedFiles ?? 0) + skipped.length;
    currentIndex.notes = [
      ...(currentIndex.notes ?? []),
      `Skipped ${skipped.length} file(s) over ` +
      `${CONFIG.maxFileBytes / 1_000_000} MB or unreadable: ` +
      skipped.slice(0, 5).join(", ") +
      (skipped.length > 5 ? ", ..." : ""),
    ];
  }
  const budgets = context.workspaceState.get<Record<string, number>>("budgets", {});
  const layouts = context.workspaceState.get<SavedLayouts>("layouts", {});
  const settings = readSettings(context);
  post({
    type: "index", index: currentIndex, budgets, layouts,
    gridOn: settings.gridOn, settings,
  });
  postBreakpoints();
  postDiagnostics();
  void postScm();
  await refreshDiff();
}

// Run one git command in a folder; never throws. The error code
// travels back so an oversized diff is reported, not silent.
function runGit(cwd: string, args: string[]): Promise<{
  ok: boolean; stdout: string; errorCode?: string;
}> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, maxBuffer: CONFIG.gitMaxBuffer },
      (error, stdout) => resolve({
        ok: !error,
        stdout: stdout ?? "",
        errorCode: (error as NodeJS.ErrnoException | null)?.code,
      }));
  });
}

// Pinned git flags: unquoted UTF-8 paths, stable a/ b/ prefixes,
// and no external diff driver rewriting the format under us.
const GIT_DIFF_ARGS = [
  "-c", "core.quotepath=false",
  "-c", "diff.mnemonicPrefix=false",
  "diff", "--no-ext-diff", "--no-color", "--unified=3",
];

// Read the working tree diff and map it onto the indexed nodes.
// git diff HEAD covers staged and unstaged changes in one pass, so
// counts never double; untracked files are added on top.
async function refreshDiff(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder || !currentIndex) return;
  const root = folder.uri.fsPath;
  const topLevel = await runGit(root, ["rev-parse", "--show-toplevel"]);
  if (!topLevel.ok) {
    currentDiffFiles = [];
    post({
      type: "diff",
      diff: buildDiffState(currentIndex, [], false,
        "Not a git repository. Diff mode needs git history to compare against."),
    });
    return;
  }
  const gitRoot = topLevel.stdout.trim();
  // Paths in git output are relative to the git root; node paths are
  // relative to the workspace folder. Convert, dropping outside files.
  const prefix = path.relative(gitRoot, root).split(path.sep).join("/");
  const toWorkspacePath = (file: string): string | undefined => {
    if (!prefix) return file;
    return file.startsWith(`${prefix}/`) ? file.slice(prefix.length + 1) : undefined;
  };
  const headDiff = await runGit(root, [...GIT_DIFF_ARGS, "HEAD"]);
  let diffs: FileDiff[];
  let diffNote: string | undefined;
  if (headDiff.errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    diffNote =
      "The working tree diff is too large to map fully " +
      `(over ${CONFIG.gitMaxBuffer / (1024 * 1024)} MB of diff text). ` +
      "Showing what could be read; commit or stash part of the " +
      "change to see the rest.";
    diffs = parseUnifiedDiff(headDiff.stdout);
  } else if (headDiff.ok) {
    diffs = parseUnifiedDiff(headDiff.stdout);
  } else {
    // No commits yet: diff against the empty tree in one pass.
    // Staged plus unstaged merged would double-count lines
    // that were staged and then edited again.
    const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    const againstEmpty = await runGit(
      root, [...GIT_DIFF_ARGS, emptyTree]);
    if (againstEmpty.ok
      || againstEmpty.errorCode
        === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      diffs = parseUnifiedDiff(againstEmpty.stdout);
    } else {
      const staged = await runGit(root, [...GIT_DIFF_ARGS, "--cached"]);
      diffs = parseUnifiedDiff(staged.stdout);
    }
  }
  diffs = diffs.flatMap((diff) => {
    const file = toWorkspacePath(diff.file);
    return file ? [{ ...diff, file }] : [];
  });
  // Untracked files: whole file counts as added.
  // --full-name keeps paths relative to the git root even when the
  // workspace folder is a subdirectory; -z keeps odd names intact.
  const untracked = await runGit(root,
    ["-c", "core.quotepath=false", "ls-files", "--others",
     "--exclude-standard", "--full-name", "-z"]);
  if (untracked.ok) {
    const names = untracked.stdout.split("\0").filter(Boolean).slice(0, 200);
    for (const name of names) {
      const file = toWorkspacePath(name);
      if (!file) continue;
      try {
        const bytes = await vscode.workspace.fs.readFile(
          vscode.Uri.joinPath(folder.uri, file));
        const text = Buffer.from(bytes).toString("utf8");
        if (text.includes("\u0000")) continue; // binary
        const lineCount = text === "" ? 0 : text.split("\n").length
          - (text.endsWith("\n") ? 1 : 0);
        diffs.push(untrackedFileDiff(file, lineCount));
      } catch {
        // File vanished between listing and reading; skip it.
      }
    }
  }
  currentDiffFiles = mergeFileDiffs(diffs);
  post({
    type: "diff",
    diff: buildDiffState(currentIndex, currentDiffFiles, true, diffNote),
  });
}

// Open the VS Code diff editor for a node's file, beside the graph.
// Falls back to revealing the node when the git scheme is unavailable
// (untracked file, fork without the git extension, ...).
async function openNodeDiff(nodeId: string): Promise<void> {
  const node = currentIndex?.nodes.find((candidate) => candidate.id === nodeId);
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!node || !folder) return;
  const fileDiff = currentDiffFiles.find((diff) => diff.file === node.range.file);
  if (!fileDiff || fileDiff.untracked) {
    await revealNode(nodeId);
    return;
  }
  const fileUri = vscode.Uri.joinPath(folder.uri, node.range.file);
  const gitUri = fileUri.with({
    scheme: "git",
    query: JSON.stringify({ path: fileUri.fsPath, ref: "HEAD" }),
  });
  try {
    await vscode.commands.executeCommand(
      "vscode.diff", gitUri, fileUri,
      `${node.range.file} (HEAD ↔ working tree)`,
      { viewColumn: codeColumn(), preserveFocus: true });
  } catch {
    await revealNode(nodeId);
  }
}

// Pick the editor column for code: an existing text editor group that
// is not the graph panel's group, else the first column. Code never
// opens inside the graph's own group, so the panel and probe stay put.
function codeColumn(): vscode.ViewColumn {
  const panelColumn = panel?.viewColumn;
  const other = vscode.window.visibleTextEditors.find(
    (editor) => editor.viewColumn !== undefined && editor.viewColumn !== panelColumn);
  if (other?.viewColumn) return other.viewColumn;
  return panelColumn === vscode.ViewColumn.One
    ? vscode.ViewColumn.Two
    : vscode.ViewColumn.One;
}

// Reveal a node's definition in the editor beside the graph.
// Focus stays on the graph so the probe menu is not lost.
async function revealNode(nodeId: string): Promise<vscode.TextEditor | undefined> {
  const node = currentIndex?.nodes.find((candidate) => candidate.id === nodeId);
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!node || !folder) return undefined;
  const uri = vscode.Uri.joinPath(folder.uri, node.range.file);
  const document = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(document, {
    preview: false,
    viewColumn: codeColumn(),
    preserveFocus: true,
  });
  const range = new vscode.Range(
    node.range.startLine - 1, 0, node.range.endLine - 1, 0);
  editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
  editor.selection = new vscode.Selection(range.start, range.start);
  return editor;
}

// Send one mock editor's current text back to the webview.
// Invalid JSON travels with its error; the panel notes it and
// Run probe blocks, same as invalid JSON typed in the panel.
function syncMockEditor(entry: MockEditor): void {
  const check = checkMockJson(entry.document.getText());
  post({
    type: "mockEditorSync",
    nodeId: entry.nodeId,
    inputName: entry.inputName,
    jsonText: entry.document.getText(),
    error: check.valid ? undefined : check.error,
  });
}

// Find the tracked mock editor for a document, if any.
function mockEditorFor(document: vscode.TextDocument): MockEditor | undefined {
  for (const entry of mockEditors.values()) {
    if (entry.document === document
      || entry.document.uri.toString() === document.uri.toString()) {
      entry.document = document; // follow untitled save-as retargeting
      return entry;
    }
  }
  return undefined;
}

// Open one structured mock as preformatted JSON in VS Code's own
// editor, beside the graph, focus in the editor for typing.
// Reopening the same input reveals its document instead of duplicating.
async function openMockEditor(
  nodeId: string, inputName: string, jsonText: string,
): Promise<void> {
  const key = mockEditorKey(nodeId, inputName);
  const existing = mockEditors.get(key);
  if (existing && !existing.document.isClosed) {
    await vscode.window.showTextDocument(existing.document, {
      preview: false,
      viewColumn: codeColumn(),
      preserveFocus: false,
    });
    return;
  }
  const check = checkMockJson(jsonText);
  const document = await vscode.workspace.openTextDocument({
    language: "json",
    content: check.text,
  });
  mockEditors.set(key, { nodeId, inputName, document, syncTimer: undefined });
  await vscode.window.showTextDocument(document, {
    preview: false,
    viewColumn: codeColumn(),
    preserveFocus: false,
  });
}

// Mark error lines in the editor for Debug mode.
async function markErrorLines(nodeId: string): Promise<void> {
  const node = currentIndex?.nodes.find((candidate) => candidate.id === nodeId);
  if (!node) return;
  const editor = await revealNode(nodeId);
  if (!editor || !errorDecoration) return;
  const range = new vscode.Range(
    node.range.startLine - 1, 0, node.range.endLine - 1, 0);
  editor.setDecorations(errorDecoration, [range]);
}

// Build the webview HTML with a strict content security policy.
function panelHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const assetsDir = vscode.Uri.joinPath(extensionUri, "dist", "webview", "assets");
  const assetNames = readdirSync(assetsDir.fsPath);
  const scriptName = assetNames.find((name) => name.endsWith(".js")) ?? "index.js";
  const styleName = assetNames.find((name) => name.endsWith(".css")) ?? "index.css";
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(assetsDir, scriptName));
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(assetsDir, styleName));
  const codiconUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "dist", "codicon.css"));
  const nonce = randomBytes(16).toString("base64");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link href="${codiconUri}" rel="stylesheet">
<link href="${styleUri}" rel="stylesheet">
</head><body><div id="root"></div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body></html>`;
}

// Read a string setting, falling back when the stored value has
// the wrong type (hand-edited settings.json can hold anything).
function stringSetting(
  config: vscode.WorkspaceConfiguration, key: string, fallback: string,
): string {
  const value = config.get<unknown>(key, fallback);
  return typeof value === "string" ? value : fallback;
}

// Read the path-map setting as string-to-string entries only.
function pathMapSetting(
  config: vscode.WorkspaceConfiguration,
): Record<string, string> {
  const value = config.get<unknown>("livePathMap", {});
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const map: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") map[key] = entry;
  }
  return map;
}


// True when a Node inspector already answers at the attach URL
// (a Docker container publishing 9229, usually).
async function inspectorListening(attachUrl: string): Promise<boolean> {
  const target = parseAttachUrl(attachUrl);
  if (!target || target.webSocketUrl) return false;
  try {
    const response = await fetch(`${target.httpBase}/json/list`, {
      signal: AbortSignal.timeout(700),
    });
    if (!response.ok) return false;
    return inspectorListHasTarget(await response.json());
  } catch {
    return false;
  }
}

// True when something already listens on the inspector port, so a
// compose/package run would collide with it.
function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (used: boolean) => {
      socket.destroy();
      resolve(used);
    };
    socket.setTimeout(500, () => done(false));
    socket.on("connect", () => done(true));
    socket.on("error", () => done(false));
  });
}

// Run one external command, capturing output; never throws.
function runExternal(
  file: string, args: string[], cwd: string,
  env?: Record<string, string>,
): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, env, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({
        ok: !error,
        output: `${stdout ?? ""}${stderr ?? ""}`.trim(),
      }));
  });
}

// Docker subprocesses get a sanitized env: snap VS Code HOME
// rewriting and stale DOCKER_* pins make the CLI talk to the
// daemon with a config/API version Docker Desktop rejects
// (500 on _ping, container stuck in Created).
function dockerEnv(): Record<string, string> {
  return dockerSubprocessEnv(process.env, passwdHomeDir());
}

type LiveRunChoice =
  | { kind: "attach" }
  | { kind: "command" }
  | { kind: "package"; script: string }
  | { kind: "compose"; service: string }
  | { kind: "browser" }
  | { kind: "browserAttach" }
  | { kind: "browserCdp" }
  | { kind: "stop"; side: LiveSide }
  | { kind: "configured" };

// Callbacks bound to one side and one start generation.
interface SideCallbacks {
  generation: number;
  onNode: (nodeId: string, values?: Record<string, string>) => void;
  onState: (running: boolean, note: string) => void;
  isCancelled: () => boolean;
  register: (session: LiveSession, choiceKind: string) => void;
}

// Start live from the starting point the user actually wants:
// a compose service run with a temporary inspector override, a
// package.json script, the plain liveCommand, or attach to an
// already-running app. Explicit settings win, then the remembered
// picker choice; otherwise ask, auto-detecting compose first,
// then package scripts, then command, and suggesting Attach when
// an inspector already answers on 9229. Spawn as a silent default
// sent Docker users down a dead end: it ran liveCommand locally
// while their app sat in a container.
async function startLiveChosen(
  context: vscode.ExtensionContext,
  mode: "picker" | "configured",
): Promise<void> {
  if (!currentIndex) return;
  const index = currentIndex;
  const config = vscode.workspace.getConfiguration("codecelotGraph");
  const settings = readSettings(context);
  const callbacksFor = (side: LiveSide): SideCallbacks | undefined => {
    // Starting a side replaces only that side: stop its old
    // session, bump its generation, leave the other running.
    // A second start for the same side while one is in flight
    // is refused (undefined): the in-flight start is never
    // stopped or replaced underneath itself.
    const generation = liveSessions.beginStart(side);
    if (generation === undefined) return undefined;
    const isCancelled = () => !liveSessions.isCurrent(side, generation);
    // A terminal note ends this start: later notes/registers
    // from the same starter (synchronous failure, then the
    // session object registers) must not resurrect running.
    let ended = false;
    return {
      generation,
      isCancelled,
      onNode: (nodeId, values) => {
        if (isCancelled()) return;
        const resolved = postLiveEvent(side, nodeId, { values });
        // The click that caused the handler lights with it.
        for (const action of userActionNodesFor(
          currentIndex ?? index, resolved)) {
          postLiveEvent(side, action.id, { label: "user action" });
        }
      },
      onState: (running, note) => {
        if (isCancelled() || ended) return;
        if (!running) ended = true;
        liveSessions.setNote(side, running, note, generation);
        postLiveState();
      },
      register: (session, choiceKind) => {
        if (isCancelled() || ended) { session.stop(); return; }
        liveSessions.setSession(
          side, session, choiceKind, generation);
      },
    };
  };
  const attachUrl = stringSetting(
    config, "liveAttachUrl", "http://127.0.0.1:9229");
  const command = stringSetting(
    config, "liveCommand", "node src/server.ts");
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ".";

  // Discover starting points in the workspace root.
  const composeSetting = stringSetting(config, "liveComposeFile", "");
  let composeFile = composeSetting || undefined;
  if (!composeFile) {
    try {
      composeFile = findComposeFile(readdirSync(root));
    } catch {
      composeFile = undefined;
    }
  }
  type ClassifiedComposeService = ComposeService & {
    classification: NodeServiceClassification;
  };
  let composeServices: ClassifiedComposeService[] = [];
  if (composeFile) {
    try {
      const composePath = path.join(root, composeFile);
      const composeDir = path.dirname(composePath);
      composeServices = parseComposeServices(
        readFileSync(composePath, "utf8")).map((service) => {
        let dockerfileText: string | undefined;
        if (service.build) {
          const context = service.build.context ?? ".";
          const isRemoteContext = /^(?:https?|git):\/\//.test(context)
            || context.startsWith("git@");
          if (!isRemoteContext) {
            const contextPath = path.resolve(composeDir, context);
            const dockerfile = service.build.dockerfile ?? "Dockerfile";
            const dockerfilePath = path.isAbsolute(dockerfile)
              ? dockerfile : path.resolve(contextPath, dockerfile);
            try {
              dockerfileText = readFileSync(dockerfilePath, "utf8");
            } catch {
              dockerfileText = undefined;
            }
          }
        }
        return {
          ...service,
          classification: classifyComposeService(service, dockerfileText),
        };
      });
    } catch {
      composeServices = [];
    }
  }
  let packageScripts: PackageScript[] = [];
  try {
    packageScripts = detectPackageScripts(
      readFileSync(path.join(root, "package.json"), "utf8"));
  } catch {
    packageScripts = [];
  }

  const runAttach = (cb: SideCallbacks) => {
    cb.register(startLiveAttach({
      attachUrl,
      pathMap: pathMapSetting(config),
      workspaceRoot: root,
    }, index, cb.onNode, cb.onState), "attach");
  };
  const runCommand = (cb: SideCallbacks) => {
    cb.register(
      startLive(command, root, index, cb.onNode, cb.onState), "command");
  };
  const runPackage = async (scriptName: string, cb: SideCallbacks): Promise<void> => {
    // Exact match only: a configured script that does not exist
    // is an error naming it, never a silent substitute script.
    const foundScript = findConfiguredLiveEntry(
      packageScripts, scriptName);
    if ("error" in foundScript) {
      cb.onState(false, packageScripts.length
        ? `Live package mode: script ${foundScript.error} ` +
          "in package.json. Fix codecelotGraph.livePackageScript, " +
          "then Start live again."
        : "Live package mode: no scripts found in package.json. " +
          "Add a dev/start script, or set codecelotGraph.liveRunSource " +
          "to command or compose.");
      return;
    }
    const script = foundScript.entry;
    if (isFlagLikeLiveName(script.name)) {
      cb.onState(false,
        `Live package mode: script name "${script.name}" starts ` +
        "with -, which npm would read as a flag; rename the " +
        "script in package.json, then Start live again.");
      return;
    }
    const existingInspect = parseNodeOptionsInspect(
      process.env.NODE_OPTIONS);
    const inspectPort = existingInspect.enabled
      || existingInspect.inspectPortOnly
      ? existingInspect.port : 9229;
    if (inspectPort > 0 && await portInUse(inspectPort)) {
      cb.onState(false,
        `Live package mode: port ${inspectPort} is already in ` +
        "use, so the inspector cannot bind there. Stop " +
        "whatever holds it, or choose Attach if that is your " +
        "app already running.");
      return;
    }
    if (cb.isCancelled()) return;
    // Script runs exactly as written (watch included); the
    // inspector rides in through NODE_OPTIONS.
    // argv spawn, no shell: the script name is one argument
    // even when it contains shell syntax.
    cb.register(startLive(
      `npm run ${script.name}`, root, index, cb.onNode, cb.onState,
      {
        nodeOptionsInspect: true,
        argv: [
          process.platform === "win32" ? "npm.cmd" : "npm",
          "run", script.name,
        ],
      }), "package");
  };
  const runCompose = async (serviceName: string, cb: SideCallbacks): Promise<void> => {
    if (!composeFile) {
      cb.onState(false,
        "Live Docker mode: no compose file found in the workspace " +
        "root (docker-compose.yml, docker-compose.yaml, compose.yml, " +
        "compose.yaml). Set codecelotGraph.liveComposeFile if yours " +
        "lives elsewhere.");
      return;
    }
    // Exact match only: a configured service that does not
    // exist is an error naming it, never a substitute service.
    const foundService = findConfiguredLiveEntry(
      composeServices, serviceName);
    if ("error" in foundService) {
      cb.onState(false, composeServices.length
        ? `Live Docker mode: service ${foundService.error} ` +
          `in ${composeFile}. Fix ` +
          "codecelotGraph.liveComposeService, then Start live again."
        : `Live Docker mode: no services found in ${composeFile}.`);
      return;
    }
    const service = foundService.entry;
    if (isFlagLikeLiveName(service.name)) {
      cb.onState(false,
        `Live Docker mode: service name "${service.name}" starts ` +
        "with -, which docker compose would read as a flag; " +
        "rename the service in the compose file, then Start live again.");
      return;
    }
    if (service.classification.status === "non-node") {
      cb.onState(false,
        `Live Docker mode: service "${service.name}" in ${composeFile} ` +
        `does not look node-based (${service.classification.reason}), ` +
        "so an inspector override would not light anything. " +
        "Pick a Node service, or use package/command/attach instead.");
      return;
    }
    const nodeWarning = service.classification.warning;
    // Convenience: the container is already running with the
    // inspector published (previous live run, or the user
    // started it themselves). Attach instead of failing on the
    // port collision; Stop detaches only, container keeps
    // running — we did not start it, we do not stop it.
    if (await inspectorListening("http://127.0.0.1:9229")) {
      if (cb.isCancelled()) return;
      const attachSession = startLiveAttach({
        attachUrl: "http://127.0.0.1:9229",
        pathMap: pathMapSetting(config),
        workspaceRoot: root,
      }, index, cb.onNode, (running, note) => {
        const sessionNote = /nodes armed|is hot|resolved outside/.test(note);
        cb.onState(running, running && !sessionNote
          ? `Live Docker: service "${service.name}" already ` +
            "running with the inspector on 9229, attached. " +
            "Stop live detaches only; the container keeps running."
          : note);
      });
      cb.register({
        stop: () => {
          attachSession.stop();
          cb.onState(false,
            `Live Docker: detached from already-running service ` +
            `"${service.name}"; the container keeps running.`);
        },
      }, "compose");
      return;
    }
    if (await portInUse(9229)) {
      cb.onState(false,
        "Live Docker mode: port 9229 is already in use on this " +
        "machine, so the container cannot publish it. Stop whatever " +
        "holds it, or choose Attach if that is your app already " +
        "running with the inspector.");
      return;
    }
    if (cb.isCancelled()) return;
    const version = await runExternal(
      "docker", ["compose", "version"], root, dockerEnv());
    if (cb.isCancelled()) return;
    if (!version.ok) {
      cb.onState(false,
        "Live Docker mode: docker compose is not available " +
        `(${redactSecrets(version.output.split("\n")[0] || "docker not found")}). ` +
        "Install/start Docker, or use package/command/attach instead.");
      return;
    }
    // Daemon preflight: a wedged Docker Desktop answers _ping
    // with a 500 and compose up leaves the container Created,
    // serving nothing, while the frontend attaches to a dead
    // app. Fail here, plainly, before either side misleads.
    let daemon = await runExternal(
      "docker", ["version", "--format", "{{.Server.Version}}"],
      root, dockerEnv());
    if (!daemon.ok && isDockerDaemonFailure(daemon.output)
      && !cb.isCancelled()) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      daemon = await runExternal(
        "docker", ["version", "--format", "{{.Server.Version}}"],
        root, dockerEnv());
    }
    if (cb.isCancelled()) return;
    if (!daemon.ok) {
      cb.onState(false, isDockerDaemonFailure(daemon.output)
        ? `Live Docker mode: ${dockerDaemonGuidance(redactSecrets(daemon.output))}`
        : "Live Docker mode: docker daemon did not answer " +
          `(${redactSecrets(daemon.output.split("\n")[0] || "no output")}). ` +
          "Start Docker, then Start live again.");
      return;
    }
    // Temporary override in extension storage; the user's compose
    // file is never modified.
    const storageDir = context.globalStorageUri.fsPath;
    mkdirSync(storageDir, { recursive: true });
    const overridePath = path.join(
      storageDir, "codecelot-live-override.yml");
    writeFileSync(overridePath, composeOverrideYaml(service));
    const composeArgs = [
      "compose", "-f", composeFile, "-f", overridePath,
    ];
    cb.onState(true,
      `Live Docker: starting service "${service.name}" from ` +
      `${composeFile} with a temporary inspector override...` +
      (nodeWarning ? ` ${nodeWarning}` : ""));
    let serviceStopRequested = false;
    const stopService = () => {
      if (serviceStopRequested) return;
      serviceStopRequested = true;
      void runExternal(
        "docker", [...composeArgs, "stop", service.name], root,
        dockerEnv());
    };
    const up = await runExternal(
      "docker", [...composeArgs, "up", "-d", service.name], root,
      dockerEnv());
    if (cb.isCancelled()) {
      // Stop/reset landed while compose was starting. Do not
      // attach or resurrect state; stop what the runner started.
      if (up.ok) stopService();
      return;
    }
    if (!up.ok) {
      // Best effort: clear a container left in Created state so
      // its ports are not held by a service that never ran.
      void runExternal(
        "docker", [...composeArgs, "stop", service.name], root,
        dockerEnv());
      cb.onState(false, isDockerDaemonFailure(up.output)
        ? `Live Docker: docker compose up failed for ` +
          `"${service.name}": ${dockerDaemonGuidance(redactSecrets(up.output))}`
        : `Live Docker: docker compose up failed for "${service.name}": ` +
          `${redactSecrets(up.output.split("\n").slice(0, 5).join(" | "))}`);
      return;
    }
    // Wait for the inspector, then attach like attach mode.
    const deadline = Date.now() + 30000;
    let listening = false;
    while (!cb.isCancelled() && Date.now() < deadline) {
      if (await inspectorListening("http://127.0.0.1:9229")) {
        listening = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
    if (cb.isCancelled()) {
      stopService();
      return;
    }
    if (!listening) {
      stopService();
      cb.onState(false,
        `Live Docker: service "${service.name}" started but no ` +
        "inspector answered on 127.0.0.1:9229 within 30s. " +
        (nodeWarning
          ? "The service may not run Node, so NODE_OPTIONS had " +
            "nothing to act on. "
          : "") +
        "Check the container logs (docker compose logs " +
        `${service.name}); the service was stopped again.`);
      return;
    }
    const attachSession = startLiveAttach({
      attachUrl: "http://127.0.0.1:9229",
      pathMap: pathMapSetting(config),
      workspaceRoot: root,
    }, index, cb.onNode, (running, note) => {
      if (!running) stopService();
      // Armed-count and hot-node notes from the session pass
      // through; only the plain connected note gets the Docker
      // framing, so silent no-light stays diagnosable.
      const sessionNote = /nodes armed|is hot|resolved outside/.test(note);
      cb.onState(running, running && !sessionNote
        ? `Live Docker: attached to "${service.name}" with the ` +
          "temporary inspector override. Stop live detaches and " +
          "stops the service." +
          (nodeWarning ? ` ${nodeWarning}` : "")
        : note);
    });
    cb.register({
      stop: () => {
        attachSession.stop();
        stopService();
        cb.onState(false,
          `Live Docker: detached and stopped service "${service.name}". ` +
          "Your compose file was not modified; docker compose up " +
          "restores the plain service.");
      },
    }, "compose");
  };

  // Frontend live, preferred path: VS Code's own debugger
  // (js-debug chrome launch) owns source maps, stepping, and
  // variables; we arm editor breakpoints at client node bodies,
  // the tracker lights hits and auto-continues, and Stop removes
  // exactly the breakpoints we added. Complement, not duplicate.
  const browserUrl = stringSetting(
    config, "liveBrowserUrl", "http://localhost:3000");
  const detectBrowserWebRoot = (): string | undefined => {
    const configured = stringSetting(config, "liveBrowserWebRoot", "");
    if (configured) return configured.replace(/^\/+|\/+$/g, "");
    const candidates: WebRootCandidate[] = [];
    const listing = (dir: string): string[] => {
      try {
        return readdirSync(path.join(root, dir));
      } catch {
        return [];
      }
    };
    candidates.push({ dir: "", files: listing("") });
    for (const name of listing("")) {
      if (["node_modules", ".git", "dist", "build"].includes(name)) {
        continue;
      }
      const files = listing(name);
      if (files.length) candidates.push({ dir: name, files });
    }
    return detectWebRoot(candidates);
  };
  const browserWebRoot = detectBrowserWebRoot();
  // Source-map preflight, cached per app URL: a production
  // bundle without maps cannot bind client breakpoints, and the
  // user should hear that (with the fix) before wondering why
  // nothing lights. Still starts either way.
  const preflightCache = new Map<string, Promise<FrontendPreflight>>();
  const frontendPreflight = (): Promise<FrontendPreflight> => {
    const cached = preflightCache.get(browserUrl);
    if (cached) return cached;
    const run = (async (): Promise<FrontendPreflight> => {
      const fetchText = async (url: string): Promise<string> => {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(3000),
        });
        if (!response.ok) throw new Error(String(response.status));
        return response.text();
      };
      const html = await fetchText(browserUrl);
      const bundle = pickMainBundle(
        frontendScriptUrls(html, browserUrl));
      if (!bundle) return assessSourceMaps(html, browserUrl);
      // Stream the bundle keeping only the tail, where the
      // sourceMappingURL comment lives.
      const response = await fetch(bundle, {
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok || !response.body) {
        return assessSourceMaps(html, browserUrl);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let tail = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        tail = (tail + decoder.decode(value, { stream: true }))
          .slice(-8192);
      }
      return assessSourceMaps(html, browserUrl, tail);
    })().catch((): FrontendPreflight => ({ status: "unknown" }));
    preflightCache.set(browserUrl, run);
    return run;
  };
  // mode "launch" opens a controlled browser window; mode
  // "attach" connects to the browser instance already running
  // (Firefox single-instance/snap users keep their window).
  // Arming, tracker lighting, timeline, and auto-continue are
  // shared; attach Stop detaches only.
  const runBrowser = async (
    cb: SideCallbacks, mode: "launch" | "attach" = "launch",
  ): Promise<void> => {
    const validatedUrl = validateBrowserUrl(browserUrl);
    if ("error" in validatedUrl) {
      cb.onState(false,
        `Live browser: ${validatedUrl.error}. Set ` +
        "codecelotGraph.liveBrowserUrl to your app's http(s) " +
        "URL, for example http://localhost:3000. Nothing was " +
        "launched; the backend side is unaffected.");
      return;
    }
    if (!visualDebuggerEnabled()) {
      cb.onState(false,
        "Live browser: the visual debugger is off " +
        "(Settings → Live run → Visual debugger), so no " +
        "logpoints were armed and no browser session was " +
        "started. The backend side is unaffected; graph, " +
        "probe, and diff still work.");
      return;
    }
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      cb.onState(false, "Live browser: no workspace folder is open.");
      return;
    }
    const webRoot = browserWebRoot ?? "";
    const armable = clientArmableNodes(index, webRoot);
    if (!armable.length) {
      cb.onState(false,
        "Live browser: no client functions found" +
        (webRoot ? ` under ${webRoot}/` : "") +
        ". Set codecelotGraph.liveBrowserWebRoot to the folder " +
        "your dev server serves from (the one holding index.html).");
      return;
    }
    const browserKind = settings.liveBrowserKind;
    const browserLabel = BROWSER_KIND_LABELS[browserKind];
    const attachPort = resolveBrowserAttachPort(
      browserKind, settings.liveBrowserAttachPort);
    let autoLaunched = false;
    let firefoxDiagnostic: string | undefined;
    if (mode === "attach") {
      // Preflight: nothing listening normally means the
      // one-time browser setup has not happened. With
      // auto-launch on (default) the extension starts the
      // browser with its debugger server flag itself and
      // waits for the port; the user never needs a terminal.
      // Off means pure attach and the exact manual steps.
      let listening = await portInUse(attachPort);
      if (cb.isCancelled()) return;
      if (!listening && settings.liveBrowserAutoLaunch) {
        const configured = settings.liveBrowserExecutable?.trim();
        const detectedFirefox = browserKind === "firefox"
          ? detectFirefox(configured) : undefined;
        const executable = browserKind === "firefox"
          ? detectedFirefox?.path
          : configured || undefined;
        const userDataDir = browserKind === "firefox" ? undefined
          : path.join(context.globalStorageUri.fsPath,
            `browser-profile-${browserKind}`);
        if (userDataDir) {
          try {
            mkdirSync(userDataDir, { recursive: true });
          } catch { /* browser will report if it cannot use it */ }
        }
        // Firefox: dedicated dev profile with --new-instance
        // (-no-remote was removed in Firefox 131), so it opens
        // as a second window beside the user's normal Firefox.
        // Confined installs (snap/flatpak) use a profile
        // registered in profiles.ini and launched by name
        // (-P): no absolute --profile path crosses snap path
        // translation. Registration edits profiles.ini
        // directly because -CreateProfile silently does
        // nothing while Firefox runs; if registration fails
        // we stop loud instead of launching an unregistered
        // path into the locked default profile. Native uses
        // a profile folder. URL/port come from Settings;
        // debugger prefs are per-profile, seeded without
        // clobbering.
        let profileDir: string | undefined;
        let profileName: string | undefined;
        if (browserKind === "firefox") {
          const kind = detectedFirefox?.kind;
          if (kind === "snap" || kind === "flatpak") {
            const iniPath = firefoxProfilesIniPath({
              kind, homeDir: anchoredHomeDir(),
            });
            firefoxDiagnostic = firefoxPathDiagnostic({
              profilesIniPath: iniPath,
              envHome: homedir(), passwdHome: passwdHomeDir(),
              executable: detectedFirefox?.path, kind,
            });
            const registered = registerFirefoxDevProfile(iniPath);
            if ("error" in registered) {
              cb.onState(false,
                "Live browser attach: could not register the " +
                "Firefox dev profile: " + registered.error +
                ". Nothing was armed; the backend side is " +
                `unaffected. ${firefoxDiagnostic}`);
              return;
            }
            firefoxDiagnostic = firefoxPathDiagnostic({
              profilesIniPath: iniPath,
              profileDir: registered.profileDir,
              envHome: homedir(), passwdHome: passwdHomeDir(),
              executable: detectedFirefox?.path, kind,
            });
            profileDir = registered.profileDir;
            profileName = FIREFOX_DEV_PROFILE_NAME;
          } else {
            firefoxDiagnostic = firefoxPathDiagnostic({
              envHome: homedir(), passwdHome: passwdHomeDir(),
              executable: detectedFirefox?.path, kind,
            });
            profileDir = firefoxDevProfileDir({
              kind,
              globalStorageDir: context.globalStorageUri.fsPath,
              homeDir: anchoredHomeDir(),
            });
          }
          if (profileDir) {
            await repairFirefoxDevProfile(profileDir);
            if (cb.isCancelled()) return;
            // The old unregistered snap dev-profile folder can
            // hold the same stale lock; clear it too so no
            // fallback path trips over it.
            if (kind === "snap" || kind === "flatpak") {
              const legacyDir = firefoxDevProfileDir({
                kind,
                globalStorageDir: context.globalStorageUri.fsPath,
                homeDir: anchoredHomeDir(),
              });
              if (legacyDir !== profileDir) {
                await repairFirefoxDevProfile(legacyDir);
                if (cb.isCancelled()) return;
              }
            }
            const seedError = seedFirefoxDevPrefs(profileDir);
            if (seedError) {
              cb.onState(false,
                "Live browser attach: could not prepare the " +
                `Firefox dev profile at ${profileDir}: ` +
                `${seedError}. Check that folder is writable ` +
                "(snap Firefox profiles live under " +
                "~/snap/firefox/common/.mozilla/firefox/), " +
                "then Start live again. Nothing was armed; " +
                "the backend side is unaffected.");
              return;
            }
          }
        }
        const launch = buildBrowserAutoLaunchCommand({
          kind: browserKind, url: browserUrl, port: attachPort,
          executable, userDataDir,
          profileDir: profileName ? undefined : profileDir,
          profileName,
        });
        cb.onState(true,
          `Live browser attach: no debugger server on ` +
          `127.0.0.1:${attachPort}, launching ${browserLabel} ` +
          "with its debugger flag and waiting for the port…");
        let spawnError: string | undefined;
        let stderrTail = "";
        try {
          const child = spawn(launch.command, launch.args, {
            detached: true, stdio: ["ignore", "ignore", "pipe"],
          });
          child.stderr?.on("data", (chunk: Buffer) => {
            stderrTail = (stderrTail + chunk.toString())
              .slice(-2000);
          });
          child.on("error", (error) => {
            spawnError = error.message;
          });
          child.unref();
        } catch (error) {
          spawnError = error instanceof Error
            ? error.message : String(error);
        }
        listening = !spawnError && await waitForPortListening({
          check: () => portInUse(attachPort),
          timeoutMs: 15_000,
          isCancelled: () => cb.isCancelled() || !!spawnError,
        });
        if (cb.isCancelled()) return;
        if (!listening) {
          cb.onState(false, browserAutoLaunchFailureGuidance({
            kind: browserKind, port: attachPort, url: browserUrl,
            executable: launch.command, spawnError, stderrTail,
            diagnostic: firefoxDiagnostic,
          }));
          return;
        }
        autoLaunched = true;
      } else if (!listening) {
        cb.onState(false, browserAttachFailureGuidance({
          kind: browserKind, port: attachPort, url: browserUrl,
        }));
        return;
      }
    }
    // Arm logpoints at node bodies. Our own leftover logpoints
    // (pending removal after a restart, or orphaned by a reload
    // / reinstall) are replaced fresh; the user's own
    // breakpoint stays theirs and that node is not armed.
    // Counting skipped locations as armed once gave "76 armed,
    // 0 logpoints added" and zero frontend hits.
    if (cb.isCancelled()) return;
    const existingBps = vscode.debug.breakpoints
      .filter((bp): bp is vscode.SourceBreakpoint =>
        bp instanceof vscode.SourceBreakpoint);
    const targets = armable.map((node) => {
      const uri = vscode.Uri.joinPath(folder.uri, node.range.file);
      const line = (node.range.bodyStartLine
        ?? node.range.startLine) - 1;
      return {
        node, uri, line,
        locationKey: `${uri.toString()}:${line}`,
      };
    });
    const plan = planArming(targets, existingBps.map((bp) => ({
      locationKey: `${bp.location.uri.toString()}:` +
        `${bp.location.range.start.line}`,
      logMessage: bp.logMessage,
    })));
    const replaceKeys = new Set(
      plan.replace.map((target) => target.locationKey));
    const staleOurs = existingBps.filter((bp) =>
      isArmedLogMessage(bp.logMessage)
      && replaceKeys.has(
        `${bp.location.uri.toString()}:` +
        `${bp.location.range.start.line}`));
    if (staleOurs.length) {
      removeLogpointSet(staleOurs, "replaced on re-arm");
    }
    const added: vscode.SourceBreakpoint[] = [];
    const armedIds = new Set<string>();
    browserArmedLocations = new Map();
    for (const target of [...plan.add, ...plan.replace]) {
      armedIds.add(target.node.id);
      browserArmedLocations.set(target.node.id, {
        file: target.node.range.file, line: target.line + 1,
      });
      // Logpoint, not a pausing breakpoint: hits light the
      // graph through the tracker output event without ever
      // stopping the page or yanking the editor/view. They
      // still appear in the Breakpoints list while live;
      // Stop removes exactly these.
      added.push(new vscode.SourceBreakpoint(
        new vscode.Location(
          target.uri, new vscode.Position(target.line, 0)),
        true, undefined, undefined, armedLogMessage(target.node.id)));
    }
    browserArmedBreakpoints = added;
    browserArmedNodeIds = armedIds;
    browserArmedAt = Date.now();
    vscode.debug.addBreakpoints(added);
    postBreakpoints();
    // Verify what actually landed; armed means logpoints present.
    const present = vscode.debug.breakpoints.filter((bp) =>
      bp instanceof vscode.SourceBreakpoint
      && isArmedLogMessage(bp.logMessage)
      && armedIds.has(
        parseArmedLogOutput({
          type: "event", event: "output",
          body: { output: bp.logMessage },
        }) ?? "")).length;
    diagLogpointSummary =
      `armable=${armable.length} added=${plan.add.length} ` +
      `replaced-ours=${plan.replace.length} ` +
      `skipped-user-breakpoint=${plan.skippedUser.length} ` +
      `logpoints-present=${present} armed=${armedIds.size}`;
    diagLog(`frontend arming: ${diagLogpointSummary}`);
    if (browserKind === "firefox"
      && !vscode.extensions.getExtension(
        "firefox-devtools.vscode-firefox-debug")) {
      cb.onState(false,
        "Live browser: Firefox live needs the Debugger for " +
        "Firefox extension (firefox-devtools.vscode-firefox-debug), " +
        "which is not installed. Install it from the Extensions " +
        "view, or pick a Chromium-family browser in Settings " +
        "→ Live run → Frontend browser. The backend side is " +
        "unaffected.");
      removeLogpointSet(added, "frontend start cleanup");
      clearArmedStateIfCurrent(added);
      return;
    }
    const debugType = stringSetting(
      config, "liveBrowserDebugType", "chrome");
    // Firefox: detect the install (native beats snap/flatpak)
    // and give the adapter a temporary-profile directory the
    // install can actually read. Snap confinement blocks
    // /tmp and hidden home folders, which stops the Firefox
    // debugger server (port 6000) from ever starting.
    let firefoxTmp: string | undefined;
    browserFirefoxKind = undefined;
    browserFirefoxExecutable = undefined;
    browserAttachMode = mode === "attach";
    browserAttachPort = attachPort;
    if (browserKind === "firefox" && mode === "launch") {
      const configured = settings.liveBrowserExecutable?.trim();
      const detected = detectFirefox(configured);
      browserFirefoxKind = detected?.kind;
      browserFirefoxExecutable = detected?.path;
      firefoxTmp = firefoxTmpDir({
        kind: detected?.kind,
        globalStorageDir: context.globalStorageUri.fsPath,
        homeDir: anchoredHomeDir(),
      });
      try {
        mkdirSync(firefoxTmp, { recursive: true });
      } catch { /* adapter will report if it cannot use it */ }
    }
    const debugConfig = mode === "attach"
      ? buildBrowserAttachConfig({
        url: browserUrl,
        webRoot: webRoot ? path.join(root, webRoot) : root,
        debugType,
        kind: browserKind,
        attachPort: settings.liveBrowserAttachPort,
      })
      : buildBrowserDebugConfig({
        url: browserUrl,
        webRoot: webRoot ? path.join(root, webRoot) : root,
        debugType,
        kind: browserKind,
        executable: browserKind === "firefox"
          ? browserFirefoxExecutable
          : settings.liveBrowserExecutable,
        tmpDir: firefoxTmp,
      });
    const preflight = await frontendPreflight();
    if (cb.isCancelled()) {
      removeLogpointSet(added, "frontend start cleanup");
      clearArmedStateIfCurrent(added);
      return;
    }
    cb.onState(true,
      (mode === "attach"
        ? `Live browser: ${autoLaunched
          ? `launched ${browserLabel} with its debugger server, ` +
            "attaching to it"
          : `attaching to the running ${browserLabel} instance`} ` +
          `on 127.0.0.1:${attachPort} for ${browserUrl} ` +
          `through the VS Code debugger (${debugConfig.type}), `
        : `Live browser: launching ${browserLabel} on ${browserUrl} ` +
          `through the VS Code debugger (${debugConfig.type}), `) +
      `${armedIds.size} client node(s) ` +
      "armed" + (webRoot ? ` under ${webRoot}/` : "") +
      ` (${added.length} logpoint(s) placed` +
      (plan.skippedUser.length
        ? `, ${plan.skippedUser.length} skipped: your own ` +
          "breakpoint is there"
        : "") +
      `). The ${added.length} temporary logpoint(s) we added ` +
      "show in VS Code's Breakpoints list while live and are " +
      "removed on Stop; your own breakpoints are untouched " +
      "and still pause normally. Click around the app; hit " +
      "nodes light and the page keeps running. " +
      (mode === "attach"
        ? "Stop live detaches only; the browser keeps running" +
          (autoLaunched
            ? " (we launched it; quit it when you are done, " +
              "the debugger server is local-only while it runs)"
            : "") +
          " and the breakpoints we added are removed."
        : "Stop live ends the session and removes " +
          "the breakpoints we added.") +
      (preflight.warning ? ` ${preflight.warning}` : "") +
      (autoLaunched && firefoxDiagnostic
        ? ` ${firefoxDiagnostic}` : ""));
    browserSessionStartedAt = Date.now();
    browserSessionHit = false;
    const started = await vscode.debug.startDebugging(
      folder, debugConfig as unknown as vscode.DebugConfiguration);
    if (cb.isCancelled()) {
      // Stop landed while the debugger was starting: the
      // session that just started is ours to stop, not a
      // running browser left behind with no owner.
      removeLogpointSet(added, "frontend start cleanup");
      clearArmedStateIfCurrent(added);
      const session = browserDebugSession;
      browserDebugSession = undefined;
      if (started && session) {
        void vscode.debug.stopDebugging(session);
      } else if (started) {
        browserStopOnStartUntil = Date.now() + 10_000;
      }
      return;
    }
    if (!started) {
      removeLogpointSet(added, "frontend start cleanup");
      clearArmedStateIfCurrent(added);
      cb.onState(false, mode === "attach"
        ? browserAttachFailureGuidance({
          kind: browserKind, port: attachPort, url: browserUrl,
        })
        : browserKind === "firefox"
        ? firefoxLaunchFailureGuidance({
          executable: browserFirefoxExecutable,
          kind: browserFirefoxKind,
        })
        : `Live browser: VS Code could not start a "${debugConfig.type}" ` +
          `debug session for ${browserLabel}. This editor may not ` +
          "provide that debug type (forks sometimes use pwa-chrome: " +
          "set codecelotGraph.liveBrowserDebugType), or the browser " +
          "is not installed (set Frontend browser executable in " +
          "Settings). Browser CDP attach (Chromium only) works " +
          "without the debugger: start a Chromium browser with " +
          "--remote-debugging-port=9222 and pick it instead.");
      return;
    }
    const ownSession = browserDebugSession;
    cb.register({
      stop: () => {
        const removed = removeLogpointSet(added, "frontend stop");
        clearArmedStateIfCurrent(added);
        // A stale stop (refused late register) must not end a
        // newer session: only stop the tracked session when it
        // is this start's own (or had not surfaced at register
        // time and no newer set has been armed since).
        const session = ownSession
          ? (browserDebugSession === ownSession
            ? ownSession : undefined)
          : (browserArmedAt > browserSessionStartedAt
            ? undefined : browserDebugSession);
        if (session) {
          browserDebugSession = undefined;
          void vscode.debug.stopDebugging(session);
        }
        cb.onState(false, mode === "attach"
          ? "Live browser detached. The browser keeps running" +
            (autoLaunched
              ? " (we launched it; quit it when you are done)"
              : "") +
            `; the ${removed} temporary logpoint(s) we added ` +
            "were removed and your own breakpoints are untouched."
          : `Live browser stopped. Session ended and the ` +
            `${removed} temporary logpoint(s) we added were ` +
            "removed; your own breakpoints are untouched.");
      },
    }, mode === "attach" ? "browserAttach" : "browser");
  };
  const runBrowserCdp = async (cb: SideCallbacks): Promise<void> => {
    const validatedUrl = validateBrowserUrl(browserUrl);
    if ("error" in validatedUrl) {
      cb.onState(false,
        `Live browser CDP: ${validatedUrl.error}. Set ` +
        "codecelotGraph.liveBrowserUrl to your app's http(s) URL.");
      return;
    }
    const preflight = await frontendPreflight();
    if (cb.isCancelled()) return;
    let warned = false;
    cb.register(startLiveBrowserAttach({
      cdpUrl: stringSetting(
        config, "liveBrowserCdpUrl", "http://127.0.0.1:9222"),
      appUrl: browserUrl,
      webRoot: browserWebRoot ?? "",
      workspaceRoot: root,
    }, index, cb.onNode, (running, note) => {
      const suffix = running && !warned && preflight.warning
        ? ` ${preflight.warning}` : "";
      if (suffix) warned = true;
      cb.onState(running, note + suffix);
    }), "browserCdp");
  };
  // Configured sides start backend first: when the backend
  // fails (dead daemon, bad service), launching the browser
  // anyway attaches logpoints to an app that serves nothing
  // and looks like a frontend bug. The picker can still start
  // the frontend alone on purpose.
  const runConfiguredChoices = async (
    choices: LiveRunChoice[],
  ): Promise<void> => {
    const backend = choices.filter(
      (entry) => liveSideForChoice(entry.kind) === "backend");
    const frontend = choices.filter(
      (entry) => liveSideForChoice(entry.kind) === "frontend");
    for (const entry of backend) await runChoice(entry);
    if (backend.length && frontend.length
      && liveSessions.summary().backend.failed) {
      liveSessions.setNote("frontend", false,
        "Live frontend not started: the backend failed to " +
        "start, so the app would serve nothing. Fix the " +
        "backend error above, then Start live again (the " +
        "picker can start the frontend alone).");
      postLiveState();
      return;
    }
    for (const entry of frontend) await runChoice(entry);
  };
  const runChoice = async (choice: LiveRunChoice): Promise<void> => {
    if (choice.kind === "configured") {
      const choices = configuredChoices();
      await runConfiguredChoices(choices);
      return;
    }
    if (choice.kind === "stop") {
      const error = liveSessions.stopSide(choice.side);
      if (choice.side === "frontend") {
        clearArmedLogpoints("picker stop");
      }
      liveSessions.setNote(choice.side, false,
        `Live ${choice.side} stopped.` +
        (error ? ` Stopping reported: ${error}` : ""));
      postLiveState();
      return;
    }
    const side = liveSideForChoice(choice.kind);
    const cb = callbacksFor(side);
    if (!cb) {
      postLiveState(
        `Live ${side} is already starting; wait for it to ` +
        "settle, or Stop live first.");
      return;
    }
    try {
      switch (choice.kind) {
        case "attach": runAttach(cb); break;
        case "command": runCommand(cb); break;
        case "package": await runPackage(choice.script, cb); break;
        case "compose": await runCompose(choice.service, cb); break;
        case "browser": await runBrowser(cb); break;
        case "browserAttach": await runBrowser(cb, "attach"); break;
        case "browserCdp": await runBrowserCdp(cb); break;
      }
    } finally {
      liveSessions.endStart(side, cb.generation);
    }
  };

  // Configured sides from Settings: Start live starts every
  // configured side together. Backend "auto" resolves from the
  // remembered choice / detected starting points.
  const configuredChoices = (): LiveRunChoice[] => {
    const choices: LiveRunChoice[] = [];
    const backend = settings.liveBackendSource;
    if (backend === "attach") choices.push({ kind: "attach" });
    else if (backend === "command") choices.push({ kind: "command" });
    else if (backend === "compose") {
      const name = settings.liveComposeService
        || composeServices.find(
          (s) => s.classification.status === "node")?.name
        || composeServices[0]?.name;
      if (name) choices.push({ kind: "compose", service: name });
    } else if (backend === "package") {
      const name = settings.livePackageScript || packageScripts[0]?.name;
      if (name) choices.push({ kind: "package", script: name });
    } else if (backend === "auto"
      && settings.liveFrontendSource !== "off") {
      const remembered = context.workspaceState.get<LiveRunChoice>(
        "liveRunChoice");
      if (remembered && remembered.kind !== "stop"
        && liveSideForChoice(remembered.kind) === "backend") {
        choices.push(remembered);
      } else if (composeServices.length) {
        const service = composeServices.find(
          (s) => s.classification.status === "node")
          ?? composeServices[0];
        choices.push({ kind: "compose", service: service.name });
      } else if (packageScripts.length) {
        choices.push({ kind: "package", script: packageScripts[0].name });
      } else choices.push({ kind: "command" });
    }
    if (settings.liveFrontendSource === "browser") {
      choices.push({ kind: "browser" });
    } else if (settings.liveFrontendSource === "browserAttach") {
      choices.push({ kind: "browserAttach" });
    } else if (settings.liveFrontendSource === "browserCdp") {
      choices.push({ kind: "browserCdp" });
    }
    return choices;
  };
  if (mode === "configured") {
    const choices = configuredChoices();
    if (choices.length) {
      await runConfiguredChoices(choices);
      return;
    }
    // Nothing configured explicitly: fall through to the picker.
  }

  // Start live always offers the picker. Explicit settings and
  // the remembered choice only preselect/order the first item;
  // they never force it. That matters after a failure: the user
  // can immediately try another starting point instead of being
  // trapped by the last choice or an error state.
  const inspected = config.inspect<string>("liveMode");
  const explicitMode = inspected?.workspaceValue ?? inspected?.globalValue;
  const runSource = stringSetting(config, "liveRunSource", "auto");
  let preferred: LiveRunChoice | undefined;
  let preferredWhy = "last used";
  if (explicitMode === "attach" || explicitMode === "spawn") {
    preferred = explicitMode === "attach"
      ? { kind: "attach" } : { kind: "command" };
    preferredWhy = "configured liveMode";
  } else if (runSource === "compose") {
    const serviceName = stringSetting(config, "liveComposeService", "");
    // A configured name that does not exist preselects
    // nothing; the picker still lists every service, and the
    // configured run reports the missing name plainly.
    const service = serviceName
      ? composeServices.find((s) => s.name === serviceName)
      : composeServices.find((s) => s.classification.status === "node")
        ?? composeServices.find(
          (s) => s.classification.status === "unknown")
        ?? composeServices[0];
    if (service) preferred = { kind: "compose", service: service.name };
    preferredWhy = "configured liveRunSource";
  } else if (runSource === "package") {
    const scriptName = stringSetting(config, "livePackageScript", "");
    const script = scriptName
      ? packageScripts.find((s) => s.name === scriptName)
      : packageScripts[0];
    if (script) preferred = { kind: "package", script: script.name };
    preferredWhy = "configured liveRunSource";
  } else if (runSource === "command") {
    preferred = { kind: "command" };
    preferredWhy = "configured liveRunSource";
  } else if (runSource === "browser") {
    preferred = { kind: "browser" };
    preferredWhy = "configured liveRunSource";
  }
  if (!preferred) {
    const remembered = context.workspaceState.get<LiveRunChoice>(
      "liveRunChoice");
    if (remembered && (remembered.kind !== "compose"
      || composeServices.some((s) => s.name === remembered.service))
      && (remembered.kind !== "package"
        || packageScripts.some((s) => s.name === remembered.script))) {
      preferred = remembered;
    } else {
      const rememberedMode = context.workspaceState.get<string>(
        "liveModeChoice");
      if (rememberedMode === "attach" || rememberedMode === "spawn") {
        preferred = rememberedMode === "attach"
          ? { kind: "attach" } : { kind: "command" };
      }
    }
  }

  const listening = await inspectorListening(attachUrl);
  const order = liveRunSourceOrder({
    configured: runSource,
    hasCompose: composeServices.length > 0,
    hasPackageScripts: packageScripts.length > 0,
  });
  interface PickItem extends vscode.QuickPickItem { choice: LiveRunChoice }
  const items: PickItem[] = [];
  const attachItem: PickItem = {
    label: "Attach to running app on 9229",
    description: listening
      ? "Inspector detected on 9229"
      : "Docker or already-running Node",
    detail: `Connect to ${redactSecrets(attachUrl)}; the app keeps running when you stop live.`,
    choice: { kind: "attach" },
  };
  if (listening) items.push(attachItem);
  for (const source of order) {
    if (source === "compose") {
      const rank = (service: ClassifiedComposeService) =>
        service.classification.status === "node" ? 0
          : service.classification.status === "unknown" ? 1 : 2;
      const sorted = [...composeServices].sort((a, b) =>
        rank(a) - rank(b));
      for (const service of sorted) {
        items.push({
          label: "Docker: run with inspector (temporary override)",
          description: `${service.name} (${composeFile})` +
            (service.classification.status === "node" ? ""
              : service.classification.status === "unknown"
                ? " — Node not confirmed, will try"
                : " — not node-based"),
          detail: "Adds ports 127.0.0.1:9229:9229 and NODE_OPTIONS " +
            "inspector via a generated override; your compose " +
            "file is not modified. Stop live stops the service.",
          choice: { kind: "compose", service: service.name },
        });
      }
    } else if (source === "package") {
      const scripts = packageScripts.slice(0, 3);
      if (preferred?.kind === "package"
        && !scripts.some((s) => s.name === preferred.script)) {
        const preferredScript = packageScripts.find(
          (s) => s.name === preferred.script);
        if (preferredScript) scripts.push(preferredScript);
      }
      for (const script of scripts) {
        items.push({
          label: `Package script: npm run ${script.name}`,
          description: redactSecrets(script.command),
          detail: "Runs the script as written (watch included) " +
            "with the inspector injected through NODE_OPTIONS.",
          choice: { kind: "package", script: script.name },
        });
      }
    } else {
      items.push({
        label: "Spawn command",
        description: redactSecrets(command),
        detail: "Run codecelotGraph.liveCommand here with the inspector attached.",
        choice: { kind: "command" },
      });
    }
  }
  const clientCount = clientArmableNodes(
    index, browserWebRoot ?? "").length;
  items.push({
    label: `Browser (frontend): ${BROWSER_KIND_LABELS[settings.liveBrowserKind]} via VS Code debugger`,
    description: `${redactSecrets(browserUrl)}` +
      (browserWebRoot ? ` · web root ${browserWebRoot}/` : "") +
      ` · ${clientCount} client node(s)`,
    detail: "Launches your configured browser (Settings → " +
      "Frontend browser: Chrome/Edge/Opera/Brave/Chromium/Firefox) " +
      "through the VS Code debugger with breakpoints " +
      "armed at client node bodies (Vue handlers, store actions, " +
      "api helpers). Hits light nodes and the page keeps " +
      "running; Stop removes the breakpoints we added. Make " +
      "sure the app itself is running first (compose/package).",
    choice: { kind: "browser" },
  });
  items.push({
    label: `Browser attach (running instance): ${BROWSER_KIND_LABELS[settings.liveBrowserKind]}`,
    description: `${redactSecrets(browserUrl)} · debugger port ` +
      `${resolveBrowserAttachPort(settings.liveBrowserKind, settings.liveBrowserAttachPort)}` +
      ` · ${clientCount} client node(s)`,
    detail: "Attaches to the browser window you already have " +
      "open instead of launching a controlled one — the " +
      "convenient path for single-instance browsers (snap " +
      "Firefox). Firefox needs the one-time about:config flags " +
      "plus `firefox -start-debugger-server`; Chromium needs " +
      "--remote-debugging-port. Breakpoints arm at client node " +
      "bodies, hits light and auto-continue, Stop detaches " +
      "only and the browser keeps running.",
    choice: { kind: "browserAttach" },
  });
  items.push({
    label: "Browser CDP attach (9222, Chromium only)",
    description: "Chromium browser already running with --remote-debugging-port; Firefox cannot use CDP",
    detail: "Fallback when the editor has no chrome debug type: " +
      "direct CDP to the page target, Vite source maps arm " +
      "client nodes, Stop detaches and the page keeps running.",
    choice: { kind: "browserCdp" },
  });
  if (!listening) items.push(attachItem);

  // First/default entry: the Settings configuration, both
  // sides together. Other entries are one-run overrides.
  const describeChoice = (choice: LiveRunChoice): string => {
    switch (choice.kind) {
      case "compose": return `Docker ${choice.service}`;
      case "package": return `npm run ${choice.script}`;
      case "command": return `command ${redactSecrets(command)}`;
      case "attach": return `attach ${redactSecrets(attachUrl)}`;
      case "browser": return `${BROWSER_KIND_LABELS[settings.liveBrowserKind]} ${redactSecrets(browserUrl)}`;
      case "browserAttach": return `${BROWSER_KIND_LABELS[settings.liveBrowserKind]} attach ${redactSecrets(browserUrl)}`;
      case "browserCdp": return `Browser CDP (Chromium) ${redactSecrets(browserUrl)}`;
      default: return choice.kind;
    }
  };
  const configured = configuredChoices();
  const configuredSummary = configured.length
    ? configured.map((choice) =>
      `${liveSideForChoice(choice.kind) === "backend"
        ? "Backend" : "Frontend"}: ${describeChoice(choice)}`).join(" · ")
    : "Nothing configured yet";
  items.unshift({
    label: "Use settings configuration",
    description: configuredSummary,
    detail: configured.length
      ? "Starts every configured side together (Settings → Live run). " +
        "Entries below override for one run."
      : "Set Backend/Frontend sources in Settings → Live run, or " +
        "pick a starting point below; auto-detect preselects the " +
        "last used / detected source.",
    choice: { kind: "configured" },
  });
  // Running sides are marked; picking one restarts that side
  // only, and each running side gets its own Stop entry.
  for (const item of items) {
    if (item.choice.kind === "configured") continue;
    const side = liveSideForChoice(item.choice.kind);
    if (liveSessions.isRunning(side)) {
      item.description =
        `● ${side} running — pick to restart · ${item.description ?? ""}`;
    }
  }
  for (const side of liveSessions.runningSides()) {
    items.splice(1, 0, {
      label: `Stop ${side} live`,
      description: liveSessions.choiceKind(side) ?? "running",
      detail: `Stops only the ${side} session; the other side keeps running.`,
      choice: { kind: "stop", side },
    });
  }
  const sameChoice = (a: LiveRunChoice, b: LiveRunChoice) =>
    a.kind === b.kind
    && (a.kind !== "compose" || (b.kind === "compose"
      && a.service === b.service))
    && (a.kind !== "package" || (b.kind === "package"
      && a.script === b.script));
  let preferredItem: PickItem | undefined;
  if (preferred) {
    const at = items.findIndex((item) => sameChoice(item.choice, preferred));
    if (at >= 0) {
      [preferredItem] = items.splice(at, 1);
      preferredItem.description =
        `${preferredItem.description ?? ""} — ${preferredWhy}`.trim();
      items.splice(configured.length ? 1 : 0, 0, preferredItem);
    }
  }

  const picker = vscode.window.createQuickPick<PickItem>();
  livePickerOpen = true;
  picker.title = liveSessions.anyRunning()
    ? "Live: add or restart a side (backend and frontend can run together)"
    : "Start live: how is your app running?";
  picker.placeholder = listening
    ? "An inspector already answers on 9229 (Docker?)"
    : "Pick a starting point; the last choice is first, never forced";
  picker.items = items;
  picker.activeItems = [configured.length || !preferredItem
    ? items[0] : preferredItem];
  picker.matchOnDescription = true;
  picker.matchOnDetail = true;
  const cancellation = new vscode.CancellationTokenSource();
  livePickerCancellation = cancellation;
  const picked = await new Promise<PickItem | undefined>((resolve) => {
    let settled = false;
    const finish = (item: PickItem | undefined) => {
      if (settled) return;
      settled = true;
      resolve(item);
    };
    picker.onDidAccept(() => finish(picker.selectedItems[0]));
    picker.onDidHide(() => finish(undefined));
    cancellation.token.onCancellationRequested(() => {
      picker.hide();
      finish(undefined);
    });
    picker.show();
  });
  picker.dispose();
  const wasCancelled = cancellation.token.isCancellationRequested;
  cancellation.dispose();
  if (livePickerCancellation === cancellation) {
    livePickerCancellation = undefined;
  }
  livePickerOpen = false;
  if (wasCancelled) return;
  if (!picked) {
    postLiveState(liveSessions.anyRunning()
      ? undefined : "Live start cancelled.");
    return;
  }
  if (picked.choice.kind === "configured" && !configured.length) {
    // Nothing configured: guide via auto-detect fallback choice.
    const fallback = preferred ?? items.find(
      (item) => item.choice.kind !== "configured"
        && item.choice.kind !== "stop")?.choice;
    if (fallback && fallback.kind !== "stop"
      && fallback.kind !== "configured") {
      await context.workspaceState.update("liveRunChoice", fallback);
      await runChoice(fallback);
    }
    return;
  }
  if (picked.choice.kind !== "stop"
    && picked.choice.kind !== "configured") {
    await context.workspaceState.update("liveRunChoice", picked.choice);
  }
  await runChoice(picked.choice);
}

// Validate and persist one setting from the Settings tab into
// workspace configuration, then broadcast the full settings so
// panel and sidebar agree. Invalid pairs are refused plainly.
async function applySetting(
  context: vscode.ExtensionContext, key: string, value: unknown,
): Promise<void> {
  const valid = validateSetting(key, value);
  if (!valid) {
    post({
      type: "error",
      message: `Codecelot Graph: setting "${key}" was not accepted.`,
    });
    post({ type: "settingsChanged", settings: readSettings(context) });
    return;
  }
  const config = vscode.workspace.getConfiguration("codecelotGraph");
  await config.update(
    valid.key, valid.value, vscode.ConfigurationTarget.Workspace);
  if (valid.key === "gridOn") {
    await context.workspaceState.update("gridOn", valid.value);
  }
  if (valid.key === "visualDebugger" && valid.value === false) {
    disableVisualDebugger();
  }
  const settings = readSettings(context);
  post({ type: "settingsChanged", settings });
  post({ type: "gridChanged", gridOn: settings.gridOn });
  if (valid.key === "visualDebugger") postBreakpoints();
}

// Editor breakpoints mapped onto nodes, pushed to both surfaces.
// VS Code owns breakpoint UI/state; the graph only visualizes it.
function postBreakpoints(): void {
  if (!currentIndex) return;
  if (!visualDebuggerEnabled()) {
    post({ type: "breakpoints", counts: {} });
    return;
  }
  // Badge counts are the user's breakpoints; our temporary
  // logpoints would badge every armed node and linger in the
  // count after Stop while VS Code's list catches up.
  const entries = vscode.debug.breakpoints
    .filter((breakpoint): breakpoint is vscode.SourceBreakpoint =>
      breakpoint instanceof vscode.SourceBreakpoint
      && !isArmedLogMessage(breakpoint.logMessage))
    .map((breakpoint) => ({
      file: vscode.workspace.asRelativePath(
        breakpoint.location.uri),
      line: breakpoint.location.range.start.line + 1,
      enabled: breakpoint.enabled,
    }));
  post({
    type: "breakpoints",
    counts: breakpointCountsByNode(currentIndex, entries),
  });
}

// Toggle a VS Code breakpoint at a node's body start. The editor
// gutter, breakpoints view, and graph badge all follow from the
// same vscode.debug state; nothing is duplicated here.
function toggleNodeBreakpoint(nodeId: string): void {
  if (!visualDebuggerEnabled()) return;
  const node = currentIndex?.nodes.find(
    (candidate) => candidate.id === nodeId);
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!node || !folder) return;
  const uri = vscode.Uri.joinPath(folder.uri, node.range.file);
  const line = (node.range.bodyStartLine ?? node.range.startLine) - 1;
  // Only the user's own breakpoints toggle; our armed
  // logpoint at the same line is not theirs to remove here.
  const existing = vscode.debug.breakpoints.filter(
    (breakpoint): breakpoint is vscode.SourceBreakpoint =>
      breakpoint instanceof vscode.SourceBreakpoint
      && !isArmedLogMessage(breakpoint.logMessage)
      && breakpoint.location.uri.toString() === uri.toString()
      && breakpoint.location.range.start.line === line);
  if (existing.length) vscode.debug.removeBreakpoints(existing);
  else {
    vscode.debug.addBreakpoints([new vscode.SourceBreakpoint(
      new vscode.Location(uri, new vscode.Position(line, 0)))]);
  }
}

// Armed logpoint hit: light the node (and its user-action
// circle) and record the timeline, nothing else. No pause
// happened, so no editor reveal, no view swap, no locals;
// per-node cooldown keeps hot nodes from flooding.
function handleArmedLogHit(
  session: vscode.DebugSession, nodeId: string,
): void {
  if (!visualDebuggerEnabled()) return;
  const sessionIsOurs = session === browserDebugSession
    || session.name === BROWSER_SESSION_NAME;
  if (!sessionIsOurs || !browserArmedNodeIds.has(nodeId)) return;
  if (!currentIndex || !graphOpen()) return;
  const now = Date.now();
  if (isWithinHitCooldown(browserHitCooldown.get(nodeId), now)) {
    diagDroppedByCooldown += 1;
    return;
  }
  browserHitCooldown.set(nodeId, now);
  browserSessionHit = true;
  const resolved = postLiveEvent("frontend", nodeId, {
    source: "debugger", label: "live hit",
  });
  for (const action of userActionNodesFor(currentIndex, resolved)) {
    postLiveEvent("frontend", action.id, {
      source: "debugger", label: "user action",
    });
  }
}

// The user's own VS Code debug session, visualized: a DAP stopped
// event lights the stack-frame nodes and records timeline events
// with top-frame locals. Variables/watch/call stack stay in the
// Run and Debug view; this complements it, never duplicates it.
async function handleDebugStopped(
  session: vscode.DebugSession, threadId: number, reason: string,
): Promise<void> {
  if (!visualDebuggerEnabled()) return;
  if (!currentIndex || !graphOpen()) return;
  const index = currentIndex;
  let frames: DapStackFrame[] = [];
  try {
    const response = await session.customRequest("stackTrace", {
      threadId, startFrame: 0, levels: 20,
    }) as { stackFrames?: DapStackFrame[] };
    frames = response.stackFrames ?? [];
  } catch {
    return; // Adapter cannot report a stack; VS Code UI still can.
  }
  const mapped = stackFrameNodes(index, frames, (absolute) => {
    const relative = vscode.workspace.asRelativePath(absolute);
    return relative === absolute ? undefined : relative;
  });
  if (!mapped.length) return;
  // Armed nodes are logpoints and normally never pause; this
  // stopped path is the fallback for adapters without
  // logpoint support. Decide before capturing locals so a
  // hot node continues immediately instead of holding the
  // page (and flashing the editor) on every hit.
  const sessionIsOurs = session === browserDebugSession
    || session.name === BROWSER_SESSION_NAME;
  if (sessionIsOurs) browserSessionHit = true;
  const autoContinue = shouldAutoContinue({
    sessionIsOurs,
    reason,
    topNodeId: mapped[0]?.node.id,
    armedNodeIds: browserArmedNodeIds,
  });
  const now = Date.now();
  const coolingDown = autoContinue && isWithinHitCooldown(
    browserHitCooldown.get(mapped[0].node.id), now);
  if (autoContinue) {
    browserHitCooldown.set(mapped[0].node.id, now);
    if (coolingDown) diagDroppedByCooldown += 1;
    if (coolingDown) {
      try {
        await session.customRequest("continue", { threadId });
      } catch { /* adapter already continued */ }
      return;
    }
  }
  // Top-frame local variables as tracked values, best-effort.
  // On an auto-continue hit the capture races a short
  // deadline so the page never waits on a slow adapter.
  let values: Record<string, string> | undefined;
  const topFrameId = mapped[0].frame.id;
  const captureValues = async (): Promise<void> => {
  if (topFrameId !== undefined) {
    try {
      const scopes = await session.customRequest("scopes", {
        frameId: topFrameId,
      }) as { scopes?: Array<{
        name?: string; variablesReference?: number;
        presentationHint?: string;
      }> };
      const local = scopes.scopes?.find(
        (scope) => scope.presentationHint === "locals"
          || /local/i.test(scope.name ?? ""));
      if (local?.variablesReference) {
        const variables = await session.customRequest("variables", {
          variablesReference: local.variablesReference,
        }) as { variables?: Array<{
          name?: string; value?: string; type?: string;
        }> };
        values = dapVariablesToValues(variables.variables ?? []);
      }
    } catch {
      values = undefined;
    }
  }
  };
  if (autoContinue) {
    await Promise.race([
      captureValues(),
      new Promise<void>((resolve) => setTimeout(resolve, 150)),
    ]);
  } else {
    await captureValues();
  }
  mapped.forEach(({ node }, depth) => {
    postLiveEvent(
      session === browserDebugSession
        || session.name === BROWSER_SESSION_NAME
        ? "frontend" : "backend",
      node.id,
      {
        values: depth === 0 ? values : undefined,
        source: "debugger",
        label: depth === 0
          ? `stopped (${reason})`
          : `stack frame ${depth}`,
      });
    if (depth === 0) {
      for (const action of userActionNodesFor(index, node.id)) {
        postLiveEvent("frontend", action.id, {
          source: "debugger", label: "user action",
        });
      }
    }
  });
  // Fallback pause on an armed node: light, capture, resume.
  // The user's own breakpoints and steps stay paused.
  if (autoContinue) {
    try {
      await session.customRequest("continue", { threadId });
    } catch {
      // Adapter already continued or session ended; VS Code UI
      // still shows the real state.
    }
    return;
  }
  postLiveState(
    `VS Code debugger stopped in ${mapped[0].node.name} ` +
    `(${reason}); ${mapped.length} stack node(s) lit. ` +
    "Variables and watch stay in the Run and Debug view.");
}

// Language-server diagnostics mapped onto nodes: error/warning
// badges on cards. VS Code owns the Problems panel; we visualize.
function postDiagnostics(): void {
  if (!currentIndex) return;
  const entries: { file: string; line: number; severity: number }[] = [];
  for (const [uri, diagnostics] of vscode.languages.getDiagnostics()) {
    const file = vscode.workspace.asRelativePath(uri);
    if (file === uri.fsPath) continue;
    for (const diagnostic of diagnostics) {
      entries.push({
        file,
        line: diagnostic.range.start.line + 1,
        severity: diagnostic.severity,
      });
    }
  }
  post({
    type: "diagnostics",
    counts: diagnosticCountsByNode(currentIndex, entries),
  });
}

// Git state from the built-in Git extension API, for the Diff
// tab. The CLI diff mapping stays as the fallback/complement.
interface GitRepositoryLike {
  state: {
    HEAD?: { name?: string };
    workingTreeChanges: unknown[];
    indexChanges: unknown[];
    onDidChange: vscode.Event<void>;
  };
}
let gitStateSubscription: vscode.Disposable | undefined;
async function postScm(): Promise<void> {
  try {
    const extension = vscode.extensions.getExtension<{
      getAPI(version: 1): { repositories: GitRepositoryLike[] };
    }>("vscode.git");
    if (!extension) return;
    const api = (await extension.activate()).getAPI(1);
    const repository = api.repositories[0];
    if (!repository) {
      post({ type: "scm", summary: undefined });
      return;
    }
    if (!gitStateSubscription) {
      gitStateSubscription = repository.state.onDidChange(() => {
        void postScm();
      });
    }
    const summary: ScmSummary = {
      branch: repository.state.HEAD?.name,
      changedFiles: repository.state.workingTreeChanges.length,
      stagedFiles: repository.state.indexChanges.length,
    };
    post({ type: "scm", summary });
  } catch {
    // Git extension unavailable (some forks): Diff keeps CLI data.
  }
}

// Semantic outgoing calls from VS Code's language servers via the
// stable call-hierarchy commands. Complements heuristic wires
// with resolved truth for the selected node, on demand.
async function requestSemantic(nodeId: string): Promise<void> {
  const node = currentIndex?.nodes.find(
    (candidate) => candidate.id === nodeId);
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!node || !folder || !currentIndex) return;
  const uri = vscode.Uri.joinPath(folder.uri, node.range.file);
  const position = new vscode.Position(
    node.range.startLine - 1, node.range.startColumn ?? 0);
  try {
    const items = await vscode.commands.executeCommand<unknown[]>(
      "vscode.prepareCallHierarchy", uri, position);
    const item = items?.[0] as {
      name?: string; uri?: vscode.Uri; range?: vscode.Range;
      selectionRange?: vscode.Range;
    } | undefined;
    if (!item) {
      post({
        type: "semantic", nodeId, calls: [],
        note: "No call hierarchy from the language server here.",
      });
      return;
    }
    const outgoing = await vscode.commands.executeCommand<unknown[]>(
      "vscode.provideOutgoingCalls", item) ?? [];
    const calls = outgoing.map((entry) => {
      const call = entry as {
        to?: {
          name?: string; uri?: vscode.Uri;
          selectionRange?: vscode.Range; detail?: string;
        };
      };
      const to = call.to;
      const file = to?.uri
        ? vscode.workspace.asRelativePath(to.uri) : "";
      const line = (to?.selectionRange?.start.line ?? 0) + 1;
      const target = currentIndex?.nodes.find((candidate) =>
        candidate.range.file === file
        && line >= candidate.range.startLine
        && line <= candidate.range.endLine);
      return {
        name: to?.name ?? "unknown",
        nodeId: target?.id,
        detail: file ? `${file}:${line}` : (to?.detail ?? ""),
      };
    });
    post({ type: "semantic", nodeId, calls });
  } catch (error) {
    post({
      type: "semantic", nodeId, calls: [],
      note: `Call hierarchy unavailable: ${
        error instanceof Error ? error.message : String(error)}`,
    });
  }
}

// Handle one message coming from the webview. Failures are reported
// to the webview as an error message, never an unhandled rejection
// that leaves the panel silently stale.
async function handleMessage(
  context: vscode.ExtensionContext,
  message: WebviewMessage,
): Promise<void> {
  try {
    await handleMessageInner(context, message);
  } catch (error) {
    post({
      type: "error",
      message: redactSecrets(`Codecelot Graph: ${
        error instanceof Error ? error.message : String(error)}`),
    });
  }
}

async function handleMessageInner(
  context: vscode.ExtensionContext,
  message: WebviewMessage,
): Promise<void> {
  switch (message.type) {
    case "ready":
      await refreshIndex(context);
      // A surface that opens (or reloads) during a live session
      // learns the current state instead of showing Start.
      if (liveSessions.anyRunning() || liveSessions.combinedNote()) {
        postLiveState();
      }
      break;
    case "revealNode":
      await revealNode(message.nodeId);
      break;
    case "probe": {
      if (!currentIndex || !probeClient) break;
      // One worker per probe; a new probe supersedes the old one
      // and only the latest result reaches the webview.
      const sequence = ++probeSequence;
      const result = await probeClient.run(
        currentFiles, currentIndex, message.nodeId, message.inputs,
        readSettings(context).probeTimeoutMs);
      if (sequence !== probeSequence) break;
      post({ type: "probeResult", result });
      const failed = result.results.find((entry) => entry.status === "error");
      if (failed) await markErrorLines(failed.nodeId);
      break;
    }
    case "startLive": {
      if (!currentIndex || livePickerOpen) break;
      // Picker stays available while sides run: add the other
      // side, restart one, or stop one. Configured mode starts
      // every configured side together.
      await startLiveChosen(context, message.mode ?? "picker");
      break;
    }
    case "stopLive": {
      // Stop button stops all; a side stops only that session.
      // Idempotent from running/starting/error/idle states.
      livePickerCancellation?.cancel();
      if (message.side) {
        const error = liveSessions.stopSide(message.side);
        const removed = message.side === "frontend"
          ? clearArmedLogpoints("frontend side stop") : 0;
        liveSessions.setNote(message.side, false,
          `Live ${message.side} stopped. State reset.` +
          (message.side === "frontend"
            ? ` Temporary logpoints removed: ${removed} ` +
              "(yours untouched)."
            : "") +
          (error ? ` Stopping reported: ${error}` : ""));
        postLiveState(undefined, !liveSessions.anyRunning());
      } else {
        const error = liveSessions.stopAll();
        const removed = clearArmedLogpoints("stop all");
        for (const side of ["backend", "frontend"] as const) {
          liveSessions.setNote(side, false, "");
        }
        postLiveState(error
          ? `Live state reset. Temporary logpoints removed: ` +
            `${removed}. Stopping reported: ${error}`
          : `Live stopped. State reset. Temporary logpoints ` +
            `removed: ${removed} (yours untouched).`, true);
      }
      break;
    }
    case "toggleBreakpoint":
      toggleNodeBreakpoint(message.nodeId);
      break;
    case "requestSemantic":
      await requestSemantic(message.nodeId);
      break;
    case "requestDiff":
      await refreshDiff();
      break;
    case "openDiff":
      await openNodeDiff(message.nodeId);
      break;
    case "openMockEditor":
      await openMockEditor(message.nodeId, message.inputName, message.jsonText);
      break;
    case "saveLayout": {
      // Dragged node positions, kept per scope in workspace state.
      // Broadcast so panel and sidebar agree on the layout.
      const layouts = context.workspaceState.get<SavedLayouts>("layouts", {});
      if (Object.keys(message.positions).length === 0) {
        delete layouts[message.scopeKey];
      } else {
        layouts[message.scopeKey] = message.positions;
      }
      await context.workspaceState.update("layouts", layouts);
      post({
        type: "layoutSaved",
        scopeKey: message.scopeKey,
        positions: message.positions,
      });
      break;
    }
    case "setGrid": {
      await applySetting(context, "gridOn", message.gridOn);
      break;
    }
    case "updateSetting": {
      await applySetting(context, message.key, message.value);
      break;
    }
    case "copyDiagnostics":
      await copyDiagnostics(context);
      break;
    case "diagnosticsReport": {
      const pending = diagPending.get(message.requestId);
      if (pending) pending.push(message.report);
      diagLog(
        `webview report #${message.requestId}: mode=${message.report.mode} ` +
        `scope=${message.report.scope} flashMounts=` +
        `${message.report.flashMounts} litNow=` +
        `${message.report.litEntries.length}`);
      break;
    }
    case "diagnosticsAck": {
      const line =
        `webview ack received=${JSON.stringify(message.receivedBySide)} ` +
        `flashMounts=${message.flashMounts} ` +
        `latest=${message.flashMountLatest || "(none)"} ` +
        `renders=${message.renderCount} litNow=${message.litNow} ` +
        `unknown=${message.unknownHitIds.length}`;
      if (line !== diagAckLatest) {
        diagAckLatest = line;
        diagLog(line);
      }
      break;
    }
    case "setBudget": {
      const budgets = context.workspaceState.get<Record<string, number>>("budgets", {});
      budgets[message.nodeId] = message.budgetMillis;
      await context.workspaceState.update("budgets", budgets);
      break;
    }
  }
}

// Open or reveal the graph panel.
function openPanel(context: vscode.ExtensionContext): void {
  if (panel) {
    panel.reveal();
    return;
  }
  panel = vscode.window.createWebviewPanel(
    "codecelotGraph", "Codecelot Graph", vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true });
  panel.webview.html = panelHtml(panel.webview, context.extensionUri);
  panel.webview.onDidReceiveMessage((message: WebviewMessage) => {
    void handleMessage(context, message);
  });
  panel.onDidDispose(() => {
    panel = undefined;
    if (!graphOpen()) {
      liveSessions.stopAll();
      clearArmedLogpoints("graph closed");
    }
  });
}

// Sidebar graph in the activity bar. Same webview, same messages.
class GraphViewProvider implements vscode.WebviewViewProvider {
  constructor(private readonly context: vscode.ExtensionContext) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    sidebarView = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = panelHtml(view.webview, this.context.extensionUri);
    view.webview.onDidReceiveMessage((message: WebviewMessage) => {
      void handleMessage(this.context, message);
    });
    view.onDidDispose(() => {
      if (sidebarView === view) sidebarView = undefined;
      if (!graphOpen()) {
        liveSessions.stopAll();
        clearArmedLogpoints("graph closed");
      }
    });
  }
}

export function activate(context: vscode.ExtensionContext): void {
  diagChannel = vscode.window.createOutputChannel("Codecelot Graph");
  context.subscriptions.push(diagChannel);
  diagLog(
    `activated version=${String(context.extension.packageJSON.version ?? "?")}`);
  // Our logpoints are temporary; any still listed at activation
  // are orphans from a reload/reinstall and would block re-arming.
  const orphanCount = clearArmedLogpoints("activation orphans");
  if (orphanCount) {
    diagLog(
      `removed ${orphanCount} orphaned logpoint(s) at activation`);
  }
  probeClient = new ProbeClient({
    workerPath: path.join(context.extensionPath, "dist", "probeWorker.js"),
  });
  errorDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor("editorError.background"),
    isWholeLine: true,
  });
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      "codecelotGraph.graph", new GraphViewProvider(context),
      { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("codecelotGraph.open", () => openPanel(context)),
    // The toolbar is a Start/Stop toggle using Settings; the
    // one-run picker override lives here in the command palette.
    vscode.commands.registerCommand(
      "codecelotGraph.startLivePicker", () => {
        if (currentIndex && !livePickerOpen) {
          void startLiveChosen(context, "picker");
        }
      }),
    vscode.commands.registerCommand(
      "codecelotGraph.copyDiagnostics", () => {
        void copyDiagnostics(context);
      }),
    vscode.commands.registerCommand("codecelotGraph.refresh", () => {
      void refreshIndex(context).catch((error: unknown) => {
        post({
          type: "error",
          message: redactSecrets(
            `Codecelot Graph refresh failed: ${
              error instanceof Error ? error.message : String(error)}`),
        });
      });
    }),
    vscode.debug.registerDebugAdapterTrackerFactory("*", {
      createDebugAdapterTracker(session) {
        return {
          onDidSendMessage(message: unknown) {
            if (!visualDebuggerEnabled()) return;
            const logNodeId = parseArmedLogOutput(message);
            if (logNodeId) {
              handleArmedLogHit(session, logNodeId);
              return;
            }
            const stopped = parseStoppedEvent(message);
            if (stopped) {
              void handleDebugStopped(
                session, stopped.threadId, stopped.reason);
            }
          },
        };
      },
    }),
    vscode.debug.onDidChangeBreakpoints(() => postBreakpoints()),
    vscode.languages.onDidChangeDiagnostics(() => postDiagnostics()),
    vscode.debug.onDidStartDebugSession((session) => {
      if (session.name === BROWSER_SESSION_NAME
        && Date.now() < browserStopOnStartUntil) {
        browserStopOnStartUntil = 0;
        void vscode.debug.stopDebugging(session);
        return;
      }
      if (session.name === BROWSER_SESSION_NAME) {
        browserDebugSession = session;
      }
      if (graphOpen() && visualDebuggerEnabled()) {
        postLiveState(
          `VS Code debug session "${session.name}" started; ` +
          "stopped frames will light on the graph.");
      }
    }),
    vscode.debug.onDidTerminateDebugSession((session) => {
      // A previous browser session ending after a newer one
      // was tracked must not clear or stop the newer session.
      if (browserDebugSession && session !== browserDebugSession) {
        return;
      }
      if (session === browserDebugSession
        || session.name === BROWSER_SESSION_NAME) {
        // Browser window closed or session ended from the Run
        // and Debug view: clean up exactly what we added.
        browserDebugSession = undefined;
        // A newer set armed after this session started belongs
        // to the next session; only sweep our own era's set.
        if (browserArmedAt <= browserSessionStartedAt) {
          clearArmedLogpoints("browser session ended");
        }
        if (liveSessions.isRunning("frontend")) {
          // Ended within seconds without a single hit: the
          // launch itself failed (Firefox snap confinement /
          // port 6000 is the classic case), so name the
          // likely cause and fixes instead of a generic note.
          const earlyFailure = !browserSessionHit
            && Date.now() - browserSessionStartedAt < 20_000;
          liveSessions.setNote("frontend", false,
            earlyFailure && browserAttachMode
              ? browserAttachFailureGuidance({
                kind: session.configuration?.type === "firefox"
                  ? "firefox" : "chrome",
                port: browserAttachPort,
                url: stringSetting(
                  vscode.workspace.getConfiguration("codecelotGraph"),
                  "liveBrowserUrl", "http://localhost:3000"),
              })
              : earlyFailure && browserFirefoxKind !== undefined
              || earlyFailure
              && session.configuration?.type === "firefox"
              ? firefoxLaunchFailureGuidance({
                executable: browserFirefoxExecutable,
                kind: browserFirefoxKind,
              })
              : browserAttachMode
              ? "Live browser detached; the browser keeps " +
                "running and armed breakpoints were removed."
              : "Live browser session ended; armed " +
                "breakpoints removed.");
          postLiveState();
        }
      }
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration("codecelotGraph")) return;
      if (!visualDebuggerEnabled()
        && (browserArmedBreakpoints.length || browserDebugSession
          || liveSessions.isRunning("frontend")
          || liveSessions.isStarting("frontend"))) {
        disableVisualDebugger();
      }
      if (graphOpen()) {
        post({ type: "settingsChanged", settings: readSettings(context) });
        postBreakpoints();
      }
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      const entry = mockEditorFor(document);
      if (entry) syncMockEditor(entry);
      if (graphOpen()) {
        // Debounced: saving several files at once re-indexes once.
        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
          void refreshIndex(context).catch((error: unknown) => {
            post({
              type: "error",
              message: `Codecelot Graph refresh failed: ${
                error instanceof Error ? error.message : String(error)}`,
            });
          });
        }, 300);
      }
    }),
    // Live-sync mock editor edits back to the panel, debounced so
    // the form view follows without a message per keystroke.
    vscode.workspace.onDidChangeTextDocument((event) => {
      const entry = mockEditorFor(event.document);
      if (!entry) return;
      if (entry.syncTimer) clearTimeout(entry.syncTimer);
      entry.syncTimer = setTimeout(() => syncMockEditor(entry), 400);
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      const entry = mockEditorFor(document);
      if (!entry) return;
      if (entry.syncTimer) clearTimeout(entry.syncTimer);
      syncMockEditor(entry);
      mockEditors.delete(mockEditorKey(entry.nodeId, entry.inputName));
    }),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      if (!graphOpen() || !currentIndex) return;
      const file = vscode.workspace.asRelativePath(event.textEditor.document.uri);
      const line = event.selections[0].active.line + 1;
      const node = currentIndex.nodes.find((candidate) =>
        candidate.range.file === file &&
        line >= candidate.range.startLine && line <= candidate.range.endLine);
      post({ type: "highlightNode", nodeId: node?.id ?? null });
    }),
  );
}

export function deactivate(): void {
  liveSessions.stopAll();
  // Synchronous sweep + immediate verify inside: deactivate
  // gets no retry timers, and logpoints must not outlive us.
  clearArmedLogpoints("deactivate");
  probeClient?.dispose();
  probeClient = undefined;
}
