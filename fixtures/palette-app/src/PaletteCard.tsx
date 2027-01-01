import { exportPalette } from './export.ts';
import type { Colour } from './export.ts';

export interface PaletteCardProps {
  paletteId: string;
  colours: Colour[];
}

// A palette card with an Export button.
// External caller of exportPalette: a person clicking the button reaches
// the export chain through handleExport. The indexer should show this
// button handler as an entry point from outside the program.
export function PaletteCard(props: PaletteCardProps) {
  const handleExport = () => {
    exportPalette(props.paletteId, props.colours, 'css', true);
  };

  return (
    <section>
      <h2>{props.paletteId}</h2>
      <button type="button" onClick={handleExport}>
        Export palette
      </button>
    </section>
  );
}
