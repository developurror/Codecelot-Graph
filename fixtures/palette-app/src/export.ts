import { sortColours } from './colours.ts';
import type { Colour } from './colours.ts';
import { writeExportFile } from './io.ts';

export type { Colour };

// The output formats exportPalette can produce.
export type ExportFormat = 'css' | 'json' | 'text';

// Entry point: turns a palette into export text and writes it to a file.
// Colours come out lightest first (see sortColours for the known bug).
// Returns the export text. Throws when paletteId or colours is empty.
export function exportPalette(
  paletteId: string,
  colours: Colour[],
  format: ExportFormat,
  includeNames: boolean,
): string {
  if (paletteId.trim() === '') {
    throw new Error('paletteId must not be empty');
  }
  if (colours.length === 0) {
    throw new Error('colours must not be empty');
  }

  const ordered = sortColours(colours);
  const contents = formatPalette(paletteId, ordered, format, includeNames);
  writeExportFile(`${paletteId}.${format === 'text' ? 'txt' : format}`, contents);
  return contents;
}

// Builds the export text for one format. Pure: no file access here.
function formatPalette(
  paletteId: string,
  colours: Colour[],
  format: ExportFormat,
  includeNames: boolean,
): string {
  if (format === 'json') {
    const entries = colours.map((colour) =>
      includeNames
        ? { name: colour.name, hex: colour.hex }
        : { hex: colour.hex },
    );
    return JSON.stringify({ paletteId, colours: entries }, null, 2) + '\n';
  }

  if (format === 'css') {
    const lines = colours.map((colour, index) => {
      const label = includeNames ? colour.name : `colour-${index + 1}`;
      return `  --${paletteId}-${label}: ${colour.hex};`;
    });
    return `:root {\n${lines.join('\n')}\n}\n`;
  }

  const lines = colours.map((colour) =>
    includeNames ? `${colour.name} ${colour.hex}` : colour.hex,
  );
  return lines.join('\n') + '\n';
}
