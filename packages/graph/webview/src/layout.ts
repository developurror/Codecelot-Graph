// Hierarchy layout lives in shared so it is unit tested; this file
// re-exports it and keeps the chain helpers the webview uses.
import type { GraphIndex } from "../../../shared/src/types";

export {
  GRID_SIZE, NODE_HEIGHT, NODE_WIDTH, cardWidthFor,
  layoutHierarchy, snapToGrid, wirePath,
} from "../../../shared/src/layout";
export type { Layout, Placed } from "../../../shared/src/layout";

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
