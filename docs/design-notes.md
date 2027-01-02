# Design notes

- Positioning: make Visual Studio Code more visual. The graph is a
  visualisation layer over VS Code's own debugger, language
  servers, Git, and diagnostics — complement, not duplicate.
  See docs/VSCODE_DEBUGGER.md and docs/VSCODE_SURFACES.md.

- Human-first. AI use is fully optional, never required.
- Honest labels: guessed or unresolved connections say so; not checked never counts as pass.
- The editor and graph need no Docker. An agent that edits or runs commands stays in a container sandbox.
- Provider-agnostic open surfaces first. No vendor lock-in.
- UI mockup first: design and agree the interface before building it.
- VS Code Codicons for icons; follow the user's theme.
