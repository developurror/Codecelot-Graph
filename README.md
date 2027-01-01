# Codecelot Graph

A visual graph tool that maps and represents your code logic: navigate, debug, monitor call stacks and live performance in real time.

Codecelot Graph is a VS Code extension (also works in VS Code forks). It shows your project as a graph of code blocks and wires, with entry points and external callers, and lights up the involved nodes when you use your running app.

## What it does

- **Understand** code logic and behaviour as a visual map, with the graph as a navigation tool: click a node, the editor opens its definition.
- **Probe** a chain with typed mock inputs and see values per node.
- **Debug** with internal states, changes, and error highlighting on nodes and editor lines.
- **Audit performance** per node: call counts, self time, goals.
- **Diff** visually: changed nodes and affected callers.

## Layout

- `packages/graph` — the VS Code extension.
- `packages/fence` — specs, rules, and performance goals for agent work (CLI + MCP, coming after the graph).
- `packages/shared` — indexing, types, and formats shared by both.

## Licence

AGPL-3.0-or-later. Copyright (C) 2027 the developurror.
