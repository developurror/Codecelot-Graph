// Probe worker entry: runs one probe in a worker thread so
// microtask loops, hostile getters, and huge allocations in
// probed code cannot starve or crash the extension host.
// One-shot: the client terminates the worker after every result.
// No vscode import here; plain data in, plain ProbeResult out.

import { parentPort, workerData } from "node:worker_threads";
import { runProbe } from "../../shared/src/probe.ts";
import type { GraphIndex, ProbeResult } from "../../shared/src/types.js";
import type { SourceFile } from "../../shared/src/indexer.ts";

interface ProbeJob {
  files: SourceFile[];
  index: GraphIndex;
  entryNodeId: string;
  inputs: Record<string, string>;
  timeoutMs?: number;
}

const job = workerData as ProbeJob;

async function main(): Promise<void> {
  let result: ProbeResult;
  try {
    result = await runProbe(
      job.files, job.index, job.entryNodeId, job.inputs,
      { timeoutMs: job.timeoutMs });
  } catch (error) {
    result = {
      entryNodeId: job.entryNodeId,
      results: [],
      errorText: `Probe worker failed: ${
        error instanceof Error ? error.message : String(error)}`,
    };
  }
  parentPort?.postMessage(result);
}

void main();
