// Simultaneous live sessions: backend and frontend run side by
// side, each keyed by its side so starting/stopping one never
// touches the other. Plain state only; the host owns the actual
// session objects and their cleanup.

import { redactSecrets } from "./redact.ts";

export type LiveSide = "backend" | "frontend";

export const LIVE_SIDES: LiveSide[] = ["backend", "frontend"];

// Which side a picker choice belongs to. Backend choices are the
// Node inspector routes; browser choices are the frontend.
export function liveSideForChoice(kind: string): LiveSide {
  return kind === "browser" || kind === "browserAttach"
    || kind === "browserCdp"
    ? "frontend" : "backend";
}

export interface LiveSideState<S> {
  session?: S;
  choiceKind?: string;
  running: boolean;
  failed: boolean;
  note: string;
  generation: number;
}

// A not-running note that reads as a failure. Configured sides
// fail independently: backend running must never mask a failed
// frontend note as expiring info (Semy's silent CDP failure).
export function liveNoteIsError(note: string): boolean {
  return /fail|error|could not|cannot|can't|already in use|not available|unavailable|no services|no compose|no scripts|no client|no workspace|not found|closed|unreachable|refused|is empty|not an? (?:inspector|debugging|node|valid)|not installed|does not look|no inspector answered|no debuggable|no page target|listed no|never attached|exited \(code|ended before|timed out|timeout|crashed|not node-based|needs the|was not accepted|invalid|nothing was armed|no logpoints were armed|stopping reported/i
    .test(note);
}

// Per-side session registry. Replacing a side stops only that
// side's old session; stopping one side leaves the other running.
export class LiveSessionManager<S extends { stop: () => void }> {
  private sides = new Map<LiveSide, LiveSideState<S>>();

  private state(side: LiveSide): LiveSideState<S> {
    let entry = this.sides.get(side);
    if (!entry) {
      entry = { running: false, failed: false, note: "", generation: 0 };
      this.sides.set(side, entry);
    }
    return entry;
  }

  generation(side: LiveSide): number {
    return this.state(side).generation;
  }

  // Invalidate in-flight starts for one side (Stop/replace).
  bumpGeneration(side: LiveSide): number {
    const entry = this.state(side);
    entry.generation += 1;
    return entry.generation;
  }

  isCurrent(side: LiveSide, generation: number): boolean {
    return this.state(side).generation === generation;
  }

  setSession(side: LiveSide, session: S, choiceKind: string): void {
    const entry = this.state(side);
    entry.session = session;
    entry.choiceKind = choiceKind;
    entry.running = true;
    entry.failed = false;
  }

  session(side: LiveSide): S | undefined {
    return this.state(side).session;
  }

  choiceKind(side: LiveSide): string | undefined {
    return this.state(side).choiceKind;
  }

  setNote(side: LiveSide, running: boolean, note: string): void {
    const entry = this.state(side);
    entry.running = running;
    entry.note = redactSecrets(note);
    entry.failed = !running && liveNoteIsError(note);
    if (!running) {
      entry.session = undefined;
      entry.choiceKind = undefined;
    }
  }

  isRunning(side: LiveSide): boolean {
    const entry = this.state(side);
    return entry.running || entry.session !== undefined;
  }

  anyRunning(): boolean {
    return LIVE_SIDES.some((side) => this.isRunning(side));
  }

  runningSides(): LiveSide[] {
    return LIVE_SIDES.filter((side) => this.isRunning(side));
  }

  // Combined status for the webview toast: one line per side
  // that has anything to say, armed counts included in notes.
  combinedNote(): string {
    return LIVE_SIDES
      .map((side) => {
        const entry = this.state(side);
        return entry.note ? `${side}: ${entry.note}` : "";
      })
      .filter(Boolean)
      .join(" · ");
  }

  anyFailed(): boolean {
    return LIVE_SIDES.some((side) => this.state(side).failed);
  }

  summary(): Record<LiveSide,
    { running: boolean; failed: boolean; note: string }> {
    const side = (name: LiveSide) => ({
      running: this.isRunning(name),
      failed: this.state(name).failed,
      note: this.state(name).note,
    });
    return { backend: side("backend"), frontend: side("frontend") };
  }

  // Stop one side only. Returns an error string when the
  // session's own stop reported one.
  stopSide(side: LiveSide): string {
    const entry = this.state(side);
    this.bumpGeneration(side);
    const session = entry.session;
    entry.session = undefined;
    entry.choiceKind = undefined;
    entry.running = false;
    entry.failed = false;
    try {
      session?.stop();
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  stopAll(): string {
    const errors = LIVE_SIDES
      .map((side) => this.stopSide(side))
      .filter(Boolean);
    return errors.join("; ");
  }
}
