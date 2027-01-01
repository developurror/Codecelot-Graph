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
  const single = text.replace(/^['"]|['"]$/g, "");
  // A bare value for an array type means a one-element array,
  // so typing cat! into a string[] field probes with ["cat!"].
  if (typeText.trim().endsWith("[]")) {
    return [parseMockValue(single, typeText.trim().slice(0, -2))];
  }
  return single;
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
    .replace(/^\s*export\s+type\s+\{[^}]+\}\s*(?:from\s+['"][^'"]+['"])?;?/gm, "")
    .replace(/^\s*(export\s+)?(interface|type)\s+[A-Za-z_$][\w$]*[^{=]*(\{[^}]*\}|=[^;]+;)/gm, "")
    .replace(/\)\s*:\s*[A-Za-z_$][\w$<>\[\]|&'\",. ]*?(?=\s*(?:\{|=>))/g, ")")
    .replace(/([(,]\s*[A-Za-z_$][\w$]*)\??\s*:\s*[A-Za-z_$'\"][\w$<>\[\]|&'\" ,.]*?(?=[,)])/g, "$1")
    .replace(/(\b(?:const|let|var)\s+[A-Za-z_$][\w$]*)\s*:\s*[A-Za-z_$][\w$<>\[\]|& ,.]*?(?=\s*=)/g, "$1")
    .replace(/\s+(?:as|satisfies)\s+[A-Za-z_$][\w$<>\[\]]*/g, "")
    .replace(/\b(?:private|public|protected|readonly|abstract|declare)\s+(?=[A-Za-z_$#][\w$]*\s*[:=(])/g, "");
}

// One named binding from an import/export list: "a", "a as b", "type A".
// Returns [sourceName, localName], or null for type-only entries.
function parseBinding(part: string): [string, string] | null {
  const text = part.trim();
  if (!text || text.startsWith("type ")) return null;
  const match = text.match(/^([A-Za-z_$][\w$]*|'[^']+'|"[^"]+")(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
  if (!match) return null;
  const sourceName = match[1].replace(/^['"]|['"]$/g, "");
  return [sourceName, match[2] ?? sourceName];
}

// Rewrite ESM import/export syntax to sandbox require/exports calls.
// Every import form is handled: default, named, namespace, mixed,
// side-effect, and re-exports. Export lists are collected and returned
// separately so they run after the module body (const bindings exist
// by then) and before function registration (instrumentation wins).
export function transformModuleSyntax(
  source: string,
  path: string,
): { code: string; exportLines: string[]; importSources: string[] } {
  const exportLines: string[] = [];
  const importSources: string[] = [];
  let moduleCounter = 0;
  const requireCall = (from: string) => {
    importSources.push(from);
    return `__require(${JSON.stringify(from)}, ${JSON.stringify(path)})`;
  };

  let code = source;
  // Side-effect import: import "x";
  code = code.replace(
    /^\s*import\s+['"`]([^'"`]+)['"`]\s*;?/gm,
    (_whole, from: string) => `${requireCall(from)};`,
  );
  // Imports with bindings, possibly multiline.
  code = code.replace(
    /^\s*import\s+([\s\S]*?)\s+from\s+['"`]([^'"`]+)['"`]\s*;?/gm,
    (_whole, clause: string, from: string) => {
      // Type-only imports load nothing. A lone "type" clause is a
      // default binding named type, which is valid and kept.
      if (/^type\s+(?:\{|\*|[A-Za-z_$])/.test(clause.trim())) return "";
      const moduleName = `__mod${moduleCounter++}`;
      const lines = [`const ${moduleName} = ${requireCall(from)};`];
      let rest = clause.trim();
      const namedMatch = rest.match(/\{([\s\S]*)\}/);
      if (namedMatch) {
        const names = namedMatch[1].split(",")
          .map(parseBinding)
          .filter((binding): binding is [string, string] => binding !== null)
          .map(([sourceName, localName]) =>
            sourceName === localName ? sourceName : `${sourceName}: ${localName}`)
          .join(", ");
        if (names) lines.push(`const { ${names} } = ${moduleName};`);
        rest = rest.replace(/\{[\s\S]*\}/, "").replace(/,\s*$/, "").trim();
      }
      const namespaceMatch = rest.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
      if (namespaceMatch) {
        lines.push(`const ${namespaceMatch[1]} = ${moduleName};`);
        rest = rest.replace(namespaceMatch[0], "").replace(/,\s*$/, "").trim();
      }
      const defaultMatch = rest.match(/^([A-Za-z_$][\w$]*)$/);
      if (defaultMatch) {
        // Default binding falls back to the module itself (CommonJS shape).
        lines.push(
          `const ${defaultMatch[1]} = ${moduleName}.default ?? ${moduleName};`);
      }
      return lines.join("\n");
    },
  );
  // Type-only re-exports load nothing.
  code = code.replace(
    /^\s*export\s+type\s+\{[^}]+\}\s*(?:from\s+['"][^'"]+['"])?;?/gm, "");
  // Re-export everything: export * from "x"; / export * as ns from "x";
  code = code.replace(
    /^\s*export\s+\*(?:\s+as\s+([A-Za-z_$][\w$]*))?\s+from\s+['"`]([^'"`]+)['"`]\s*;?/gm,
    (_whole, namespace: string | undefined, from: string) => namespace
      ? `__exports.${namespace} = ${requireCall(from)};`
      : `Object.assign(__exports, ${requireCall(from)});`,
  );
  // Re-export named: export { a, b as c } from "x";
  code = code.replace(
    /^\s*export\s+\{([^}]+)\}\s+from\s+['"`]([^'"`]+)['"`]\s*;?/gm,
    (_whole, list: string, from: string) => {
      const moduleName = `__mod${moduleCounter++}`;
      const lines = [`const ${moduleName} = ${requireCall(from)};`];
      for (const part of list.split(",")) {
        const binding = parseBinding(part);
        if (binding) lines.push(`__exports.${binding[1]} = ${moduleName}.${binding[0]};`);
      }
      return lines.join("\n");
    },
  );
  // Export list of local bindings: export { a, b as c };
  code = code.replace(
    /^\s*export\s+\{([^}]+)\}\s*;?/gm,
    (_whole, list: string) => {
      for (const part of list.split(",")) {
        const binding = parseBinding(part);
        if (binding) exportLines.push(`__exports.${binding[1]} = ${binding[0]};`);
      }
      return "";
    },
  );
  code = code.replace(/export\s+default\s+/g, "__exports.default = ");
  code = code.replace(
    /export\s+(?=(?:async\s+)?function|const|let|var|class)/g, "");
  // Dynamic import and import.meta, common in app entry files.
  code = code.replace(/\bimport\s*\(/g, "__dynamicImport(");
  code = code.replace(
    /\bimport\.meta\b/g,
    `({ url: ${JSON.stringify(`file:///probe-sandbox/${path}`)}, env: {} })`);
  return { code, exportLines, importSources };
}

// Inert stub for bare imports (drizzle-orm, better-sqlite3, node:fs...).
// Callable, constructible, and property access all return the stub, so
// top-level setup like new Database(...) or drizzle(client) loads fine.
// It is never thenable, so awaiting a stubbed call resolves immediately.
export function makeStub(): unknown {
  const target = function stub() {};
  const stub: unknown = new Proxy(target, {
    get: (_target, prop) => {
      if (prop === "then") return undefined;
      if (prop === Symbol.toPrimitive) return () => "";
      if (prop === Symbol.iterator) return () => [][Symbol.iterator]();
      if (prop === Symbol.asyncIterator) return () => ([] as unknown as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      if (prop === Symbol.toStringTag) return "Stub";
      return stub;
    },
    apply: () => stub,
    construct: () => stub as object,
    has: () => true,
  });
  return stub;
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
  const loading = new Map<string, Promise<ModuleRecord>>();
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

  // Resolve a relative import to an indexed file path, if one exists.
  function resolveRelative(source: string, fromPath: string): string | undefined {
    const dir = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")) : "";
    const parts: string[] = [];
    for (const part of `${dir}/${source}`.split("/")) {
      if (part === "." || part === "") continue;
      if (part === "..") parts.pop();
      else parts.push(part);
    }
    const base = parts.join("/").replace(/\?.*$/, "");
    return [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`,
      base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx"),
      `${base}/index.ts`, `${base}/index.tsx`, `${base}/index.js`]
      .find((candidate) => fileByPath.has(candidate));
  }

  // Resolve an import: relative files load, everything else is a stub.
  function requireFrom(source: string, fromPath: string): Record<string, unknown> {
    if (source.startsWith(".")) {
      const target = resolveRelative(source, fromPath);
      if (target) {
        // Dependencies are preloaded before this module runs, so the
        // record normally exists; a cycle or dynamic import may race,
        // in which case the shared exports object fills in as it loads.
        if (!moduleCache.has(target)) void loadModule(target, new Set([fromPath]));
        return moduleCache.get(target)?.exports ?? {};
      }
    }
    stubbedImports.push(source);
    return makeStub() as Record<string, unknown>;
  }

  // Load one module inside the sandbox. Relative dependencies load and
  // finish first, so destructured imports see real bindings. The stack
  // set breaks import cycles instead of deadlocking on them.
  function loadModule(path: string, stack: Set<string>): Promise<ModuleRecord> {
    const inFlight = loading.get(path);
    if (inFlight) return inFlight;
    const record: ModuleRecord = { exports: {} };
    moduleCache.set(path, record);
    const promise = (async (): Promise<ModuleRecord> => {
      const file = fileByPath.get(path);
      if (!file) return record;
      const transformed = transformModuleSyntax(file.text, path);
      const code = stripTypes(transformed.code);
      const { exportLines, importSources } = transformed;
      const nextStack = new Set([...stack, path]);
      await Promise.all(importSources
        .filter((source) => source.startsWith("."))
        .map((source) => resolveRelative(source, path))
        .filter((target): target is string =>
          target !== undefined && !nextStack.has(target))
        .map((target) => loadModule(target, nextStack)));

      const names = [...code.matchAll(/(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g)]
        .map((match) => match[1] ?? match[2]);
      const registerLines = names.map((name) =>
        `try { __register(${JSON.stringify(name)}, ${name}); } catch {}`).join("\n");
      const moduleObject: { exports: Record<string, unknown> } = { exports: record.exports };
      const context = vm.createContext({
        console: { log: () => {}, warn: () => {}, error: () => {} },
        __exports: record.exports,
        exports: record.exports,
        module: moduleObject,
        __require: (source: string, fromPath: string) => requireFrom(source, fromPath),
        require: (source: string) => requireFrom(source, path),
        __dynamicImport: async (source: string) => {
          if (typeof source === "string" && source.startsWith(".")) {
            const target = resolveRelative(source, path);
            if (target) return (await loadModule(target, nextStack)).exports;
          }
          stubbedImports.push(String(source));
          return makeStub();
        },
        __register: (name: string, value: unknown) => {
          if (typeof value !== "function") return;
          const node = nodeByFileAndName.get(`${path}#${name}`);
          record.exports[name] = node
            ? instrument(node.id, value as (...args: unknown[]) => unknown)
            : value;
        },
        setTimeout, clearTimeout, Promise, JSON, Math, Date,
        process: { cwd: () => "/probe-sandbox", env: {} },
      });
      const script = new vm.Script(
        `(async () => {\n${code}\n${exportLines.join("\n")}\n${registerLines}\n})()`,
        { filename: path });
      await (script.runInContext(context, { timeout: 5000 }) as Promise<void>);
      // CommonJS files assign module.exports instead of using exports.
      if (moduleObject.exports !== record.exports) {
        Object.assign(record.exports, moduleObject.exports);
      }
      return record;
    })();
    loading.set(path, promise);
    return promise;
  }

  try {
    const entryModule = await loadModule(entry.range.file, new Set());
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
    const note = stubbedImports.length
      ? ` Stubbed imports: ${[...new Set(stubbedImports)].join(", ")}.`
      : "";
    return {
      entryNodeId,
      results: [...results.values()],
      errorText: (error instanceof Error ? error.message : String(error)) + note,
    };
  }
}
