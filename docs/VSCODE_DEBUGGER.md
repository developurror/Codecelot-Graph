# VS Code debugger surfaces

Make Visual Studio Code more visual: the graph visualizes the
debugger VS Code already has, instead of reinventing one. Our own
CDP live mode stays for quick attach with no launch configuration;
when the user runs their own launch/attach configuration, the
graph reacts to that session.

## What stable API exposes

| Surface | API | Graph use |
| --- | --- | --- |
| Session lifecycle | `vscode.debug.onDidStartDebugSession`, `onDidTerminateDebugSession`, `onDidChangeActiveDebugSession`, `activeDebugSession` | Toast on session start; know a session exists |
| DAP traffic (read-only) | `registerDebugAdapterTrackerFactory("*", …)` → `onDidSendMessage` | `stopped` events light stack nodes + timeline events |
| Stack/scopes/variables | `DebugSession.customRequest("stackTrace" / "scopes" / "variables" / "evaluate")` | Map frames to nodes; top-frame locals as tracked values |
| Breakpoints | `vscode.debug.breakpoints`, `onDidChangeBreakpoints`, `addBreakpoints`, `removeBreakpoints`, `SourceBreakpoint`, `FunctionBreakpoint` | Badge counts on nodes; panel toggles a breakpoint at the node body |
| Active frame | `vscode.debug.activeStackItem`, `onDidChangeActiveStackItem` | Available; not yet wired (tracker covers stops) |
| Launch configs | `debug.startDebugging`, `registerDebugConfigurationProvider`, `.vscode/launch.json` | Available; user starts sessions their way for now |
| Debug console | `vscode.debug.activeDebugConsole.appendLine` | Available; graph keeps its own toast |
| Custom events | `onDidReceiveDebugSessionCustomEvent` | Adapter-specific; unused |

## What it does not expose

- No API to read or render the Variables/Watch UI state; values
  come only through DAP `scopes`/`variables` requests, which is
  what the tracker path uses. Watch expressions the user typed
  are not readable.
- No API to step/continue/pause another session's threads
  directly; DAP requests through `customRequest` are possible
  but stepping stays in VS Code's own toolbar by design.
- No breakpoint "hit" event; hits arrive as DAP `stopped`
  events with `reason: "breakpoint"`.
- Tracker messages are read-only observation; requests cannot
  be modified or blocked from a tracker.

## Mapping into the graph

- `stopped` → `stackTrace` → frames mapped by file/line to
  nodes (smallest containing range) → lit in order, one timeline
  event per frame node, top frame carries capped/redacted locals.
- Editor breakpoints → counted per containing node → red badge
  on the card, count in the side panel, toggle from the panel
  writes back through `addBreakpoints`/`removeBreakpoints`.
- Variables, watch, call stack, stepping: VS Code Run and
  Debug view, linked by the toast text, never duplicated.

No proposed APIs are used; everything above is stable
`vscode.debug` surface, so forks get the same behaviour.
