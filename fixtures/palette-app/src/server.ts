import { exportPalette } from './export.ts';
import type { Colour, ExportFormat } from './export.ts';

// Body of a POST /palettes request, already parsed from JSON.
export interface CreatePaletteBody {
  paletteId: string;
  colours: Colour[];
  format: ExportFormat;
  includeNames: boolean;
}

export interface CreatePaletteRequest {
  method: string;
  path: string;
  body: CreatePaletteBody;
}

export interface CreatePaletteResponse {
  status: number;
  body: { paletteId?: string; contents?: string; error?: string };
}

// Route handler for POST /palettes. No web framework: the caller passes
// the parsed request in and sends the returned response out.
// External caller of exportPalette: a request from outside the program
// reaches the export chain through here.
export function handleCreatePalette(
  request: CreatePaletteRequest,
): CreatePaletteResponse {
  if (request.method !== 'POST' || request.path !== '/palettes') {
    return { status: 404, body: { error: 'not found' } };
  }

  try {
    const { paletteId, colours, format, includeNames } = request.body;
    const contents = exportPalette(paletteId, colours, format, includeNames);
    return { status: 201, body: { paletteId, contents } };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'export failed';
    return { status: 400, body: { error: message } };
  }
}
