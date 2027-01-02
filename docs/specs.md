# Specs — minimum acceptance criteria

These specs define the smallest result each build step must reach before
the step counts as done. Each spec is checkable: it says what to do and
what result to expect. Results go in `docs/BUILD_REPORT.md` with an
honest label: **verified** (checked by running it), **inferred**
(reasoned from code or partial evidence), or **not checked yet**.

No example app ships with the extension. Specs name functions from the
inline test material in `packages/graph/test/` so every check has a
concrete target. That material has a known bug on purpose: `sortItems`
orders by priority, and the intended order is highest score first.

Rules that apply across all steps live in `docs/rules.md`.

## Step 1 — Shell

The extension loads in VS Code and shows an empty graph panel.

- **S1.1** The extension activates in VS Code with no error in the
  Extension Host log. Check: launch the Extension Development Host,
  open the log, read it.
- **S1.2** A command (for example "Codecelot Graph: Open") opens a
  webview panel with a title and an empty-state message. Check: run the
  command from the Command Report, look at the panel.
- **S1.3** Closing and reopening the panel works, and the panel survives
  being moved to another editor group. Check: do both by hand.
- **S1.4** The panel follows the current VS Code theme (light theme
  gives a light panel, dark theme gives a dark panel) and uses Codicons
  for icons. Check: switch theme with the panel open.
- **S1.5** The extension declares no proposed VS Code APIs. Check:
  `enabledApiProposals` is absent from the extension `package.json`
  (see rule R1 in `docs/rules.md`).

## Step 2 — Index JS/TS

The indexer reads a workspace of JavaScript and TypeScript files and
produces blocks (functions and similar units), wires (calls between
blocks), entry points, and external callers.

- **S2.1** Indexing the inline test material finds blocks for at least:
  `exportReport` and `formatReport` (`src/export.ts`), `sortItems`
  (`src/items.ts`), `writeExportFile` (`src/io.ts`),
  `handleCreateReport` (`src/server.ts`), and `ReportCard` with its
  `handleExport` handler (`src/ReportCard.tsx`). Check: run the
  indexer on the test material, compare the block list against this list.
- **S2.2** Wires match the calls in the test material: `exportReport` calls
  `sortItems`, `formatReport`, and `writeExportFile`;
  `handleCreateReport` calls `exportReport`; `handleExport` calls
  `exportReport`. Check: compare the wire list against the test material
  source, call by call.
- **S2.3** Entry points and external callers are marked as such:
  `handleCreateReport` is reached from a `POST /reports` request, and
  `handleExport` is reached from a button click. Each carries a label
  saying where the call comes from. Check: read the labels in the index
  output or the panel.
- **S2.4** Each block carries its file and line range, and its typed
  inputs where the source declares them. For `exportReport` the inputs
  read: `reportId: string`, `items: Item[]`,
  `format: 'csv' | 'json' | 'text'`, `includeNames: boolean`. Check:
  read the block data for `exportReport`.
- **S2.5** Honest labels: a call the indexer can prove from the source
  (direct import plus direct call) is labelled resolved. A call it can
  only guess at (for example a name match with no import, or a dynamic
  call) is labelled guessed. A call target it cannot find is labelled
  unresolved. No guessed or unresolved wire is shown as resolved.
  Check: unit tests over small sample files covering each case, plus a
  read of the test material index output.
- **S2.6** Files the project ignores (`.gitignore`, `node_modules`)
  stay out of the index. Check: add a file under an ignored folder in a
  test workspace, index, confirm the file is absent from the result.
- **S2.7** A file with a syntax error does not stop indexing of the
  other files, and the error is reported with the file name. Check:
  index a test workspace with one broken file.
- **S2.8** Indexing the test material completes inside the performance goal
  in `docs/BUILD_REPORT.md` (goal: under 200 ms). Check: timed run,
  result recorded in the build report.

## Step 3 — Navigation

The graph works as a way to move through the code.

- **S3.1** Clicking a block opens its definition in the editor at the
  right file and line. Check: click the `sortItems` block, confirm
  the editor shows `src/items.ts` at the function definition.
- **S3.2** Selecting a block shows its callers and its callees, so a
  reader can walk the chain in both directions. For `exportReport`,
  callers include `handleCreateReport` and `handleExport`; callees
  include `sortItems` and `writeExportFile`. Check: select the block
  in the test graph, read both lists.
- **S3.3** A search or filter finds a block by name and centres it.
  Check: search `sortItems` with the test graph open.
- **S3.4** Editing and saving a file updates the graph for that file
  without reopening the panel. Check: rename a helper in the test material,
  save, watch the graph.
- **S3.5** Navigation keeps working when the panel is not the active
  editor: clicking a block still opens the definition in a normal
  editor group. Check: click a block while a text editor has focus.

## Step 4 — Edition and Debug modes

The panel has two modes. Edition mode is for reading and editing code
with the graph beside it. Debug mode is for watching values and errors
while code runs.

- **S4.1** The panel shows which mode is active, and switching modes is
  one click. Check: switch both ways, read the mode label.
- **S4.2** In Edition mode, blocks show their name, file, typed inputs,
  and plain-language description when one exists. A block with no
  description says so instead of showing invented text. Check: read the
  `exportReport` block card in the test graph.
- **S4.3** In Debug mode, block cards show run-time state: last inputs,
  last output, and error state, once the code has run. Before any run,
  the card says the block has not run yet. Check: open Debug mode on
  the test material before and after a probe or live run (steps 5 and 6).
- **S4.4** An error in a block is visible on the block and on the
  matching editor line. Check: probe `exportReport` with an empty
  `reportId` (step 5) or trigger the same error live (step 6), look
  at both places.
- **S4.5** Switching modes keeps the current selection and view
  position. Check: select `sortItems`, switch modes, confirm the
  same block stays selected and in view.

## Step 5 — Typed probe, sandboxed

A probe runs one chain with typed mock inputs and shows the value at
each block, so a reader can test behaviour without running the whole
app.

- **S5.1** Selecting an entry point such as `exportReport` shows a
  probe form built from its typed inputs: a text field for
  `reportId`, a list editor for `items: Item[]`, a choice among
  `'csv' | 'json' | 'text'` for `format`, and a switch for
  `includeNames`. Check: open the probe form for `exportReport`.
- **S5.2** Values that break the declared types are refused before the
  run, with a message naming the field. Check: try to run with an
  empty `items` list field left malformed, or a `format` value
  outside the union if the form allows typing one.
- **S5.3** A probe run shows the value entering and leaving each block
  in the chain. Probing `exportReport` with items whose priority order
  and score order differ (the delta/epsilon/zeta set in
  `src/report.test.ts`) shows `sortItems` returning priority order,
  which makes the known known test bug visible in the values. Check: run
  that probe, read the per-block values.
- **S5.4** The probe runs in a sandbox with stated limits: the panel
  shows the limits before the run (time limit, no network, file access
  rule), and the run respects them. A probe of `exportReport` reaches
  `writeExportFile`; the panel states what happens to that file write
  (blocked, redirected, or allowed in a stated folder) before the user
  runs it. Check: read the limits text, run the probe, confirm the
  stated behaviour on disk.
- **S5.5** A probe that throws shows the error on the block that threw,
  with the error message. Check: probe `exportReport` with an empty
  `reportId`, expect the "reportId must not be empty" error on the
  `exportReport` block.
- **S5.6** A probe that runs past its time limit is stopped, and the
  panel says it was stopped for time. Check: probe a test function
  that loops, with a short limit set.
- **S5.7** Probe overhead stays inside the performance goal in
  `docs/BUILD_REPORT.md`. Check: timed comparison recorded there.

## Step 6 — Live lighting

While the user's app runs, blocks light up as they execute.

- **S6.1** With live mode on and the test material running (for example
  `node scripts/demo.ts` under the live hook, or the route handler
  called through a small server), the blocks in the chain light up in
  call order: `exportReport`, then `sortItems`, `formatReport`,
  and `writeExportFile`. Check: run it, watch the panel.
- **S6.2** A block that throws during a live run shows its error state
  in Debug mode, with the message. Check: call `handleCreateReport`
  with an empty `reportId` while live mode is on.
- **S6.3** Live mode states its limits before it starts: what it hooks,
  what it records (block entry, exit, values, errors), and what it
  leaves alone. Check: read the text shown when live mode starts.
- **S6.4** Turning live mode off stops the lighting and leaves the app
  running. Check: turn it off mid-run, confirm the app keeps working
  and the panel stops updating.
- **S6.5** Live lighting keeps up without visibly slowing the app on
  the test material. Check: run the inline demo with live mode on and off,
  compare wall time, record both in the build report.

## Step 7 — Performance readout

Each block shows measured performance, next to goals the user sets.

- **S7.1** After a probe or live run, each block that ran shows call
  count and self time (time in the block itself, leaving out time in
  blocks it called). Blocks that did not run say so. Check: probe
  `exportReport`, read the numbers on `sortItems` and
  `writeExportFile`.
- **S7.2** The user can set a time goal for a block, and the readout
  shows pass or miss against that goal. Check: set a goal on
  `sortItems`, run a probe, read the result.
- **S7.3** Numbers carry their source: measured in a probe, measured
  live, or not checked yet. A block with no measurement shows
  "not checked yet", never a zero presented as a measurement. Check:
  read the readout before any run.
- **S7.4** The project's own performance goals (indexing time, webview
  first render, probe overhead) are measured and recorded in
  `docs/BUILD_REPORT.md`. Check: read the performance table there;
  every filled cell names how it was measured.
