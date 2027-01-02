// Which side panel a selection gets, per tab and node kind.
// The rule from the approved mockup: only controls that apply to
// this node in this tab, never a dead button that refuses later.

import type { GraphMode } from "./types.js";
import type { DisplayKind } from "./scope.js";

export type PanelKind =
  | "probe" // Debug + function/method: inputs, run, result
  | "route" // Debug + route: handler chain, mock req/res probe
  | "handlers" // Debug + component/store: probeable functions inside
  | "about" // Edition, and Debug for external nodes
  | "performance"
  | "diff"
  | "group"; // group/file container summary

export function panelKindFor(
  mode: GraphMode, kind: DisplayKind,
): PanelKind {
  if (kind === "group" || kind === "file") {
    return mode === "diff" ? "diff" : "group";
  }
  switch (mode) {
    case "debug":
      if (kind === "function" || kind === "method") return "probe";
      if (kind === "route") return "route";
      if (kind === "component" || kind === "store") return "handlers";
      return "about";
    case "performance":
      return "performance";
    case "diff":
      return "diff";
    case "edition":
      return "about";
  }
}

// Default mock params for a route path: ":id" starts as "1" so the
// handler probe runs without typing first.
export function routeMockParams(routeName: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const segment of routeName.split("/")) {
    if (segment.startsWith(":") && segment.length > 1) {
      params[segment.slice(1)] = "1";
    }
  }
  return params;
}
