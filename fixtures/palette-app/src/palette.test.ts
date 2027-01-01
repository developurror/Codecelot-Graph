import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sortColours } from './colours.ts';
import type { Colour } from './colours.ts';
import { exportPalette } from './export.ts';

// Sample colours. For sand/leaf/ink, hue order and lightness order
// happen to agree, so the format specs below stay green either way.
// The rose/sky/sun set makes the two orders fully different.
const sand: Colour = { name: 'sand', hex: '#e8d8a8', hue: 45, lightness: 85 };
const leaf: Colour = { name: 'leaf', hex: '#3f7d3a', hue: 115, lightness: 55 };
const ink: Colour = { name: 'ink', hex: '#1c2438', hue: 220, lightness: 15 };

// Hue order: rose (350) wraps last, sky (200), sun (50) first.
// Lightness order: sun (70), rose (60), sky (40). The orders differ.
const rose: Colour = { name: 'rose', hex: '#c94f6d', hue: 350, lightness: 60 };
const sky: Colour = { name: 'sky', hex: '#4a7fb5', hue: 200, lightness: 40 };
const sun: Colour = { name: 'sun', hex: '#e0b84f', hue: 50, lightness: 70 };

test('exportPalette css output includes names when includeNames is true', () => {
  const contents = exportPalette('beach', [sand, leaf, ink], 'css', true);
  assert.match(contents, /--beach-sand: #e8d8a8;/);
  assert.match(contents, /--beach-ink: #1c2438;/);
});

test('exportPalette json output carries paletteId and hex values', () => {
  const contents = exportPalette('beach', [sand, leaf], 'json', false);
  const parsed = JSON.parse(contents) as {
    paletteId: string;
    colours: { hex: string }[];
  };
  assert.equal(parsed.paletteId, 'beach');
  assert.deepEqual(
    parsed.colours.map((colour) => colour.hex).sort(),
    ['#3f7d3a', '#e8d8a8'],
  );
});

test('exportPalette rejects an empty paletteId', () => {
  assert.throws(
    () => exportPalette('', [sand], 'text', true),
    /paletteId must not be empty/,
  );
});

test('sortColours does not change the input array', () => {
  const input = [ink, sand, leaf];
  sortColours(input);
  assert.deepEqual(
    input.map((colour) => colour.name),
    ['ink', 'sand', 'leaf'],
  );
});

// Order spec. This test FAILS while the known fixture bug is present:
// sortColours orders by hue, and the spec asks for lightest first.
// It passes once sortColours orders by lightness, highest first.
test('sortColours orders lightest first', () => {
  const ordered = sortColours([sky, rose, sun]);
  assert.deepEqual(
    ordered.map((colour) => colour.name),
    ['sun', 'rose', 'sky'],
  );
});
