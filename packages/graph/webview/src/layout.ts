// Simple layered layout: entry points on the left, callees to the right.
// Depth comes from a breadth-first walk along the wires.
import type { GraphIndex, GraphNode } from "../../../shared/src/types";

export const NODE_WIDTH = 224;
export const NODE_HEIGHT = 124;
const GAP_X = 72;
const GAP_Y = 28;
const PADDING = 24;

export interface PlacedNode {
  node: GraphNode;
  x: number;
  y: number;
}

export interface Layout {
  placed: PlacedNode[];
  width: number;
  height: number;
}

// Outgoing neighbours per node id.
export function calleesById(index: GraphIndex): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const wire of index.wires) {
    const list = map.get(wire.fromId) ?? [];
    list.push(wire.toId);
    map.set(wire.fromId, list);
  }
  return map;
}

// Depth of each node: 0 for entry points, +1 per call step.
// Disconnected parts start again at 0, so external nodes sit on the left.
function depthsById(index: GraphIndex): Map<string, number> {
  const callees = calleesById(index);
  const depth = new Map<string, number>();
  const queue: string[] = [];

  const seed = (id: string) => {
    if (!depth.has(id)) {
      depth.set(id, 0);
      queue.push(id);
    }
  };

  const drain = () => {
    while (queue.length > 0) {
      const id = queue.shift() as string;
      for (const next of callees.get(id) ?? []) {
        if (!depth.has(next)) {
          depth.set(next, (depth.get(id) ?? 0) + 1);
          queue.push(next);
        }
      }
    }
  };

  for (const node of index.nodes) {
    if (node.entryPoint) seed(node.id);
  }
  drain();
  // Anything not reached (external callers, disconnected code) starts left.
  for (const node of index.nodes) {
    seed(node.id);
    drain();
  }
  return depth;
}

export function layoutGraph(index: GraphIndex): Layout {
  const depth = depthsById(index);
  const columns = new Map<number, GraphNode[]>();
  for (const node of index.nodes) {
    const column = depth.get(node.id) ?? 0;
    const list = columns.get(column) ?? [];
    list.push(node);
    columns.set(column, list);
  }

  const placed: PlacedNode[] = [];
  let maxRows = 0;
  let maxColumn = 0;
  for (const [column, nodes] of [...columns.entries()].sort((a, b) => a[0] - b[0])) {
    // Entry points first in a column, then alphabetical.
    nodes.sort((a, b) =>
      a.entryPoint === b.entryPoint ? a.name.localeCompare(b.name) : a.entryPoint ? -1 : 1,
    );
    maxRows = Math.max(maxRows, nodes.length);
    maxColumn = Math.max(maxColumn, column);
    nodes.forEach((node, row) => {
      placed.push({
        node,
        x: PADDING + column * (NODE_WIDTH + GAP_X),
        y: PADDING + row * (NODE_HEIGHT + GAP_Y),
      });
    });
  }

  return {
    placed,
    width: PADDING * 2 + (maxColumn + 1) * NODE_WIDTH + maxColumn * GAP_X,
    height: PADDING * 2 + Math.max(maxRows, 1) * NODE_HEIGHT + Math.max(maxRows - 1, 0) * GAP_Y,
  };
}

// The chain through a node: everything that calls it and everything it calls.
// Used to dim the rest of the graph when a node is focused.
export function chainOf(index: GraphIndex, nodeId: string): Set<string> {
  const chain = new Set<string>([nodeId]);
  const walk = (start: string, next: (id: string) => string[]) => {
    const queue = [start];
    while (queue.length > 0) {
      const id = queue.shift() as string;
      for (const neighbour of next(id)) {
        if (!chain.has(neighbour)) {
          chain.add(neighbour);
          queue.push(neighbour);
        }
      }
    }
  };
  const callees = calleesById(index);
  const callers = new Map<string, string[]>();
  for (const wire of index.wires) {
    const list = callers.get(wire.toId) ?? [];
    list.push(wire.fromId);
    callers.set(wire.toId, list);
  }
  walk(nodeId, (id) => callees.get(id) ?? []);
  walk(nodeId, (id) => callers.get(id) ?? []);
  return chain;
}

// Breadth-first order of nodes reachable from an entry, entry first.
// Used to light a probe chain in call order.
export function callOrder(index: GraphIndex, entryId: string): string[] {
  const callees = calleesById(index);
  const order: string[] = [];
  const seen = new Set<string>();
  const queue = [entryId];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(id);
    queue.push(...(callees.get(id) ?? []));
  }
  return order;
}
