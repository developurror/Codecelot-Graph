// Codecelot Graph extension host.
// Indexes the workspace, serves the webview panel, handles navigation,
// probe runs, live lighting, and per-node performance budgets.
// Stable VS Code APIs only, so forks can run the same extension.

import * as vscode from "vscode";
import { readdirSync } from "node:fs";
import { indexFiles, type SourceFile } from "../../shared/src/indexer.js";
import { runProbe } from "../../shared/src/probe.js";
import type { GraphIndex, HostMessage, WebviewMessage } from "../../shared/src/types.js";
import { startLive, type LiveSession } from "./live.js";

const CONFIG = {
  maxFiles: 400,
  includeGlob: "**/*.{ts,tsx,js,jsx,mjs}",
  excludeGlob: "**/{node_modules,dist,out,.git}/**",
};

let panel: vscode.WebviewPanel | undefined;
let sidebarView: vscode.WebviewView | undefined;
let currentIndex: GraphIndex | undefined;
let currentFiles: SourceFile[] = [];
let liveSession: LiveSession | undefined;
let errorDecoration: vscode.TextEditorDecorationType | undefined;

// Read workspace source files for indexing.
async function readWorkspaceFiles(): Promise<SourceFile[]> {
  const uris = await vscode.workspace.findFiles(
    CONFIG.includeGlob, CONFIG.excludeGlob, CONFIG.maxFiles);
  const files: SourceFile[] = [];
  for (const uri of uris) {
    const bytes = await vscode.workspace.fs.readFile(uri);
    files.push({
      path: vscode.workspace.asRelativePath(uri),
      text: Buffer.from(bytes).toString("utf8"),
    });
  }
  return files;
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
  currentFiles = await readWorkspaceFiles();
  currentIndex = indexFiles(currentFiles);
  const budgets = context.workspaceState.get<Record<string, number>>("budgets", {});
  post({ type: "index", index: currentIndex, budgets });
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

// Handle one message coming from the webview.
async function handleMessage(
  context: vscode.ExtensionContext,
  message: WebviewMessage,
): Promise<void> {
  switch (message.type) {
    case "ready":
      await refreshIndex(context);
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
      if (!currentIndex || liveSession) break;
      const config = vscode.workspace.getConfiguration("codecelotGraph");
      const command = config.get<string>("liveCommand", "node src/server.ts");
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ".";
      liveSession = startLive(command, cwd, currentIndex,
        (nodeId) => post({ type: "liveEvent", nodeId, atMillis: Date.now() }),
        (running, note) => {
          post({ type: "liveState", running, note });
          if (!running) liveSession = undefined;
        });
      break;
    }
    case "stopLive":
      liveSession?.stop();
      liveSession = undefined;
      break;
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
    vscode.commands.registerCommand("codecelotGraph.refresh", () => refreshIndex(context)),
    vscode.workspace.onDidSaveTextDocument(() => {
      if (graphOpen()) void refreshIndex(context);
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
