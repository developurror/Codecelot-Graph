// Graph settings shared by host and webview. One shape, validated
// in one place, so the Settings tab cannot write values the host
// would not accept from settings.json either.

export interface GraphSettings {
  // Main feature switch: graph lighting/timeline from VS Code
  // debug sessions plus armed frontend logpoints. Off leaves
  // the regular VS Code debugger completely untouched; graph,
  // probe, and diff keep working.
  visualDebugger: boolean;
  // How long a live/probe hit flash stays visible, 0.1-1.0s.
  highlightDurationMs: number;
  gridOn: boolean;
  hideFilteredDefault: boolean;
  liveRunSource: "auto" | "package" | "compose" | "command" | "browser";
  // Configured live sides: Start live starts every configured
  // side together; the picker stays a one-run override.
  liveBackendSource:
    "auto" | "compose" | "package" | "command" | "attach" | "off";
  liveFrontendSource: "off" | "browser" | "browserAttach" | "browserCdp";
  liveComposeFile: string;
  liveComposeService: string;
  livePackageScript: string;
  liveCommand: string;
  liveAttachUrl: string;
  liveBrowserUrl: string;
  liveBrowserKind:
    "chrome" | "edge" | "opera" | "brave" | "chromium" | "firefox";
  liveBrowserExecutable: string;
  liveBrowserDebugType: string;
  liveBrowserWebRoot: string;
  liveBrowserCdpUrl: string;
  // Debugger port for Browser attach (running instance):
  // 6000 is Firefox; Chromium attach uses 9222 unless changed.
  liveBrowserAttachPort: number;
  // Browser attach: when nothing listens on the debugger port,
  // the extension launches the browser with its debugger
  // server flag itself instead of asking for a terminal.
  liveBrowserAutoLaunch: boolean;
  probeTimeoutMs: number;
  mockDefaultView: "form" | "json";
}

export const DEFAULT_SETTINGS: GraphSettings = {
  visualDebugger: true,
  highlightDurationMs: 600,
  gridOn: true,
  hideFilteredDefault: true,
  liveRunSource: "auto",
  liveBackendSource: "auto",
  liveFrontendSource: "off",
  liveComposeFile: "",
  liveComposeService: "",
  livePackageScript: "",
  liveCommand: "node src/server.ts",
  liveAttachUrl: "http://127.0.0.1:9229",
  liveBrowserUrl: "http://localhost:3000",
  liveBrowserKind: "chrome",
  liveBrowserExecutable: "",
  liveBrowserDebugType: "chrome",
  liveBrowserWebRoot: "",
  liveBrowserCdpUrl: "http://127.0.0.1:9222",
  liveBrowserAttachPort: 6000,
  liveBrowserAutoLaunch: true,
  probeTimeoutMs: 5000,
  mockDefaultView: "form",
};

export const HIGHLIGHT_DURATION_MIN_MS = 100;
export const HIGHLIGHT_DURATION_MAX_MS = 1000;
export const HIGHLIGHT_DURATION_STEP_MS = 100;

// Clamp to 0.1-1.0s on 0.1s steps; non-finite falls to default.
export function clampHighlightDurationMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_SETTINGS.highlightDurationMs;
  }
  const stepped = Math.round(value / HIGHLIGHT_DURATION_STEP_MS)
    * HIGHLIGHT_DURATION_STEP_MS;
  return Math.min(HIGHLIGHT_DURATION_MAX_MS,
    Math.max(HIGHLIGHT_DURATION_MIN_MS, stepped));
}

export const PROBE_TIMEOUT_MIN_MS = 500;
export const PROBE_TIMEOUT_MAX_MS = 60000;

const STRING_KEYS = [
  "liveComposeFile", "liveComposeService", "livePackageScript",
  "liveCommand", "liveAttachUrl", "liveBrowserUrl",
  "liveBrowserExecutable", "liveBrowserDebugType",
  "liveBrowserWebRoot", "liveBrowserCdpUrl",
] as const;

// Validate one setting update from the webview. Returns the value
// to store, or undefined when the key/value pair is not accepted.
export function validateSetting(
  key: string, value: unknown,
): { key: keyof GraphSettings; value: GraphSettings[keyof GraphSettings] } | undefined {
  switch (key) {
    case "visualDebugger":
    case "gridOn":
    case "hideFilteredDefault":
    case "liveBrowserAutoLaunch":
      return typeof value === "boolean" ? { key, value } : undefined;
    case "liveRunSource":
      return value === "auto" || value === "package"
        || value === "compose" || value === "command" || value === "browser"
        ? { key, value } : undefined;
    case "liveBackendSource":
      return ["auto", "compose", "package", "command", "attach", "off"]
        .includes(value as string) ? { key, value } as never : undefined;
    case "liveBrowserKind":
      return ["chrome", "edge", "opera", "brave", "chromium", "firefox"]
        .includes(value as string) ? { key, value } as never : undefined;
    case "liveFrontendSource":
      return ["off", "browser", "browserAttach", "browserCdp"].includes(value as string)
        ? { key, value } as never : undefined;
    case "mockDefaultView":
      return value === "form" || value === "json"
        ? { key, value } : undefined;
    case "liveBrowserAttachPort": {
      if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
      const clamped = Math.min(65535, Math.max(1, Math.round(value)));
      return { key, value: clamped };
    }
    case "highlightDurationMs":
      return typeof value === "number" && Number.isFinite(value)
        ? { key, value: clampHighlightDurationMs(value) } : undefined;
    case "probeTimeoutMs": {
      if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
      const clamped = Math.min(
        PROBE_TIMEOUT_MAX_MS, Math.max(PROBE_TIMEOUT_MIN_MS, Math.round(value)));
      return { key, value: clamped };
    }
    default:
      if ((STRING_KEYS as readonly string[]).includes(key)
        && typeof value === "string" && value.length <= 500) {
        return { key: key as keyof GraphSettings, value };
      }
      return undefined;
  }
}

// Merge raw config values over the defaults, dropping anything
// invalid instead of trusting settings.json blindly.
export function normalizeSettings(raw: Partial<Record<string, unknown>>): GraphSettings {
  const settings = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (!(key in raw)) continue;
    const valid = validateSetting(key, raw[key]);
    if (valid) {
      (settings as Record<string, unknown>)[valid.key] = valid.value;
    }
  }
  // Migration from the single liveRunSource: it named one side,
  // so it becomes that side's configured source.
  if (!("liveBackendSource" in raw) && !("liveFrontendSource" in raw)) {
    if (settings.liveRunSource === "browser") {
      settings.liveFrontendSource = "browser";
      settings.liveBackendSource = "off";
    } else if (settings.liveRunSource !== "auto") {
      settings.liveBackendSource = settings.liveRunSource;
    }
  }
  return settings;
}
