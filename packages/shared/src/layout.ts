// Layered tree layout: roots and entry points at the top, parents
// above children, one row per depth. Depth comes from a breadth-first
// walk along the wires; siblings are ordered by their parents'
// positions (barycenter) to keep wire crossings down.

export const NODE_WIDTH = 236;
export const NODE_HEIGHT = 148;
// Dotted canvas grid spacing; dragged nodes snap to it when shown.
export const GRID_SIZE = 22;

// Nearest grid coordinate, for snap-while-dragging.
export function snapToGrid(value: number, grid: number = GRID_SIZE): number {
  // NaN/Infinity (or a broken grid) snap to the origin instead of
  // poisoning every saved position downstream.
  if (!Number.isFinite(value) || !Number.isFinite(grid) || grid === 0) return 0;
  const snapped = Math.round(value / grid) * grid;
  return Number.isFinite(snapped) ? snapped : 0;
}
const GAP_X = 44;
const GAP_Y = 64;
const PADDING = 24;

export interface LayoutNode {
  id: string;
  name: string;
  entryPoint: boolean;
}

export interface LayoutWire {
  fromId: string;
  toId: string;
}

export interface Placed<T extends LayoutNode> {
  node: T;
  x: number;
  y: number;
  depth: number;
}

export interface Layout<T extends LayoutNode> {
  placed: Placed<T>[];
  width: number;
  height: number;
}

// Depth of each node: 0 for roots, +1 per wire step. Entry points and
// nodes nothing points at seed the walk, so a main file or parent
// component sits above what it uses. Cycles keep their first depth.
export function depthsById(
  nodes: LayoutNode[], wires: LayoutWire[],
): Map<string, number> {
  const ids = new Set(nodes.map((node) => node.id));
  const callees = new Map<string, string[]>();
  const hasCaller = new Set<string>();
  for (const wire of wires) {
    if (!ids.has(wire.fromId) || !ids.has(wire.toId)) continue;
    const list = callees.get(wire.fromId) ?? [];
    list.push(wire.toId);
    callees.set(wire.fromId, list);
    if (wire.fromId !== wire.toId) hasCaller.add(wire.toId);
  }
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
  // Uncalled entries and roots first. An entry something calls (a
  // route reached from the client, a child view) keeps its place
  // under its parent instead of jumping to the top row.
  for (const node of nodes) {
    if (node.entryPoint && !hasCaller.has(node.id)) seed(node.id);
  }
  drain();
  for (const node of nodes) if (!hasCaller.has(node.id)) seed(node.id);
  drain();
  for (const node of nodes) {
    seed(node.id);
    drain();
  }
  return depth;
}

export function layoutHierarchy<T extends LayoutNode>(
  nodes: T[], wires: LayoutWire[],
): Layout<T> {
  const depth = depthsById(nodes, wires);
  const rows = new Map<number, T[]>();
  for (const node of nodes) {
    const row = depth.get(node.id) ?? 0;
    const list = rows.get(row) ?? [];
    list.push(node);
    rows.set(row, list);
  }
  const parents = new Map<string, string[]>();
  for (const wire of wires) {
    const list = parents.get(wire.toId) ?? [];
    list.push(wire.fromId);
    parents.set(wire.toId, list);
  }

  // Order each row: entries first, then by average parent position,
  // then name. A few passes settle children under their parents.
  const order = new Map<string, number>();
  const sortedRows = [...rows.entries()].sort((a, b) => a[0] - b[0]);
  for (const [, row] of sortedRows) {
    row.sort((a, b) =>
      a.entryPoint === b.entryPoint
        ? a.name.localeCompare(b.name)
        : a.entryPoint ? -1 : 1);
    row.forEach((node, i) => order.set(node.id, i));
  }
  for (let pass = 0; pass < 3; pass += 1) {
    for (const [, row] of sortedRows) {
      const barycenter = (node: T) => {
        const positions = (parents.get(node.id) ?? [])
          .map((id) => order.get(id))
          .filter((value): value is number => value !== undefined);
        return positions.length === 0
          ? (order.get(node.id) ?? 0)
          : positions.reduce((sum, value) => sum + value, 0) / positions.length;
      };
      row.sort((a, b) =>
        barycenter(a) - barycenter(b) || a.name.localeCompare(b.name));
      row.forEach((node, i) => order.set(node.id, i));
    }
  }

  // Centre narrower rows under the widest row.
  const rowWidth = (count: number) =>
    count * NODE_WIDTH + Math.max(count - 1, 0) * GAP_X;
  const widest = Math.max(0, ...sortedRows.map(([, row]) => rowWidth(row.length)));
  const placed: Placed<T>[] = [];
  for (const [rowDepth, row] of sortedRows) {
    const offset = PADDING + (widest - rowWidth(row.length)) / 2;
    row.forEach((node, i) => {
      placed.push({
        node,
        x: offset + i * (NODE_WIDTH + GAP_X),
        y: PADDING + rowDepth * (NODE_HEIGHT + GAP_Y),
        depth: rowDepth,
      });
    });
  }
  const maxDepth = sortedRows.length === 0
    ? 0
    : sortedRows[sortedRows.length - 1][0];
  return {
    placed,
    width: PADDING * 2 + Math.max(widest, NODE_WIDTH),
    height: PADDING * 2 + (maxDepth + 1) * NODE_HEIGHT + maxDepth * GAP_Y,
  };
}
