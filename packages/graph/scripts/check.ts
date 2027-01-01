// Repeatable checks: index timing, probe on the fixture, live lighting.
// Run: node --experimental-strip-types scripts/check.ts

import { readFileSync, readdirSync } from "node:fs";
import { indexFiles } from "../../shared/src/indexer.ts";
import { runProbe } from "../../shared/src/probe.ts";
import { startLive } from "../src/live.ts";

const fixtureDir = new URL("../../../fixtures/palette-app/", import.meta.url).pathname;
const sourceDir = `${fixtureDir}src`;
const files = readdirSync(sourceDir)
  .filter((name) => /\.(ts|tsx)$/.test(name))
  .map((name) => ({ path: `src/${name}`, text: readFileSync(`${sourceDir}/${name}`, "utf8") }));

const indexStart = performance.now();
const index = indexFiles(files);
const indexMillis = performance.now() - indexStart;
console.log(`index: ${files.length} files, ${index.nodes.length} nodes, ` +
  `${index.wires.length} wires, ${indexMillis.toFixed(2)}ms`);

const entry = index.nodes.find((node) => node.name === "exportPalette");
if (!entry) throw new Error("exportPalette not indexed");
const probeStart = performance.now();
const probe = await runProbe(files, index, entry.id, {
  paletteId: "pal_42",
  colours: JSON.stringify([
    { name: "sun", hex: "#f2c14e", hue: 50, lightness: 60 },
    { name: "rose", hex: "#d1495b", hue: 340, lightness: 40 },
    { name: "sky", hex: "#7fb3d5", hue: 200, lightness: 80 },
  ]),
  format: "css",
  includeNames: "true",
});
console.log(`probe: ${(performance.now() - probeStart).toFixed(2)}ms total`);
console.log(`probe return: ${probe.returnText ?? probe.errorText}`);
for (const result of probe.results) {
  console.log(`  ${result.nodeId} ${result.status} calls=${result.callCount} ` +
    `self=${result.selfMillis.toFixed(2)}ms value=${result.valueText ?? result.errorText}`);
}

// Live: run the fixture demo under the inspector, collect lit nodes.
const lit: string[] = [];
await new Promise<void>((resolve) => {
  const session = startLive("node scripts/demo.ts", fixtureDir, index,
    (nodeId) => lit.push(nodeId),
    (running, note) => {
      console.log(`live state: running=${running} ${note}`);
      if (!running) resolve();
    });
  setTimeout(() => { session.stop(); resolve(); }, 8000);
});
console.log(`live lit nodes: ${lit.join(", ") || "(none)"}`);
