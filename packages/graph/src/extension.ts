// Codecelot Graph extension host.
// Indexes the workspace, serves the webview panel, handles navigation,
// probe runs, live lighting, and per-node performance budgets.
// Stable VS Code APIs only, so forks can run the same extension.

import * as vscode from "vscode";
import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import * as path from "node:path";
import { indexFiles, type SourceFile } from "../../shared/src/indexer.js";
import { runProbe } from "../../shared/src/probe.js";
import {
  buildDiffState, mergeFileDiffs, parseUnifiedDiff, untrackedFileDiff,
  type FileDiff,
} from "../../shared/src/diff.ts";
import { checkMockJson, mockEditorKey } from "../../shared/src/mockJson.ts";
import type {
  GraphIndex, HostMessage, SavedLayouts, WebviewMessage,
} from "../../shared/src/types.js";
import { startLive, startLiveAttach, type LiveSession } from "./live.js";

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

let panel: vscode.WebviewPanel | undefined;
let sidebarView: vscode.WebviewView | undefined;
let currentIndex: GraphIndex | undefined;
let currentFiles: SourceFile[] = [];
let liveSession: LiveSession | undefined;
let lastLiveState: { running: boolean; note: string } | undefined;
let refreshSequence = 0;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let errorDecoration: vscode.TextEditorDecorationType | undefined;
let currentDiffFiles: FileDiff[] = [];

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
  void panel?.webview.postMessage(message);
  void sidebarView?.webview.postMessage(message);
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
  const gridOn = context.workspaceState.get<boolean>("gridOn", true);
  post({ type: "index", index: currentIndex, budgets, layouts, gridOn });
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
    // No commits yet: staged plus unstaged is the whole story.
    const unstaged = await runGit(root, GIT_DIFF_ARGS);
    const staged = await runGit(root, [...GIT_DIFF_ARGS, "--cached"]);
    diffs = mergeFileDiffs([
      ...parseUnifiedDiff(unstaged.stdout),
      ...parseUnifiedDiff(staged.stdout),
    ]);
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
  const nonce = Math.random().toString(36).slice(2);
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
      message: `Codecelot Graph: ${
        error instanceof Error ? error.message : String(error)}`,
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
      if (lastLiveState) {
        post({
          type: "liveState",
          running: lastLiveState.running,
          note: lastLiveState.note,
        });
      }
      break;
    case "revealNode":
      await revealNode(message.nodeId);
      break;
    case "probe": {
      if (!currentIndex) break;
      const result = await runProbe(
        currentFiles, currentIndex, message.nodeId, message.inputs);
      post({ type: "probeResult", result });
      const failed = result.results.find((entry) => entry.status === "error");
      if (failed) await markErrorLines(failed.nodeId);
      break;
    }
    case "startLive": {
      if (!currentIndex) break;
      if (liveSession) {
        // Already running (started from the other surface): replay
        // the state so this surface shows Stop, not a dead Start.
        if (lastLiveState) {
          post({
            type: "liveState",
            running: lastLiveState.running,
            note: lastLiveState.note,
          });
        }
        break;
      }
      const config = vscode.workspace.getConfiguration("codecelotGraph");
      const onNode = (nodeId: string) =>
        post({ type: "liveEvent", nodeId, atMillis: Date.now() });
      const onState = (running: boolean, note: string) => {
        lastLiveState = { running, note };
        post({ type: "liveState", running, note });
        if (!running) liveSession = undefined;
      };
      const liveMode = stringSetting(config, "liveMode", "spawn");
      if (liveMode === "attach") {
        // Existing process, e.g. Docker with 9229 published.
        // Stop live detaches; the container keeps running.
        liveSession = startLiveAttach({
          attachUrl: stringSetting(
            config, "liveAttachUrl", "http://127.0.0.1:9229"),
          pathMap: pathMapSetting(config),
        }, currentIndex, onNode, onState);
      } else {
        if (liveMode !== "spawn") {
          onState(false,
            `codecelotGraph.liveMode is "${liveMode}"; use "spawn" or "attach".`);
          break;
        }
        const command = stringSetting(
          config, "liveCommand", "node src/server.ts");
        const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ".";
        liveSession = startLive(command, cwd, currentIndex, onNode, onState);
      }
      break;
    }
    case "stopLive":
      if (liveSession) {
        liveSession.stop();
        liveSession = undefined;
      } else {
        lastLiveState = { running: false, note: "Live stopped." };
        post({ type: "liveState", running: false, note: "Live stopped." });
      }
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
      // Dotted grid + snap preference, shared by panel and sidebar.
      await context.workspaceState.update("gridOn", message.gridOn);
      post({ type: "gridChanged", gridOn: message.gridOn });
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
      liveSession?.stop();
      liveSession = undefined;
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
        liveSession?.stop();
        liveSession = undefined;
      }
    });
  }
}

export function activate(context: vscode.ExtensionContext): void {
  errorDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor("editorError.background"),
    isWholeLine: true,
  });
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      "codecelotGraph.graph", new GraphViewProvider(context),
      { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("codecelotGraph.open", () => openPanel(context)),
    vscode.commands.registerCommand("codecelotGraph.refresh", () => {
      void refreshIndex(context).catch((error: unknown) => {
        post({
          type: "error",
          message: `Codecelot Graph refresh failed: ${
            error instanceof Error ? error.message : String(error)}`,
        });
      });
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
  liveSession?.stop();
}
