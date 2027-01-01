// One colour in a palette.
// hue is degrees on the colour wheel (0-360).
// lightness is 0 (black) to 100 (white).
export interface Colour {
  name: string;
  hex: string;
  hue: number;
  lightness: number;
}

// Returns a copy of the colours in export order.
// Intended order: lightest first, so a palette reads from light to dark.
//
// KNOWN FIXTURE BUG: this sorts by hue instead of lightness.
// The order spec in palette.test.ts fails on purpose until the bug is
// fixed. The graph and probe steps use this bug as their test case.
export function sortColours(colours: Colour[]): Colour[] {
  return [...colours].sort((a, b) => a.hue - b.hue);
}
