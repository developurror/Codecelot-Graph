// Small runnable check: imports exportPalette and prints one export.
// Run from the fixture folder: node scripts/demo.ts
// Also writes exports/demo.css (see src/io.ts).
import { exportPalette } from '../src/export.ts';
import type { Colour } from '../src/export.ts';

const colours: Colour[] = [
  { name: 'ink', hex: '#1c2438', hue: 220, lightness: 15 },
  { name: 'sand', hex: '#e8d8a8', hue: 45, lightness: 85 },
  { name: 'leaf', hex: '#3f7d3a', hue: 115, lightness: 55 },
];

const contents = exportPalette('demo', colours, 'css', true);
console.log(contents);
