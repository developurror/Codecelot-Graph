# VS Code surfaces, visualized

Make Visual Studio Code more visual. Codecelot Graph is a
visualisation layer over the tools VS Code already ships —
debugger, language servers, Git, diagnostics, testing — per tab.
Complement, not duplicate: when VS Code owns a surface (Problems
panel, Run and Debug, Source Control), the graph shows its state
on nodes and links back instead of rebuilding it.

## Per tab

| Tab | VS Code surface | Stable API | Graph use | State |
| --- | --- | --- | --- | --- |
| Edition | LSP document symbols | `vscode.executeDocumentSymbolProvider` | Symbol enrichment | Mapped, not wired |
| Edition | LSP call hierarchy | `vscode.prepareCallHierarchy`, `vscode.provideOutgoingCalls` | "Semantic calls" in panel, resolved truth beside heuristic wires | Wired, on demand |
| Edition | References/definitions/hover | `vscode.executeReferenceProvider`, `executeDefinitionProvider`, `executeHoverProvider` | Called-by truth, hover info | Mapped, not wired |
| Edition | Workspace symbols | `vscode.executeWorkspaceSymbolProvider` | Search across workspace | Mapped, not wired |
| Debug | Debugger | `vscode.debug` tracker, breakpoints, `customRequest` | Stopped frames light, timeline, breakpoint badges/toggle | Wired (docs/VSCODE_DEBUGGER.md) |
| Debug | Diagnostics | `languages.getDiagnostics`, `onDidChangeDiagnostics` | Error/warning badges on nodes, counts in panel | Wired |
| Performance | Tasks/terminal | `tasks.onDidEndTaskProcess`, `window.onDidCloseTerminal` | Build/test durations per node | Mapped, not wired |
| Performance | Testing API | `tests.createTestController` | Providing tests only; reading other controllers' results is not exposed | Not accessible |
| Diff | Git extension API | `extensions.getExtension("vscode.git").exports.getAPI(1)` repositories/state | Branch + changed/staged counts in Diff panel | Wired |
| Diff | Native diff editor | `vscode.diff` command, `git:` scheme URIs | Open diff beside graph | Wired |
| Diff | SCM resource states | `scm.createSourceControl` (providing), Git API `state.workingTreeChanges` | Changed files summary | Wired via Git API |
| All | File watcher | `workspace.createFileSystemWatcher`, save events | Re-index on save | Wired (save) |

## Not accessible from stable API

- Other extensions' test results (Testing API is for providing
  tests, not reading the Test Explorer's state).
- Watch expressions and Variables UI state (DAP requests only).
- Problems panel rendering, Source Control view internals.
- Terminal output text of terminals the extension did not create
  (shell integration events exist, content is limited).

## Positioning

The extension's job is the visual layer: graph, lighting,
timeline, badges, panels. Execution, language intelligence,
source control, and debugging stay with VS Code and its
extensions. Every integration above is stable API, so forks
(VSCodium, Cursor, Antigravity, …) get the same behaviour.
