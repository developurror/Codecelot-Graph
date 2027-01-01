// Probe: run one entry chain with mock inputs and record values per node.
// Execution happens in a vm context with no process, no fs, no network.
// Relative imports load from the provided files; other imports are stubbed
// and reported, so side effects are visible and contained.

import vm from "node:vm";
import type { GraphIndex, NodeRunResult, ProbeResult } from "./types.js";
import type { SourceFile } from "./indexer.js";

// Turn a typed mock value from the form into a real value.
export function parseMockValue(raw: string, typeText: string): unknown {
  const text = raw.trim();
  if (typeText === "boolean") return text === "true";
  if (typeText === "number" || typeText === "int" || typeText === "float") {
    const value = Number(text);
    return Number.isNaN(value) ? text : value;
  }
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      return JSON.parse(text);
    } catch {
      // fall through to shorthand handling
    }
    try {
      // Allow [red, teal] shorthand by quoting bare words.
      const jsonish = text.replace(/([A-Za-z_$][\w$]*)/g, (word) =>
        ["true", "false", "null"].includes(word) ? word : `"${word}"`);
      return JSON.parse(jsonish);
    } catch {
      return text;
    }
  }
  return text.replace(/^['"]|['"]$/g, "");
}

// Short readable text for a value, capped so cards stay readable.
export function valueText(value: unknown): string {
  if (value === undefined) return "undefined";
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

// Strip simple TypeScript types so vm can run the source.
// Handles annotations on params/returns/vars and interface/type blocks.
export function stripTypes(source: string): string {
  return source
    .replace(/^\s*import\s+type\s+[^;]+;/gm, "")
    .replace(/^\s*export\s+type\s+\{[^}]+\};?/gm, "")
    .replace(/^\s*(export\s+)?(interface|type)\s+[A-Za-z_$][\w$]*[^{=]*(\{[^}]*\}|=[^;]+;)/gm, "")
    .replace(/\)\s*:\s*[A-Za-z_$][\w$<>\[\]| ]*(?=\s*\{)/g, ")")
    .replace(/([(,]\s*[A-Za-z_$][\w$]*)\s*:\s*[A-Za-z_$'\"][\w$<>\[\]|'\" ]*(?=[,)])/g, "$1")
    .replace(/(\b(?:const|let|var)\s+[A-Za-z_$][\w$]*)\s*:\s*[A-Za-z_$][\w$<>\[\]| ]*(?=\s*=)/g, "$1")
    .replace(/\s+as\s+[A-Za-z_$][\w$<>\[\]]*/g, "");
}

interface ModuleRecord {
  exports: Record<string, unknown>;
}

// Run the probe. files are workspace sources; entryNodeId picks the chain.
export async function runProbe(
  files: SourceFile[],
  index: GraphIndex,
  entryNodeId: string,
  rawInputs: Record<string, string>,
): Promise<ProbeResult> {
  const entry = index.nodes.find((node) => node.id === entryNodeId);
  if (!entry) return { entryNodeId, results: [], errorText: "Entry node not found in index." };

  const results = new Map<string, NodeRunResult>();
  const nodeByFileAndName = new Map(index.nodes.map((node) => [node.id, node]));
  const fileByPath = new Map(files.map((file) => [file.path, file]));
  const moduleCache = new Map<string, ModuleRecord>();
  const stubbedImports: string[] = [];

  // Wrap a function so calls record count, time, value, and errors.
  function instrument(nodeId: string, fn: (...args: unknown[]) => unknown) {
    return (...args: unknown[]) => {
      const started = performance.now();
      const existing = results.get(nodeId) ?? {
        nodeId, status: "ok" as const, callCount: 0, selfMillis: 0,
      };
      existing.callCount++;
      results.set(nodeId, existing);
      const recordOk = (value: unknown) => {
        existing.selfMillis += performance.now() - started;
        existing.status = "ok";
        existing.valueText = valueText(value);
        return value;
      };
      const recordError = (error: unknown) => {
        existing.selfMillis += performance.now() - started;
        existing.status = "error";
        existing.errorText = error instanceof Error ? error.message : String(error);
        throw error;
      };
      try {
        const value = fn(...args);
        if (value && typeof (value as Promise<unknown>).then === "function") {
          return (value as Promise<unknown>).then(recordOk, recordError);
        }
        return recordOk(value);
      } catch (error) {
        return recordError(error);
      }
    };
  }

  // Load one module inside the sandbox, resolving relative imports.
  function loadModule(path: string): ModuleRecord {
    const cached = moduleCache.get(path);
    if (cached) return cached;
    const file = fileByPath.get(path);
    const record: ModuleRecord = { exports: {} };
    moduleCache.set(path, record);
    if (!file) return record;

    let code = stripTypes(file.text);
    // Rewrite imports to sandbox require calls.
    code = code.replace(
      /import\s+(?:\{([^}]+)\}|([A-Za-z_$][\w$]*))\s+from\s+['"`]([^'"`]+)['"`];?/g,
      (_whole, named: string, fallback: string, source: string) => {
        if (named) {
          const names = named.split(",").map((part) => part.trim()).filter(Boolean)
            .map((part) => part.replace(/\s+as\s+/, ": ")).join(", ");
          return `const { ${names} } = __require(${JSON.stringify(source)}, ${JSON.stringify(path)});`;
        }
        return `const ${fallback} = __require(${JSON.stringify(source)}, ${JSON.stringify(path)}).default;`;
      },
    );
    code = code.replace(/export\s+default\s+/g, "__exports.default = ");
    code = code.replace(/export\s+(?=(?:async\s+)?function|const|let|var|class)/g, "");

    const names = [...code.matchAll(/(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g)]
      .map((match) => match[1] ?? match[2]);
    const registerLines = names.map((name) =>
      `try { __register(${JSON.stringify(name)}, ${name}); } catch {}`).join("\n");
    const context = vm.createContext({
      console: { log: () => {}, warn: () => {}, error: () => {} },
      __exports: record.exports,
      __require: (source: string, fromPath: string) => requireFrom(source, fromPath),
      __register: (name: string, value: unknown) => {
        if (typeof value !== "function") return;
        const node = nodeByFileAndName.get(`${path}#${name}`);
        record.exports[name] = node
          ? instrument(node.id, value as (...args: unknown[]) => unknown)
          : value;
      },
      setTimeout, clearTimeout, Promise, JSON, Math, Date,
      process: { cwd: () => '/probe-sandbox', env: {} },
    });
    const script = new vm.Script(`(async () => {\n${code}\n${registerLines}\n})()`, { filename: path });
    record.exports.__ready = script.runInContext(context, { timeout: 5000 }) as Promise<void>;
    return record;
  }

  // Resolve an import: relative files load, everything else is a stub.
  function requireFrom(source: string, fromPath: string): Record<string, unknown> {
    if (!source.startsWith(".")) {
      stubbedImports.push(source);
      const stub = new Proxy({}, {
        get: (_target, prop) => {
          if (prop === "default") return stub;
          return async () => undefined;
        },
      });
      return stub as Record<string, unknown>;
    }
    const dir = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")) : "";
    const parts: string[] = [];
    for (const part of `${dir}/${source}`.split("/")) {
      if (part === "." || part === "") continue;
      if (part === "..") parts.pop();
      else parts.push(part);
    }
    const base = parts.join("/");
    const target = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`,
      base.replace(/\.js$/, ".ts")].find((candidate) => fileByPath.has(candidate));
    if (!target) {
      stubbedImports.push(source);
      return {};
    }
    return loadModule(target).exports;
  }

  try {
    const entryModule = loadModule(entry.range.file);
    await (entryModule.exports.__ready as Promise<void>);
    // Wait for imported modules to finish collecting exports too.
    for (const record of moduleCache.values()) {
      if (record.exports.__ready) await (record.exports.__ready as Promise<void>);
    }
    const entryFn = entryModule.exports[entry.name] as
      ((...args: unknown[]) => Promise<unknown>) | undefined;
    if (!entryFn) {
      return { entryNodeId, results: [...results.values()],
        errorText: `Could not load ${entry.name} from ${entry.range.file} in the probe sandbox.` };
    }
    const args = entry.inputs.map((input) =>
      parseMockValue(rawInputs[input.name] ?? "", input.typeText));
    const returned = await entryFn(...args);
    const note = stubbedImports.length
      ? ` Stubbed imports: ${[...new Set(stubbedImports)].join(", ")}.`
      : "";
    return {
      entryNodeId,
      results: [...results.values()],
      returnText: valueText(returned) + note,
    };
  } catch (error) {
    return {
      entryNodeId,
      results: [...results.values()],
      errorText: error instanceof Error ? error.message : String(error),
    };
  }
}
