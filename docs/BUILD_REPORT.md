# Build report

One section per build step. Each section records how the step did
against the specs in `docs/specs.md`, the rules in `docs/rules.md`, and
the performance goals below.

## How to fill this in

- **Verified** — checked by running it. The evidence cell names the
  command, test, or screenshot that proves it.
- **Inferred** — reasoned from code or partial evidence. The evidence
  cell says what the reasoning rests on.
- **Not checked yet** — no check has run. This never counts as a pass.

Fill a row only with evidence in hand. Leave the rest as
"not checked yet" until the check actually runs. Record the branch
each step landed on; `main` changes only through Semy's own merge
(rule R4).

## Fixture status

Fixture: `fixtures/palette-app/` (no dependencies, erasable types only,
runs under Node type stripping).

| Check | Result | Evidence |
| --- | --- | --- |
| Demo script imports `exportPalette` and prints a CSS export | verified | `node scripts/demo.ts` from the fixture folder printed the export and wrote `exports/demo.css`, exit code 0 (Node v24.22.1) |
| Specs in `src/palette.test.ts` | verified | `node --test src/palette.test.ts`: 4 pass, 1 fail. The failing spec is `sortColours orders lightest first`, which fails on purpose while the known hue-order bug is present |
| `src/PaletteCard.tsx` runs | not checked yet | Indexing material only; running it needs a React setup the fixture leaves out |

## Performance goals

Goals are targets to measure against, set before measuring. Result
cells stay "not checked yet" until a timed run fills them, and a
filled cell names the machine and method used.

| Measure | Goal | How it is measured | Result | Label |
| --- | --- | --- | --- | --- |
| Index the fixture project | under 200 ms | Time from index start to finished block/wire list for `fixtures/palette-app/`, cold run, median of 5 | not checked yet | not checked yet |
| Webview first render | under 500 ms | Time from panel open command to first painted frame of the graph (or empty state), median of 5 | not checked yet | not checked yet |
| Probe overhead | under 50 ms added | Wall time of a probe run of `exportPalette` on the fixture, minus wall time of the same call run directly under Node, median of 5 | not checked yet | not checked yet |
| Live lighting overhead | under 10% added wall time | `node scripts/demo.ts` wall time with live mode on, compared with live mode off, median of 5 each | not checked yet | not checked yet |

## Step 1 — Shell

Branch: not checked yet

| Spec | Result | Evidence |
| --- | --- | --- |
| S1.1 Extension activates with no error | not checked yet | |
| S1.2 Command opens the graph panel | not checked yet | |
| S1.3 Panel closes, reopens, moves between groups | not checked yet | |
| S1.4 Panel follows theme, uses Codicons | not checked yet | |
| S1.5 No proposed VS Code APIs | not checked yet | |

## Step 2 — Index JS/TS

Branch: not checked yet

| Spec | Result | Evidence |
| --- | --- | --- |
| S2.1 Fixture blocks found | not checked yet | |
| S2.2 Fixture wires match the calls | not checked yet | |
| S2.3 Entry points and external callers labelled | not checked yet | |
| S2.4 File, line range, and typed inputs per block | not checked yet | |
| S2.5 Resolved / guessed / unresolved labels honest | not checked yet | |
| S2.6 Ignored files stay out of the index | not checked yet | |
| S2.7 Syntax error in one file does not stop indexing | not checked yet | |
| S2.8 Fixture indexing inside the 200 ms goal | not checked yet | |

## Step 3 — Navigation

Branch: not checked yet

| Spec | Result | Evidence |
| --- | --- | --- |
| S3.1 Click a block opens its definition | not checked yet | |
| S3.2 Callers and callees shown for a block | not checked yet | |
| S3.3 Search finds and centres a block | not checked yet | |
| S3.4 Save updates the graph | not checked yet | |
| S3.5 Navigation works while panel is not active | not checked yet | |

## Step 4 — Edition and Debug modes

Branch: not checked yet

| Spec | Result | Evidence |
| --- | --- | --- |
| S4.1 Active mode shown, one-click switch | not checked yet | |
| S4.2 Edition cards: name, file, inputs, description | not checked yet | |
| S4.3 Debug cards: last inputs, output, error state | not checked yet | |
| S4.4 Error visible on block and editor line | not checked yet | |
| S4.5 Mode switch keeps selection and view | not checked yet | |

## Step 5 — Typed probe, sandboxed

Branch: not checked yet

| Spec | Result | Evidence |
| --- | --- | --- |
| S5.1 Probe form built from typed inputs | not checked yet | |
| S5.2 Type-breaking values refused before the run | not checked yet | |
| S5.3 Per-block values shown; fixture bug visible | not checked yet | |
| S5.4 Sandbox limits stated and respected | not checked yet | |
| S5.5 Throwing probe shows error on the block | not checked yet | |
| S5.6 Probe past its time limit is stopped | not checked yet | |
| S5.7 Probe overhead inside the goal | not checked yet | |

## Step 6 — Live lighting

Branch: not checked yet

| Spec | Result | Evidence |
| --- | --- | --- |
| S6.1 Blocks light up in call order | not checked yet | |
| S6.2 Live error shows on the block | not checked yet | |
| S6.3 Live limits stated before start | not checked yet | |
| S6.4 Turning live mode off leaves the app running | not checked yet | |
| S6.5 No visible slowdown on the fixture | not checked yet | |

## Step 7 — Performance readout

Branch: not checked yet

| Spec | Result | Evidence |
| --- | --- | --- |
| S7.1 Call count and self time per block | not checked yet | |
| S7.2 User-set goal with pass or miss | not checked yet | |
| S7.3 Numbers carry their source | not checked yet | |
| S7.4 Project performance goals measured and recorded | not checked yet | |

## Rules check

Checked at each step; a rule counts as checked only with evidence
recorded here or in the step section above.

| Rule | How it is checked | Result | Evidence |
| --- | --- | --- | --- |
| R1 Stable VS Code APIs only | Automated: `enabledApiProposals` absent, no proposed-API imports. Manual: new APIs confirmed stable | not checked yet | |
| R2 No network from the webview | Automated: source search, CSP `connect-src 'none'`. Manual: webview network tab stays empty | not checked yet | |
| R3 Honest labels | Automated: indexer label tests. Manual: build report rows carry labels and evidence | not checked yet | |
| R4 Never push to main | Automated: branch protection, branch name confirmed before push. Manual: Semy merges `develop` to `main` | not checked yet | |
| R5 Probe/live limits stated | Automated: time-limit and sandbox tests. Manual: limits text read in panel | not checked yet | |
| R6 No hardcoded user limits | Automated: limit search, settings match code. Manual: change a setting, confirm effect | not checked yet | |
| R7 Sandbox boundary | Automated: probe tests, sandbox mount check. Manual: mount list read by eye | not checked yet | |
| R8 No telemetry, no data leaves | Automated: network-call search. Manual: `package.json` read for telemetry | not checked yet | |

## v1 run, 2027-01-01 (branch develop)

Evidence from the build machine (Node v24.22.1). VS Code GUI behaviour is
not checked yet; that is Semy's live test.

- Step 1 shell: verified compile and package. `npm run build` builds host
  and webview; `npm run package` produced codecelot-graph-0.1.0.vsix
  (15 files, 149.87 KB). Panel open/theme in real VS Code: not checked yet.
- Step 2 index: verified on fixture. 6 files, 8 nodes, 7 wires; entry
  points PaletteCard, handleCreatePalette, User action external caller;
  resolved/guessed labels present. Unit tests 3/3 pass
  (`npm test` in packages/graph).
- Step 3 navigation: inferred from code (reveal, cursor highlight, search
  in webview). Real editor behaviour: not checked yet.
- Step 4 modes: inferred from webview build; Debug error decoration wired
  in host. Visual check: not checked yet.
- Step 5 probe: verified on fixture. exportPalette probe returned the CSS
  export, per-node values recorded, node:fs/node:path stubbed and named.
  The hue-order bug is visible in sortColours output order.
- Step 6 live: verified on fixture demo under Node inspector. Lit in call
  order: exportPalette, sortColours, formatPalette, writeExportFile.
  Limits: Node only, breakpoint pause per hit, browser apps not attached.
- Step 7 performance: verified readout data from probe (call count, self
  ms per node) and budget field in webview. Budget flag visual: inferred.

Performance numbers (median of 5 check runs, this machine):
- Index fixture: 13.8 ms (goal under 200 ms) — verified.
- Probe total: 6.7 ms (goal under 50 ms added) — verified.
- Webview first render: not checked yet (needs VS Code).
- Live overhead percent: not checked yet.

Rules check evidence:
- R1: grep found no enabledApiProposals; engines vscode ^1.85.0 stable APIs.
- R2: grep found no fetch/XMLHttpRequest in src, webview/src, shared/src;
  webview CSP default-src 'none'.
- R4: pushes only to develop; main untouched.
- R5/R7: probe sandbox is a vm context with no process/fs/network;
  non-relative imports stubbed and named in the result.
