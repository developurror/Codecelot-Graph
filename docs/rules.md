# Rules — what we must not break

Each rule states what must hold, why, and how it is checked. A check is
automated where a script or test can decide it; otherwise the check is
manual and the result is recorded in `docs/BUILD_REPORT.md` with an
honest label (verified, inferred, not checked yet). A rule with no
recorded check counts as not checked yet.

## R1 — Stable VS Code APIs only

The extension uses only stable VS Code APIs, so it runs in VS Code and
in forks that track the stable API. Proposed APIs stay out: no
`enabledApiProposals` entry in the extension `package.json`, and no
imports from proposed-API type packages.

- **Check (automated):** a script or test reads the extension
  `package.json` and fails if `enabledApiProposals` is present; a
  search over the extension source fails on proposed-API imports.
- **Check (manual):** when a new VS Code API is adopted, confirm it is
  stable in the VS Code release notes for the minimum version the
  extension declares in `engines.vscode`.

## R2 — No network from the webview

The webview panel makes no network requests. All data reaches the panel
through messages from the extension host. The webview content security
policy sets `connect-src 'none'`, and webview code contains no `fetch`,
`XMLHttpRequest`, or `WebSocket` use.

- **Check (automated):** a search over the webview source fails on
  `fetch(`, `XMLHttpRequest`, and `WebSocket`; a test or script
  confirms the generated HTML carries `connect-src 'none'` in its
  content security policy.
- **Check (manual):** with the panel open, the VS Code webview
  developer tools network tab stays empty while the graph loads and
  updates.

## R3 — Honest labels

Anything the tool is unsure about says so, in the UI and in our own
reports:

- A wire the indexer proved from source is **resolved**. A wire based
  on a name match or a dynamic call is **guessed**. A call target the
  indexer cannot find is **unresolved**.
- A result we checked by running it is **verified**. A result reasoned
  from code or partial evidence is **inferred**. Anything else is
  **not checked yet**, and not checked never counts as a pass.
- A block with no description, no run, or no measurement says so. The
  tool invents no description, value, or number to fill the space.

- **Check (automated):** indexer unit tests cover a resolved call, a
  guessed call, and an unresolved call, and assert the label on each.
- **Check (manual):** before a step is called done, read its section
  in `docs/BUILD_REPORT.md` and confirm every result cell carries a
  label and, for verified cells, the evidence (command, test, or
  screenshot).

## R4 — Never push to main

Work lands on `develop` or a branch off it. `main` changes only when
Semy merges `develop` into `main` after his own review. No agent
pushes to `main`, force-pushes any branch, or merges its own work into
`main`.

- **Check (automated):** branch protection on `main` in the GitHub
  repository settings, once configured; before each push, the pushing
  agent runs `git branch --show-current` and confirms the branch name
  is not `main`.
- **Check (manual):** Semy reviews the `develop` to `main` merge
  himself. The build report records which branch each step landed on.

## R5 — Probe and live execution limits are stated

Before a probe runs or live mode starts, the panel states the limits
in plain words: the time limit, whether network access is allowed,
what happens to file writes and other side effects, and what data gets
recorded. The run then respects the stated limits. A limit the user
cannot see does not count as a limit we kept.

- **Check (automated):** tests run a probe that loops past its time
  limit and assert it is stopped; a probe that tries a network call or
  a file write outside the allowed area is blocked or redirected as
  stated, and the test asserts that outcome.
- **Check (manual):** read the limits text in the panel for the
  fixture probe of `exportPalette` (which reaches the `writeExportFile`
  side effect) and confirm the text names what happens to that write
  before the run starts.

## R6 — No hardcoded user limits

Limits that belong to the user are settings with defaults, never fixed
numbers buried in code. This covers probe time limits, how many blocks
or wires the graph draws before it groups or trims, history length for
live runs, and performance goals. A default may exist; the user can
change it, and the panel shows the current value where it matters.

- **Check (automated):** a search over the extension source for limit
  numbers outside the settings defaults file, reviewed at each step;
  settings declared in `package.json` under `contributes.configuration`
  match the limits the code reads.
- **Check (manual):** change a limit in settings (for example the
  probe time limit), rerun the matching check, and confirm the new
  value takes effect without a code change.

## R7 — Sandbox boundary for code that runs

Code the tool runs on the user's behalf — probes, and any agent that
edits or runs commands — stays inside its sandbox. The graph and the
editor need no container; a probe runs with the limits from R5, and an
agent that edits or runs commands stays in a container sandbox, with
access confined to the project folder.

- **Check (automated):** the probe tests under R5 cover the probe
  side. For agent runs, a test or script confirms the sandbox mount
  covers the project folder only.
- **Check (manual):** before the first agent run against a real
  project, read the sandbox configuration and confirm the mount list
  by eye.

## R8 — No telemetry, no data leaves the machine

The extension sends no telemetry and uploads no code, graph data, or
probe values. The only network use is what the user sets up themselves
(for example an agent provider they configure), and that use is
visible in settings.

- **Check (automated):** the R2 webview checks, plus a search over the
  extension host source for network calls (`fetch`, `http`, `https`,
  `net`) outside code paths the user configured.
- **Check (manual):** read the extension `package.json` for telemetry
  declarations and confirm there are none.
