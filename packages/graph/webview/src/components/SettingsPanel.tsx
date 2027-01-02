// Settings tab: same hierarchy as Edition/Debug/Performance/Diff.
// Rows are label + description + control; changes go to the host,
// which writes workspace configuration and broadcasts the result.
import { useEffect, useState } from "react";
import type { GraphSettings } from "../../../../shared/src/types";
import {
  clampHighlightDurationMs, HIGHLIGHT_DURATION_MAX_MS,
  HIGHLIGHT_DURATION_MIN_MS, HIGHLIGHT_DURATION_STEP_MS,
} from "../../../../shared/src/settings";

interface Props {
  settings: GraphSettings;
  onUpdate: (key: keyof GraphSettings, value: unknown) => void;
  liveSessions?: Record<"backend" | "frontend",
    { running: boolean; failed?: boolean; note: string }>;
  onStopSide?: (side: "backend" | "frontend") => void;
}

function Row({ label, description, children }: {
  label: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <div className="settings-row">
      <div className="settings-row-text">
        <span className="settings-row-label">{label}</span>
        <span className="settings-row-description">{description}</span>
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}

function Toggle({ on, label, onChange }: {
  on: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      className={on ? "toolbar-button toolbar-button-active" : "toolbar-button"}
      aria-pressed={on}
      title={label}
      onClick={() => onChange(!on)}
    >
      {on ? "On" : "Off"}
    </button>
  );
}

export function SettingsPanel({ settings, onUpdate, liveSessions, onStopSide }: Props) {
  // Slider shows locally while dragging; commit on release so
  // workspace config is written once per adjustment.
  const [highlightMs, setHighlightMs] = useState(
    clampHighlightDurationMs(settings.highlightDurationMs));
  useEffect(() => {
    setHighlightMs(clampHighlightDurationMs(settings.highlightDurationMs));
  }, [settings.highlightDurationMs]);
  const text = (
    key: "liveComposeFile" | "liveComposeService" | "livePackageScript"
      | "liveCommand" | "liveAttachUrl" | "liveBrowserUrl"
      | "liveBrowserExecutable" | "liveBrowserDebugType"
      | "liveBrowserWebRoot"
      | "liveBrowserCdpUrl",
    placeholder: string,
  ) => (
    <input
      type="text"
      className="settings-input"
      defaultValue={settings[key]}
      placeholder={placeholder}
      key={settings[key]}
      onBlur={(event) => {
        if (event.target.value !== settings[key]) {
          onUpdate(key, event.target.value);
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );

  return (
    <div className="settings-panel">
      <h2 className="settings-heading settings-heading-graph">
        <span className="codicon codicon-symbol-misc" aria-hidden="true" /> Graph
      </h2>
      <Row label="Dotted grid" description="Snap nodes to the grid while dragging">
        <Toggle
          on={settings.gridOn}
          label="Toggle dotted grid"
          onChange={(next) => onUpdate("gridOn", next)}
        />
      </Row>
      <Row
        label="Highlight duration"
        description="How long a live or probe hit flash stays visible"
      >
        <span className="settings-slider">
          <input
            type="range"
            min={HIGHLIGHT_DURATION_MIN_MS}
            max={HIGHLIGHT_DURATION_MAX_MS}
            step={HIGHLIGHT_DURATION_STEP_MS}
            value={highlightMs}
            aria-label="Highlight duration in seconds"
            onChange={(event) => setHighlightMs(
              clampHighlightDurationMs(Number(event.target.value)))}
            onMouseUp={() => onUpdate("highlightDurationMs", highlightMs)}
            onTouchEnd={() => onUpdate("highlightDurationMs", highlightMs)}
            onKeyUp={() => onUpdate("highlightDurationMs", highlightMs)}
            onBlur={() => {
              if (highlightMs !== settings.highlightDurationMs) {
                onUpdate("highlightDurationMs", highlightMs);
              }
            }}
          />
          <span className="settings-slider-value">
            {(highlightMs / 1000).toFixed(1)}s
          </span>
        </span>
      </Row>
      <Row
        label="Hide filtered by default"
        description="Off dims filtered-out nodes instead of hiding them"
      >
        <Toggle
          on={settings.hideFilteredDefault}
          label="Toggle hide filtered default"
          onChange={(next) => onUpdate("hideFilteredDefault", next)}
        />
      </Row>

      <h2 className="settings-heading settings-heading-live">
        <span className="codicon codicon-debug-start" aria-hidden="true" /> Live run
      </h2>
      <Row
        label="Visual debugger"
        description="Main feature: debug sessions light the graph and frontend live arms temporary logpoints. Off leaves the regular VS Code debugger untouched; graph, probe, and diff still work"
      >
        <Toggle
          on={settings.visualDebugger}
          label="Toggle visual debugger"
          onChange={(next) => onUpdate("visualDebugger", next)}
        />
      </Row>
      <Row
        label="Backend source"
        description="Start live starts configured sides together; picker overrides one run"
      >
        <select
          className="settings-input"
          value={settings.liveBackendSource}
          onChange={(event) => onUpdate("liveBackendSource", event.target.value)}
        >
          <option value="auto">Auto (detect / last used)</option>
          <option value="compose">Docker compose service</option>
          <option value="package">Package.json script</option>
          <option value="command">Plain command</option>
          <option value="attach">Attach to running app</option>
          <option value="off">Off</option>
        </select>
      </Row>
      {liveSessions?.backend.running && (
        <Row label="Backend live" description={liveSessions.backend.note || "Running"}>
          <button className="toolbar-button" onClick={() => onStopSide?.("backend")}>
            Stop backend
          </button>
        </Row>
      )}
      <Row label="Compose file" description="Empty auto-detects docker-compose.yml and friends">
        {text("liveComposeFile", "docker-compose.yml")}
      </Row>
      <Row label="Compose service" description="Empty asks when there are several">
        {text("liveComposeService", "your-service")}
      </Row>
      <Row label="Package script" description="Empty picks dev/start/server when present">
        {text("livePackageScript", "dev")}
      </Row>
      <Row label="Command" description="Plain command starting point, inspector attached">
        {text("liveCommand", "node src/server.ts")}
      </Row>
      <Row label="Attach URL" description="Inspector address for attach mode">
        {text("liveAttachUrl", "http://127.0.0.1:9229")}
      </Row>
      <Row
        label="Frontend source"
        description="Browser live runs beside the backend, same timeline"
      >
        <select
          className="settings-input"
          value={settings.liveFrontendSource}
          onChange={(event) => onUpdate("liveFrontendSource", event.target.value)}
        >
          <option value="off">Off</option>
          <option value="browser">Browser debugger (VS Code, launches browser)</option>
          <option value="browserAttach">Browser attach (running instance)</option>
          <option value="browserCdp">Browser CDP attach (Chromium only)</option>
        </select>
      </Row>
      {liveSessions?.frontend.running && (
        <Row label="Frontend live" description={liveSessions.frontend.note || "Running"}>
          <button className="toolbar-button" onClick={() => onStopSide?.("frontend")}>
            Stop frontend
          </button>
        </Row>
      )}
      <Row
        label="Frontend browser"
        description="Firefox needs the Debugger for Firefox extension; CDP attach is Chromium only"
      >
        <select
          className="settings-input"
          value={settings.liveBrowserKind}
          onChange={(event) => onUpdate("liveBrowserKind", event.target.value)}
        >
          <option value="chrome">Chrome</option>
          <option value="edge">Edge</option>
          <option value="opera">Opera</option>
          <option value="brave">Brave</option>
          <option value="chromium">Chromium</option>
          <option value="firefox">Firefox</option>
        </select>
      </Row>
      <Row label="Frontend browser executable" description="Empty uses the browser's usual install/PATH name">
        {text("liveBrowserExecutable", "/usr/bin/firefox")}
      </Row>
      <Row label="Browser URL" description="Frontend app Browser live opens; app must already run. Production bundle needs build sourcemaps or client breakpoints will not bind">
        {text("liveBrowserUrl", "http://localhost:3000")}
      </Row>
      <Row label="Browser debug type" description="Advanced override: pwa-chrome/pwa-msedge on older builds/forks; Firefox ignores it">
        {text("liveBrowserDebugType", "chrome")}
      </Row>
      <Row label="Browser web root" description="Folder holding index.html (e.g. client); generated pathMappings point the app URL here. Empty auto-detects">
        {text("liveBrowserWebRoot", "client")}
      </Row>
      <Row
        label="Browser attach port"
        description="Debugger port of the running browser: 6000 for Firefox (firefox -start-debugger-server); Chromium attach uses 9222 unless changed"
      >
        <input
          type="number"
          className="settings-input"
          defaultValue={settings.liveBrowserAttachPort}
          key={settings.liveBrowserAttachPort}
          min={1}
          max={65535}
          onBlur={(event) => {
            const next = Number(event.target.value);
            if (Number.isFinite(next)
              && next !== settings.liveBrowserAttachPort) {
              onUpdate("liveBrowserAttachPort", next);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
      </Row>
      <Row
        label="Browser attach auto-launch"
        description="Attach mode: if no debugger server answers, the extension launches the browser itself — Firefox in a separate dev profile beside your normal window, flags seeded, URL/port from these settings. Off = pure attach, you start the browser"
      >
        <Toggle
          on={settings.liveBrowserAutoLaunch}
          label="Toggle browser attach auto-launch"
          onChange={(next) => onUpdate("liveBrowserAutoLaunch", next)}
        />
      </Row>
      <Row label="Browser CDP URL" description="Chromium-only remote debugging address for the CDP fallback">
        {text("liveBrowserCdpUrl", "http://127.0.0.1:9222")}
      </Row>

      <h2 className="settings-heading settings-heading-probe">
        <span className="codicon codicon-beaker" aria-hidden="true" /> Probe
      </h2>
      <Row label="Timeout" description="Worker deadline per probe, in seconds">
        <select
          className="settings-input"
          value={settings.probeTimeoutMs}
          onChange={(event) => onUpdate("probeTimeoutMs", Number(event.target.value))}
        >
          {[2000, 5000, 10000, 30000, 60000].map((ms) => (
            <option key={ms} value={ms}>{ms / 1000}s</option>
          ))}
          {![2000, 5000, 10000, 30000, 60000].includes(settings.probeTimeoutMs) && (
            <option value={settings.probeTimeoutMs}>
              {settings.probeTimeoutMs / 1000}s
            </option>
          )}
        </select>
      </Row>
      <Row label="Mock editor" description="Structured inputs open as form or JSON">
        <select
          className="settings-input"
          value={settings.mockDefaultView}
          onChange={(event) => onUpdate("mockDefaultView", event.target.value)}
        >
          <option value="form">Form first</option>
          <option value="json">JSON first</option>
        </select>
      </Row>
    </div>
  );
}
