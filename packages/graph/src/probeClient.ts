// Probe client: one fresh worker thread per probe, hard deadline,
// always terminated afterwards. The in-worker probe timeout cannot
// interrupt microtask loops (while (true) await Promise.resolve())
// or a getter that loops while its value is being read; the hard
// deadline here can, by terminating the worker. Results on
// deadline/OOM/error are synthesized honestly instead of hanging.

import { Worker } from "node:worker_threads";
import type { GraphIndex, ProbeResult } from "../../shared/src/types.js";
import type { SourceFile } from "../../shared/src/indexer.ts";

export const PROBE_WORKER_MEMORY_MB = 384;
export const PROBE_HARD_DEADLINE_GRACE_MS = 2500;
// Workers still shutting down after terminate(). Past this many,
// refuse new probes rather than piling up spinning threads.
const MAX_ZOMBIE_WORKERS = 8;

export interface ProbeClientOptions {
  workerPath: string;
  // Extra node flags for the worker (tests spawn the TS source
  // with --experimental-strip-types; the bundle needs none).
  execArgv?: string[];
  graceMs?: number;
  maxOldGenerationSizeMb?: number;
}

interface ActiveProbe {
  worker: Worker;
  entryNodeId: string;
  settle: (result: ProbeResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class ProbeClient {
  private readonly options: ProbeClientOptions;
  private active: ActiveProbe | undefined;
  private readonly zombies = new Set<Worker>();
  private disposed = false;

  constructor(options: ProbeClientOptions) {
    this.options = options;
  }

  // Run one probe. A new run supersedes the previous one: its
  // worker is terminated and its promise settles as superseded.
  run(
    files: SourceFile[],
    index: GraphIndex,
    entryNodeId: string,
    inputs: Record<string, string>,
    timeoutMs = 5000,
  ): Promise<ProbeResult> {
    if (this.disposed) {
      return Promise.resolve({
        entryNodeId, results: [],
        errorText: "Probe runner is shut down.",
      });
    }
    this.supersedeActive();
    if (this.zombies.size >= MAX_ZOMBIE_WORKERS) {
      return Promise.resolve({
        entryNodeId, results: [],
        errorText: "Too many probe workers are still shutting down " +
          "after earlier timeouts. Wait a moment and probe again.",
      });
    }
    const entryName = index.nodes.find(
      (node) => node.id === entryNodeId)?.name ?? entryNodeId;
    return new Promise<ProbeResult>((resolve) => {
      let settled = false;
      const worker = new Worker(this.options.workerPath, {
        workerData: { files, index, entryNodeId, inputs, timeoutMs },
        execArgv: this.options.execArgv,
        resourceLimits: {
          maxOldGenerationSizeMb:
            this.options.maxOldGenerationSizeMb ?? PROBE_WORKER_MEMORY_MB,
        },
      });
      const settle = (result: ProbeResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.active?.worker === worker) this.active = undefined;
        // Always terminate, never await it: a spinning worker
        // must not delay the honest result we already have.
        this.terminateWorker(worker);
        resolve(result);
      };
      const graceMs = this.options.graceMs ?? PROBE_HARD_DEADLINE_GRACE_MS;
      const timer = setTimeout(() => {
        settle({
          entryNodeId,
          results: [{
            nodeId: entryNodeId, status: "error", callCount: 1,
            selfMillis: timeoutMs + graceMs,
            errorText: `Timed out after ${timeoutMs} ms`,
          }],
          errorText: `Probe timed out after ${timeoutMs} ms running ` +
            `${entryName} and the probe worker was terminated. The ` +
            "chain may loop forever (including microtask loops a " +
            "same-thread timeout cannot interrupt).",
        });
      }, timeoutMs + graceMs);
      this.active = { worker, entryNodeId, settle, timer };
      worker.on("message", (result: ProbeResult) => {
        if (result && typeof result === "object"
          && Array.isArray(result.results)) {
          settle(result);
        } else {
          settle({
            entryNodeId, results: [],
            errorText: "Probe worker returned an unreadable result.",
          });
        }
      });
      worker.on("error", (error: Error & { code?: string }) => {
        const outOfMemory = error.code === "ERR_WORKER_OUT_OF_MEMORY"
          || /out of memory/i.test(error.message);
        settle({
          entryNodeId,
          results: [{
            nodeId: entryNodeId, status: "error", callCount: 1,
            selfMillis: 0,
            errorText: outOfMemory ? "Out of memory" : error.message,
          }],
          errorText: outOfMemory
            ? `Probe ran out of memory running ${entryName} ` +
              `(${this.options.maxOldGenerationSizeMb
                ?? PROBE_WORKER_MEMORY_MB} MB worker limit) and was ` +
              "terminated. The chain may allocate without bound."
            : `Probe worker failed running ${entryName}: ${error.message}`,
        });
      });
      worker.on("exit", (code) => {
        this.zombies.delete(worker);
        if (!settled) {
          settle({
            entryNodeId, results: [],
            errorText: `Probe worker exited (code ${code}) before ` +
              `returning a result for ${entryName}.`,
          });
        }
      });
    });
  }

  // Terminate the active probe, settling it as superseded.
  private supersedeActive(): void {
    const active = this.active;
    if (!active) return;
    this.active = undefined;
    active.settle({
      entryNodeId: active.entryNodeId,
      results: [],
      errorText: "Probe superseded by a newer probe.",
    });
  }

  private terminateWorker(worker: Worker): void {
    this.zombies.add(worker);
    void worker.terminate()
      .catch(() => {})
      .finally(() => this.zombies.delete(worker));
  }

  // Shut down: terminate the active probe and refuse new ones.
  dispose(): void {
    this.disposed = true;
    this.supersedeActive();
    for (const worker of this.zombies) {
      void worker.terminate().catch(() => {});
    }
  }
}
