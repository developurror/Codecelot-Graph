// Layered tree layout: roots and entry points at the top, parents
// above children, one row per depth. Depth comes from a breadth-first
// walk along the wires; siblings are ordered by their parents'
// positions (barycenter) to keep wire crossings down.

export const NODE_WIDTH = 236;
export const NODE_HEIGHT = 148;
export const NODE_MAX_WIDTH = 480;

// Responsive card width: enough room for the title on one
// line beside its icon, badges, and kind label, so names
// like onDeleted/dismiss never squash onto two lines.
// Estimated from character count (14px semibold title);
// ellipsis in CSS remains only for extreme names past the cap.
export function cardWidthFor(options: {
  name: string;
  kind: string;
  entryPoint?: boolean;
  // Extra header badges (breakpoint/hit count, diagnostics,
  // live) by their visible text; each takes pill room + a gap.
  // Uncounted badges were what ellipsized onDeleted/loadMore.
  badges?: string[];
}): number {
  if (options.kind === "external") return NODE_WIDTH;
  // 14px semibold averages wider than 8.4px/char once capitals
  // and wide letters count; measure generously, cap higher.
  const title = options.name.length * 9.2;
  const badgeRoom = (options.badges ?? []).reduce(
    (sum, badge) => sum + badge.length * 6.4 + 24, 0);
  const chrome = 24 /* padding */ + 26 /* icon+gaps */
    + options.kind.length * 6.8 + 26 /* kind pill */
    + (options.entryPoint ? 56 : 0) + badgeRoom;
  return Math.min(NODE_MAX_WIDTH,
    Math.max(NODE_WIDTH, Math.ceil(title + chrome)));
}

// Wire curve from parent bottom to child top. The line ends at
// the arrowhead BASE and approaches vertically: the last control
// point shares the end x, so the marker (tip at the target edge)
// aligns with the line instead of the line meeting the tip
// diagonally. Reciprocal offsets are already in x1/x2.
export const WIRE_ARROW_LENGTH = 11;
export function wirePath(
  x1: number, y1: number, x2: number, y2: number,
): { d: string; endX: number; endY: number; tipX: number; tipY: number } {
  const direction = y2 >= y1 ? 1 : -1;
  const endY = y2 - direction * WIRE_ARROW_LENGTH;
  const bend = Math.max(36, Math.abs(endY - y1) / 2);
  return {
    d: `M ${x1} ${y1} C ${x1} ${y1 + direction * bend}, `
      + `${x2} ${endY - direction * bend}, ${x2} ${endY}`,
    endX: x2, endY, tipX: x2, tipY: y2,
  };
}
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
  // Responsive card width; defaults to NODE_WIDTH.
  width?: number;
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
  width: number;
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

  // Centre narrower rows under the widest row. Cards carry
  // responsive widths, so rows sum real widths plus gaps.
  const widthOf = (node: T) => node.width ?? NODE_WIDTH;
  const rowWidth = (row: T[]) =>
    row.reduce((sum, node) => sum + widthOf(node), 0)
    + Math.max(row.length - 1, 0) * GAP_X;
  const widest = Math.max(0, ...sortedRows.map(([, row]) => rowWidth(row)));
  const placed: Placed<T>[] = [];
  for (const [rowDepth, row] of sortedRows) {
    let x = PADDING + (widest - rowWidth(row)) / 2;
    for (const node of row) {
      placed.push({
        node,
        x,
        y: PADDING + rowDepth * (NODE_HEIGHT + GAP_Y),
        depth: rowDepth,
        width: widthOf(node),
      });
      x += widthOf(node) + GAP_X;
    }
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
