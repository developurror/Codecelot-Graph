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
  // Generation that already reported a terminal (not running)
  // note. A session registering after that -- the synchronous
  // failure-then-register race -- must not resurrect running.
  endedGeneration?: number;
  // Generation of a start still in flight, for the double-start
  // guard: a second start for the same side is refused while
  // the first is between begin and register/failure.
  startingGeneration?: number;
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
  // Bumping also ends the side: the new generation starts out
  // ended, so a late running note or a register that read the
  // new generation cannot resurrect it. Only beginStart opens
  // a generation again. That is the resurrection invariant:
  // after a terminal note, a stop, or a bump, nothing except
  // beginStart makes the side running again.
  bumpGeneration(side: LiveSide): number {
    const entry = this.state(side);
    entry.generation += 1;
    entry.endedGeneration = entry.generation;
    entry.startingGeneration = undefined;
    entry.running = false;
    return entry.generation;
  }

  isCurrent(side: LiveSide, generation: number): boolean {
    return this.state(side).generation === generation;
  }

  isStarting(side: LiveSide): boolean {
    return this.state(side).startingGeneration !== undefined;
  }

  // Begin a start for one side: stop its old session, bump its
  // generation, mark it starting. Returns the new generation,
  // or undefined when a start for this side is already in
  // flight (double start: the in-flight start is left alone,
  // never stopped or replaced underneath itself).
  beginStart(side: LiveSide): number | undefined {
    const entry = this.state(side);
    if (entry.startingGeneration !== undefined) return undefined;
    this.stopSide(side);
    const generation = this.bumpGeneration(side);
    entry.startingGeneration = generation;
    entry.endedGeneration = undefined;
    return generation;
  }

  // The start attempt finished (registered, failed, or gave
  // up): the side may be started again. Only the matching
  // generation clears the mark, so a stale finisher cannot
  // unguard a newer start.
  endStart(side: LiveSide, generation: number): void {
    const entry = this.state(side);
    if (entry.startingGeneration === generation) {
      entry.startingGeneration = undefined;
    }
  }

  // Register a started session. A stale generation, or any
  // register (generation or not) after the side ended, is
  // refused and its session stopped: a starter that reported
  // failure synchronously and only then registers must not
  // flip the side back to running, and neither may a late
  // register after Stop. Restarting goes through beginStart.
  // Returns whether the session was accepted.
  setSession(
    side: LiveSide, session: S, choiceKind: string,
    generation?: number,
  ): boolean {
    const entry = this.state(side);
    if ((generation !== undefined
        && generation !== entry.generation)
      || entry.endedGeneration === entry.generation) {
      try {
        session.stop();
      } catch { /* refusing is the point; stop is best effort */ }
      return false;
    }
    if (entry.session && entry.session !== session) {
      const old = entry.session;
      entry.session = undefined;
      try {
        old.stop();
      } catch { /* replaced either way */ }
    }
    entry.session = session;
    entry.choiceKind = choiceKind;
    entry.running = true;
    entry.failed = false;
    entry.endedGeneration = undefined;
    return true;
  }

  session(side: LiveSide): S | undefined {
    return this.state(side).session;
  }

  choiceKind(side: LiveSide): string | undefined {
    return this.state(side).choiceKind;
  }

  // With a generation, a note from a stale start is ignored
  // in both directions: an old session's late terminal note
  // must not kill a newer start, and its running note must
  // not resurrect a stopped side. Without one, the note is
  // about the current generation (Stop button, host events).
  setNote(
    side: LiveSide, running: boolean, note: string,
    generation?: number,
  ): void {
    const entry = this.state(side);
    if (generation !== undefined
      && generation !== entry.generation) return;
    if (running) {
      // A running note after a terminal note for the same
      // generation is a resurrection attempt; ignore it.
      if (entry.endedGeneration === entry.generation) return;
      entry.running = true;
      entry.note = redactSecrets(note);
      entry.failed = false;
      return;
    }
    const alreadyEnded = entry.endedGeneration === entry.generation;
    entry.running = false;
    entry.endedGeneration = entry.generation;
    entry.startingGeneration = undefined;
    if (!alreadyEnded || !entry.note) {
      entry.note = redactSecrets(note);
      entry.failed = liveNoteIsError(note);
    }
    // A terminal note stops the session, not just forgets it:
    // inspector-closed / session-ended reports used to leave
    // the child process or compose service running. Cleared
    // before stop so a stop that reports its own terminal
    // note cannot recurse or overwrite the first note.
    const session = entry.session;
    entry.session = undefined;
    entry.choiceKind = undefined;
    if (session) {
      try {
        session.stop();
      } catch (error) {
        const message = error instanceof Error
          ? error.message : String(error);
        if (!entry.note.includes("Stopping reported")) {
          entry.note = redactSecrets(
            `${entry.note} Stopping reported: ${message}`.trim());
          entry.failed = entry.failed || liveNoteIsError(entry.note);
        }
      }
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
    // Ends the generation (see bumpGeneration): late notes
    // and registers from the stopped start cannot resurrect
    // the side. The note clears so the caller's following
    // terminal note ("Live backend stopped.") is the one kept.
    this.bumpGeneration(side);
    const session = entry.session;
    entry.session = undefined;
    entry.choiceKind = undefined;
    entry.running = false;
    entry.failed = false;
    entry.note = "";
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
