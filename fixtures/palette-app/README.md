# palette-app fixture

A small TypeScript project used to check Codecelot Graph: indexing,
navigation, Edition and Debug modes, typed probes, live lighting, and
the performance readout. It has no dependencies.

## Files

- `src/export.ts` — `exportPalette(paletteId, colours, format, includeNames)`,
  the entry point. `format` is the union `'css' | 'json' | 'text'`.
- `src/colours.ts` — the `Colour` type and `sortColours`.
  **Known bug, on purpose:** `sortColours` orders by hue. The intended
  order is lightest first. The order spec in the test file fails until
  this is fixed; the graph and probe steps use the bug as a test case.
- `src/io.ts` — `writeExportFile`, the file-writing side effect.
- `src/server.ts` — `handleCreatePalette`, the `POST /palettes` route
  handler. An external caller of `exportPalette`.
- `src/PaletteCard.tsx` — a card with an Export button whose `onClick`
  calls `exportPalette`. Another external caller.
- `src/palette.test.ts` — specs written with `node:test`.
- `client/src/` — Vue client material: `components/PostCard.vue`
  (props, emits, template handlers), `views/FeedView.vue` (child
  component usage), `stores/auth.ts` (Pinia store), `api.ts`
  (fetch calls). Indexing material like the React card; running it
  needs a Vue setup, left out on purpose.
- `server/src/routes/posts.ts` — route registrations the client
  fetch calls wire to.
- `scripts/demo.ts` — a small script that imports `exportPalette` and
  prints one export.

## Running it

The `.ts` files use erasable types only (type annotations and
interfaces, nothing that needs code generation), so a Node version with
type stripping runs them directly. No build step and no `tsx`.

From this folder:

```sh
node scripts/demo.ts        # prints a CSS export, writes exports/demo.css
node --test src/palette.test.ts
```

Expected test result while the known bug is present: 4 pass, 1 fail.
The failing spec is `sortColours orders lightest first`.

`src/PaletteCard.tsx` is indexing material for the graph. Running it
needs a React setup, which this fixture leaves out on purpose so the
rest stays dependency-free.
