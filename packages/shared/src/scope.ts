// Graph scopes: the same index viewed at app, folder, file, or
// component level. Each scope produces display nodes and wires;
// groups aggregate their members, outside connections become
// dashed edge stubs. Pure data in, pure data out, so it is testable.

import type { Confidence, GraphIndex, GraphNode } from "./types.js";

export type Scope =
  | { level: "app" }
  | { level: "folder"; path: string } // "" is the workspace root
  | { level: "file"; path: string }
  | { level: "component"; nodeId: string };

export type DisplayKind = GraphNode["kind"] | "group" | "file";

export interface DisplayNode {
  id: string;
  name: string;
  kind: DisplayKind;
  subtitle: string;
  entryPoint: boolean;
  sideEffects: string[];
  confidence: Confidence;
  // Real graph nodes this display node stands for.
  memberIds: string[];
  // Set when the display node is one real node (probe, reveal, diff).
  realNodeId?: string;
  // Scope a click drills into, when this node is a container or stub.
  drill?: Scope;
  // Outside the current scope: rendered dashed.
  edge?: boolean;
}

export interface DisplayWire {
  fromId: string;
  toId: string;
  count: number; // real wires aggregated into this one
  confidence: Confidence;
}

export interface ScopeView {
  nodes: DisplayNode[];
  wires: DisplayWire[];
}

export function scopeKey(scope: Scope): string {
  switch (scope.level) {
    case "app": return "app";
    case "folder": return `folder:${scope.path.replace(/\/+$/, "")}`;
    case "file": return `file:${scope.path}`;
    case "component": return `component:${scope.nodeId}`;
  }
}

// Breadcrumb trail from the app down to the current scope.
export function breadcrumbs(
  index: GraphIndex, scope: Scope,
): { label: string; scope: Scope }[] {
  const trail: { label: string; scope: Scope }[] = [
    { label: "App", scope: { level: "app" } },
  ];
  const addPath = (path: string, leaf: "folder" | "file") => {
    const parts = path.split("/").filter(Boolean);
    parts.forEach((part, i) => {
      const isLeaf = i === parts.length - 1;
      trail.push({
        label: part,
        scope: isLeaf && leaf === "file"
          ? { level: "file", path }
          : { level: "folder", path: parts.slice(0, i + 1).join("/") },
      });
    });
  };
  if (scope.level === "folder") addPath(scope.path, "folder");
  if (scope.level === "file") addPath(scope.path, "file");
  if (scope.level === "component") {
    const node = index.nodes.find((candidate) => candidate.id === scope.nodeId);
    if (node) {
      addPath(node.range.file, "file");
      trail.push({ label: node.name, scope });
    }
  }
  return trail;
}

const ROOT_KEY = "\u0000root";

function folderOf(file: string): string {
  const slash = file.lastIndexOf("/");
  return slash === -1 ? "" : file.slice(0, slash);
}

function baseName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

// Aggregate real wires onto display nodes. Wires inside one display
// node are dropped; parallel wires merge into a counted wire.
function aggregateWires(
  index: GraphIndex,
  ownerOf: (nodeId: string) => string | undefined,
): DisplayWire[] {
  const merged = new Map<string, DisplayWire>();
  for (const wire of index.wires) {
    const fromId = ownerOf(wire.fromId);
    const toId = ownerOf(wire.toId);
    if (!fromId || !toId || fromId === toId) continue;
    const key = `${fromId}\u0000${toId}`;
    const existing = merged.get(key);
    if (existing) {
      existing.count += 1;
      if (wire.confidence === "resolved") existing.confidence = "resolved";
    } else {
      merged.set(key, { fromId, toId, count: 1, confidence: wire.confidence });
    }
  }
  return [...merged.values()];
}

function groupNode(
  id: string, name: string, kind: DisplayKind, members: GraphNode[],
  drill: Scope | undefined, edge = false,
): DisplayNode {
  const files = new Set(members.map((node) => node.range.file));
  return {
    id,
    name,
    kind,
    subtitle: `${members.length} node(s) · ${files.size} file(s)`,
    entryPoint: members.some((node) => node.entryPoint),
    sideEffects: [...new Set(members.flatMap((node) => node.sideEffects))],
    confidence: "resolved",
    memberIds: members.map((node) => node.id),
    drill,
    edge: edge || undefined,
  };
}

function realNode(node: GraphNode, edge = false): DisplayNode {
  return {
    id: node.id,
    name: node.name,
    kind: node.kind,
    subtitle: `${node.range.file}:${node.range.startLine}`,
    entryPoint: node.entryPoint,
    sideEffects: node.sideEffects,
    confidence: node.confidence,
    memberIds: [node.id],
    realNodeId: node.id,
    drill: edge
      ? node.kind === "component"
        ? { level: "component", nodeId: node.id }
        : { level: "file", path: node.range.file }
      : undefined,
    edge: edge || undefined,
  };
}

// App scope: one group per top-level folder, wires aggregated.
function appView(index: GraphIndex): ScopeView {
  const groups = new Map<string, GraphNode[]>();
  for (const node of index.nodes) {
    const top = node.range.file.split("/")[0] ?? "";
    // Root files group under a sentinel key a real folder named
    // "(root)" can never collide with; the label stays "(root)".
    const key = node.range.file.includes("/") ? top : ROOT_KEY;
    const list = groups.get(key) ?? [];
    list.push(node);
    groups.set(key, list);
  }
  const nodes = [...groups.entries()].map(([key, members]) =>
    groupNode(`group:${key}`, key === ROOT_KEY ? "(root)" : key,
      "group", members,
      { level: "folder", path: key === ROOT_KEY ? "" : key }));
  const owner = new Map<string, string>();
  for (const node of nodes) for (const id of node.memberIds) owner.set(id, node.id);
  return { nodes, wires: aggregateWires(index, (id) => owner.get(id)) };
}

// Folder scope: subfolders and files inside the folder; everything a
// wire touches outside becomes one dashed stub per outside folder.
function folderView(index: GraphIndex, rawPath: string): ScopeView {
  const path = rawPath.replace(/\/+$/, "");
  const prefix = path === "" ? "" : `${path}/`;
  const containers = new Map<string, { node: DisplayNode; members: GraphNode[] }>();
  const owner = new Map<string, string>();
  const ensure = (
    id: string, name: string, kind: DisplayKind,
    drill: Scope | undefined, edge: boolean,
  ) => {
    let entry = containers.get(id);
    if (!entry) {
      entry = { node: groupNode(id, name, kind, [], drill, edge), members: [] };
      containers.set(id, entry);
    }
    return entry;
  };

  for (const node of index.nodes) {
    const file = node.range.file;
    if (prefix === "" || file.startsWith(prefix)) {
      const rest = file.slice(prefix.length);
      const parts = rest.split("/");
      if (parts.length > 1) {
        const sub = prefix + parts[0];
        const entry = ensure(`group:${sub}`, parts[0], "group",
          { level: "folder", path: sub }, false);
        entry.members.push(node);
        owner.set(node.id, entry.node.id);
      } else {
        const entry = ensure(`file:${file}`, baseName(file), "file",
          { level: "file", path: file }, false);
        entry.members.push(node);
        owner.set(node.id, entry.node.id);
      }
    }
  }
  // Outside stubs only for nodes a wire actually connects to inside.
  const inside = new Set(owner.keys());
  const nodeById = new Map(index.nodes.map((node) => [node.id, node]));
  for (const wire of index.wires) {
    for (const [insideId, outsideId] of
      [[wire.fromId, wire.toId], [wire.toId, wire.fromId]] as const) {
      if (!inside.has(insideId) || inside.has(outsideId) || owner.has(outsideId)) continue;
      const outside = nodeById.get(outsideId);
      if (!outside) continue;
      const folder = folderOf(outside.range.file);
      const entry = ensure(`edge:${folder || ROOT_KEY}`,
        folder === "" ? "(root)" : folder, "group",
        { level: "folder", path: folder }, true);
      entry.members.push(outside);
      owner.set(outsideId, entry.node.id);
    }
  }
  const nodes = [...containers.values()].map(({ node, members }) => ({
    ...node,
    subtitle: `${members.length} node(s) · ${
      new Set(members.map((member) => member.range.file)).size} file(s)`,
    entryPoint: members.some((member) => member.entryPoint),
    sideEffects: [...new Set(members.flatMap((member) => member.sideEffects))],
    memberIds: members.map((member) => member.id),
  }));
  return { nodes, wires: aggregateWires(index, (id) => owner.get(id)) };
}

// File and component scopes share a shape: a set of real nodes shown
// directly, plus their outside neighbours as dashed edge nodes.
function neighbourhoodView(index: GraphIndex, insideIds: Set<string>): ScopeView {
  const byId = new Map(index.nodes.map((node) => [node.id, node]));
  const shown = new Set(insideIds);
  for (const wire of index.wires) {
    if (insideIds.has(wire.fromId)) shown.add(wire.toId);
    if (insideIds.has(wire.toId)) shown.add(wire.fromId);
  }
  const nodes = [...shown]
    .map((id) => byId.get(id))
    .filter((node): node is GraphNode => node !== undefined)
    .map((node) => realNode(node, !insideIds.has(node.id)));
  return {
    nodes,
    wires: aggregateWires(index, (id) => (shown.has(id) ? id : undefined)),
  };
}

export function buildScopeView(index: GraphIndex, scope: Scope): ScopeView {
  switch (scope.level) {
    case "app":
      return appView(index);
    case "folder":
      return folderView(index, scope.path);
    case "file":
      return neighbourhoodView(index, new Set(
        index.nodes.filter((node) => node.range.file === scope.path)
          .map((node) => node.id)));
    case "component": {
      const component = index.nodes.find((node) => node.id === scope.nodeId);
      if (!component) return { nodes: [], wires: [] };
      // The component, everything defined beside it in its file
      // (handlers, helpers), and neighbours outside as edge stubs.
      return neighbourhoodView(index, new Set(
        index.nodes.filter((node) => node.range.file === component.range.file)
          .map((node) => node.id)));
    }
  }
}
