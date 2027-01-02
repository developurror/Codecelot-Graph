// Copy-diagnostics blob: one sanitized text block Semy can paste
// when live lighting misbehaves, instead of screenshots alone.
// Relative paths only, secrets redacted, counts over content.

import { redactSecrets } from "./redact.ts";
import type { GraphIndex, WebviewDiagnostics } from "./types.js";

export interface DiagnosticHit {
  atMillis: number;
  side: string;
  nodeId: string;
  label?: string;
  // Set when the armed id was stale and got remapped (below).
  resolvedFrom?: string;
  knownInIndex: boolean;
}

// Strip absolute paths and secrets from diagnostic text. Node
// ids are workspace-relative (client/src/api.ts#feed) and stay.
export function sanitizeDiagnosticText(
  text: string, roots: readonly string[] = [],
): string {
  let out = redactSecrets(text);
  for (const root of roots) {
    if (root) out = out.split(root).join("<workspace>");
  }
  out = out
    .replace(/\/home\/[^/\s"']+/g, "~")
    .replace(/\/Users\/[^/\s"']+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"']+/g, "~")
    // Any remaining absolute unix path keeps only its tail.
    .replace(/(^|[\s"'(=])\/(?:[\w.@-]+\/)+([\w.@-]+)/g, "$1…/$2");
  return out;
}

// A hit can carry a stale node id: armed logpoints embed the id
// from arm time, and a re-index after an edit can change it
// (duplicate-name ids carry a @line suffix that shifts when
// lines move; renames change the name part). The timeline still
// records the hit, but litDisplayState matches member ids
// exactly, so the card never flashes -- frontend dud with a
// healthy timeline. Resolve against the current index: exact,
// then same file+name ignoring the @line suffix (nearest line),
// then same file+name parsed from the id.
export function resolveLiveNodeId(
  index: GraphIndex, nodeId: string,
): { nodeId: string; remapped: boolean } {
  if (index.nodes.some((node) => node.id === nodeId)) {
    return { nodeId, remapped: false };
  }
  const suffix = /@(\d+)(?::\d+)?$/.exec(nodeId);
  const base = suffix ? nodeId.slice(0, suffix.index) : nodeId;
  const wantedLine = suffix ? Number(suffix[1]) : undefined;
  let candidates = index.nodes.filter(
    (node) => node.id === base || node.id.startsWith(`${base}@`));
  if (!candidates.length) {
    const hash = base.lastIndexOf("#");
    if (hash > 0) {
      const file = base.slice(0, hash);
      const name = base.slice(hash + 1).replace(/^(?:route:)/, "");
      candidates = index.nodes.filter(
        (node) => node.range.file === file && node.name === name);
    }
  }
  if (!candidates.length) return { nodeId, remapped: false };
  const best = wantedLine === undefined ? candidates[0]
    : [...candidates].sort((a, b) =>
      Math.abs(a.range.startLine - wantedLine)
      - Math.abs(b.range.startLine - wantedLine))[0];
  return { nodeId: best.id, remapped: best.id !== nodeId };
}

// App-scope client group membership vs the armed frontend ids:
// the exact mapping litDisplayState relies on for the group flash.
export function clientGroupMapping(
  index: GraphIndex, armedIds: ReadonlySet<string>,
): {
  groupMembers: number;
  armed: number;
  armedInGroup: number;
  armedMissingFromIndex: string[];
  armedOutsideGroup: string[];
  memberSample: string[];
} {
  const members = index.nodes.filter(
    (node) => node.range.file.split("/")[0] === "client");
  const memberIds = new Set(members.map((node) => node.id));
  const indexIds = new Set(index.nodes.map((node) => node.id));
  const armed = [...armedIds];
  return {
    groupMembers: members.length,
    armed: armed.length,
    armedInGroup: armed.filter((id) => memberIds.has(id)).length,
    armedMissingFromIndex: armed.filter((id) => !indexIds.has(id)),
    armedOutsideGroup: armed.filter(
      (id) => indexIds.has(id) && !memberIds.has(id)),
    memberSample: members.slice(0, 8).map((node) => node.id),
  };
}

export function summarizeHits(hits: readonly DiagnosticHit[]): {
  bySide: Record<string, number>;
  byNode: { nodeId: string; side: string; count: number }[];
  remapped: number;
  unknown: number;
} {
  const bySide: Record<string, number> = {};
  const byNode = new Map<string, { nodeId: string; side: string; count: number }>();
  let remapped = 0;
  let unknown = 0;
  for (const hit of hits) {
    bySide[hit.side] = (bySide[hit.side] ?? 0) + 1;
    const key = `${hit.side} ${hit.nodeId}`;
    const entry = byNode.get(key)
      ?? { nodeId: hit.nodeId, side: hit.side, count: 0 };
    entry.count += 1;
    byNode.set(key, entry);
    if (hit.resolvedFrom) remapped += 1;
    if (!hit.knownInIndex) unknown += 1;
  }
  return {
    bySide, remapped, unknown,
    byNode: [...byNode.values()]
      .sort((a, b) => b.count - a.count).slice(0, 20),
  };
}

export interface DiagnosticsInput {
  extensionVersion: string;
  generatedAt: string;
  settings: Record<string, unknown>;
  live: Record<string, { running: boolean; failed?: boolean; note: string }>;
  armedCounts: Record<string, string>;
  indexNodes: number;
  indexWires: number;
  indexRefreshes: number;
  clientGroup: ReturnType<typeof clientGroupMapping> | undefined;
  logpointSummary: string;
  hits: DiagnosticHit[];
  droppedByCooldown: number;
  errors: string[];
  webviews: WebviewDiagnostics[];
  roots?: readonly string[];
}

export function formatDiagnostics(input: DiagnosticsInput): string {
  const clean = (text: string) =>
    sanitizeDiagnosticText(text, input.roots ?? []);
  const summary = summarizeHits(input.hits);
  const lines: string[] = [
    "Codecelot Graph diagnostics",
    `generated: ${input.generatedAt}`,
    `extension version: ${input.extensionVersion}`,
    `index: ${input.indexNodes} node(s), ${input.indexWires} wire(s), ` +
      `${input.indexRefreshes} refresh(es) this session`,
    "",
    "settings (relevant only):",
    ...Object.entries(input.settings)
      .map(([key, value]) => `  ${key}: ${clean(String(value))}`),
    "",
    "live sides:",
    ...Object.entries(input.live).map(([side, state]) =>
      `  ${side}: running=${state.running} failed=${!!state.failed} ` +
      `armed=${input.armedCounts[side] ?? "?"} note=${clean(state.note || "(none)")}`),
    "",
    `frontend logpoints: ${input.logpointSummary}`,
    "",
    "client group mapping (App scope):",
  ];
  if (input.clientGroup) {
    const group = input.clientGroup;
    lines.push(
      `  members=${group.groupMembers} armed=${group.armed} ` +
        `armedInGroup=${group.armedInGroup}`,
      `  armedMissingFromIndex (${group.armedMissingFromIndex.length}): ` +
        (group.armedMissingFromIndex.slice(0, 10).join(", ") || "none"),
      `  armedOutsideGroup (${group.armedOutsideGroup.length}): ` +
        (group.armedOutsideGroup.slice(0, 10).join(", ") || "none"),
      `  member sample: ${group.memberSample.join(", ")}`,
    );
  } else {
    lines.push("  (no index)");
  }
  lines.push(
    "",
    `host hits posted: ${input.hits.length} total, ` +
      `by side ${JSON.stringify(summary.bySide)}, ` +
      `remapped stale ids=${summary.remapped}, ` +
      `unknown in index=${summary.unknown}, ` +
      `dropped by cooldown=${input.droppedByCooldown}`,
    "  top nodes:",
    ...summary.byNode.map((entry) =>
      `    ${entry.side} ${clean(entry.nodeId)} x${entry.count}`),
    "  latest 20:",
    ...input.hits.slice(-20).map((hit) =>
      `    ${new Date(hit.atMillis).toISOString()} ${hit.side} ` +
      `${clean(hit.nodeId)}${hit.label ? ` (${hit.label})` : ""}` +
      `${hit.resolvedFrom ? ` remapped-from=${clean(hit.resolvedFrom)}` : ""}` +
      `${hit.knownInIndex ? "" : " UNKNOWN-IN-INDEX"}`),
    "",
    `webview surface(s) reporting: ${input.webviews.length}`,
  );
  input.webviews.forEach((view, at) => {
    lines.push(
      `  [${at}] mode=${view.mode} scope=${clean(view.scope)} ` +
        `settingsOpen=${view.settingsOpen} ` +
        `highlightMs=${view.highlightDurationMs} ` +
        `liveRunning=${view.liveRunning} scrub=${view.scrubIndex}`,
      `      viewport=${view.viewport} hidden=${view.hidden} ` +
        `renders=${view.renderCount} acks=${view.ackCount}`,
      `      index=${view.indexNodes} node(s)/${view.indexWires} wire(s) ` +
        `timeline=${view.timelineTotal} ` +
        `bySide=${JSON.stringify(view.timelineBySide)}`,
      `      liveHits=${view.liveHitTotal} over ${view.liveHitNodes} node(s), ` +
        `unknownHitIds=${view.unknownHitIds.length}` +
        (view.unknownHitIds.length
          ? `: ${view.unknownHitIds.slice(0, 10).map(clean).join(", ")}` : ""),
      `      litEntries now=${view.litEntries.length}` +
        (view.litEntries.length
          ? `: ${view.litEntries.slice(0, 10)
            .map((entry) => `${clean(entry.nodeId)}#${entry.seq}(${entry.msLeft}ms)`)
            .join(", ")}` : ""),
      `      flash overlay mounts=${view.flashMounts} ` +
        `latest=${clean(view.flashMountLatest || "(none)")}`,
      "      visible displays:",
      ...view.visibleDisplays.map((display) =>
        `        ${clean(display.id)} "${clean(display.name)}" ` +
        `${display.kind} members=${display.members} lit=${display.lit} ` +
        `litSeq=${display.litSeq} sample=${display.memberSample.map(clean).join(",")}`),
      ...(view.errors.length
        ? [`      webview errors: ${view.errors.slice(-5).map(clean).join(" | ")}`]
        : []),
    );
  });
  lines.push(
    "",
    "host errors (latest):",
    ...(input.errors.length
      ? input.errors.slice(-10).map((error) => `  ${clean(error)}`)
      : ["  none"]),
  );
  return lines.join("\n");
}
