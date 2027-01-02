# Overnight audit, 2027-01-01: passes A, B, and C consolidated

What is this? One page that collects the overnight audit rounds
so the state of the extension can be read without opening five
separate reports. Each round reproduced its findings first,
fixed them, and added regression tests. Detail lives in the
per-round documents; this page is the map, the totals, and the
honest list of what is still deferred.

How was it made? Independent audits indexed and probed real
codebases headlessly (Codecelot, JobRadar, the arena shooter,
plus inline synthetic material), fed hostile shapes to the
indexer, probe, mock resolver, diff parser, compose reader, and
live-session state, and reviewed live mode and the host by
reading the code paths. Fixes landed on `develop` only;
`main` changes only through Semy's own merge.

## Rounds and test counts

| Round | Commit | Report | Suite after |
| --- | --- | --- | ---: |
| Audit 1: correctness | `26e48d7` | `AUDIT_2027-01-01.md` | 48 tests (15 new) |
| Audit 2: misuse | `be23477` | `AUDIT2_2027-01-01.md` | 77 tests (29 new) |
| Pass A: security, live, host | `7fcc49c` | this page, `security.test.ts` | (see A2) |
| Pass A2: indexer, stripper, mock | `8fbf6b8` | `AUDIT3_2027-01-01.md` | 195 tests (22 new) |
| Pass B: allocation, routes, compose, sessions | `44ab2ec` | `AUDIT4_2027-01-01.md` | 208 tests (13 new) |
| Pass C: ReDoS, flips, per-instance Wasm | this commit | this page, `audit5.test.ts` | 218 tests (10 new) |

Typecheck, build (host + webview), and `vsce package` pass at
the end of pass C. The packaged `.vsix` is gitignored. VS Code
GUI behaviour is not covered by the suite; that stays Semy's
live test, as in every round.

## What each round found and fixed

### Audit 1: the graph was wrong in measurable ways

38% false wires and 39 duplicate node ids on Codecelot, a probe
entry call with no timeout (a sync loop hung the extension
host), type stripping that corrupted strings and ate ternary
branches, diff context lines counted as changes, arrow
functions that never lit in live mode while neighbours lit
falsely. Fixed with a masking lexer (strings/comments/regexes
blanked with offsets kept), a `vm.Script` probe timeout, body
extraction that skips return annotations properly, method
nodes, generic/aliased/namespace/member/JSX/HTTP wiring,
breakpoint verification against the top call frame, and a diff
parser that reads added/removed lines only. Duplicate ids went
to zero on all four codebases; about 750 false wires left
Codecelot.

### Audit 2: hostile shapes

Microtask loops and fire-and-forget poisoning starved the host
(the probe now runs in a one-shot worker thread with a 384 MB
old-generation limit and a hard deadline), mock templates grew
exponentially on DAG types (now budgeted), `valueText`
serialized whole values before truncating (now sampled), the
indexer had quadratic paths (10k routes + 5k fetch callers:
~21 s to ~0.34 s), BOM/CR-only files and unicode identifiers
were invisible, and Start live silently spawned locally while
the app sat in Docker (now a picker with inspector detection,
compose override, and package-script routes). The JSX probe
transform and class-method probe entry also landed here.

### Pass A: security, live, host

The probe sandbox became a true vm realm: bootstrap installs
only vm-realm globals, the host bridge is deleted after
bootstrap, and every `.constructor` chain ends at the vm
realm's `Function` with no process, require, or fs. Firefox
dev-profile confinement, a CDP foreign-pause guard, secret
redaction for notes/toasts/stderr, flag-injection fixes, and
diff/source-map corrections landed with it
(`security.test.ts`).

### Pass A2: indexer, probe stripper, mock correctness

JSX prose no longer wires false calls, optional chaining and
`async()=>` index, decorated and generic members get the right
owner, export/barrel resolution follows aliases and star
re-exports without placeholder nodes, nested-body calls wire
only from the innermost node, interface function-type props
stop becoming method nodes, and Vue `defineProps` expands named
and imported types. The stripper handles class generics,
nested generic calls, enums with numeric reverse mapping, and
decorators before parameter properties. Mock revival is
recursive (`Date`/`Set`/`Map`/`bigint` inside objects, arrays,
`Record`, named types) and `Promise<T>` parses as `T`. Wire
counts dropped on all three real codebases, mostly removed
double attribution; duplicate ids stayed at zero.

### Pass B: allocation caps, routes, compose, sessions

`ArrayBuffer` transfer/resize/slice and shared-buffer grow
charge the 64 MB allocation budget on both prototypes;
WebAssembly declared memory/table sections are read from the
binary and charged, imported maxima over budget are rejected,
streaming compile is refused, and exported memory/table grow
is capped. `router.route(path).all(mw).get([mw, handler])`
chains register every link, client calls match `:param`
segments, and exact literal routes beat param routes. Compose
parsing accepts any consistent indent, comments, flow
environment, and indentless sequences without `build.args`
overwriting build fields; existing `NODE_OPTIONS` is merged,
never overwritten. `NODE_OPTIONS` flags are tokenized for real
(`--require ./--inspect-hook` is not an inspect flag), an
existing inspect port is respected and becomes the attach
target, and the spawn prechecks the port so a foreign inspector
is never attached. Session races (sync failure then register,
terminal note leaving the child running, stop during browser
start, double start) were fixed in the session manager.
Redaction gained quoted passphrases, token-only userinfo,
`?code=`, bare provider tokens, whole PEM blocks, and more
secret names. Firefox profile confinement became realpath
based. Callback refs (`addEventListener`, member callbacks,
`.bind`, `then(onOk, onError)`) wire, shadowing is scoped
(catch, destructured, block, parameter, for-loop), and
`memo`/`forwardRef` wrapped arrows index under the binding
name.

### Pass C: ReDoS, allocation flips, resurrection invariant

1. **Redaction ReDoS.** A 100k run of `a`, repeated `eyJ`, or a
   long word before `://` took minutes: unbounded quantifiers
   retried at every offset. `redactSecrets` now bounds scanned
   text at 16384 chars (the tail is dropped with an ellipsis,
   never printed unredacted; a credential cut by the bound
   fails closed) and every backtracking-prone run is
   length-bounded (secret-name prefix/suffix, scheme, query
   name, JWT segments, PEM label, flag names). The same 100k
   shapes now take tens of milliseconds; a perf test holds
   each under a second. Timeline values truncate to a 1024-char
   scan prefix before redacting instead of redacting whole and
   truncating after, and at most 64 entries are scanned.
2. **Allocation flips.** Every size is now coerced or read
   exactly once and the original constructor receives
   primitives or a plain snapshot: `ArrayBuffer` length and
   `maxByteLength`, transfer/resize/slice/grow arguments,
   typed-array length getters, array-like and iterable inputs
   (materialized with chunk charging, built by length +
   `set()`), `Buffer.from`/`concat`, and WebAssembly
   Memory/Table/Global/Tag descriptors. Intrinsic size getters
   are captured at bootstrap, so a patched
   `ArrayBuffer.prototype.byteLength` cannot shrink a charge.
   `charge(Infinity)` is over budget, not a pass.
   WebAssembly declared memory is charged **per instance**:
   `new WebAssembly.Instance(module)` and
   `instantiate(module)` each charge the module's reserve
   (remembered in a WeakMap at Module/compile/instantiate),
   module construction only checks one instance could fit,
   `customSections` copies are charged, and a module the
   sandbox did not compile fails closed.
3. **Compose quoted forms and BOM.** Quoted `NODE_OPTIONS` in
   list (`- "NODE_OPTIONS=..."`), map (`"NODE_OPTIONS": "..."`),
   and flow (`{"NODE_OPTIONS": "..."}`, `["NODE_OPTIONS=..."]`)
   forms parse, quoted property keys parse, and a UTF-8 BOM
   before `services:` is no longer read as indentation. The
   override still respects an existing inspect port found in
   any of these forms.
4. **Session resurrection invariant.** After a terminal note, a
   stop, or a generation bump, nothing except `beginStart`
   makes a side running again: late running notes, bare
   registers, and stale-generation registers are refused (and
   the refused session is stopped), notes carry their start
   generation so an old session's terminal note cannot kill a
   newer start, and a previous browser debug session ending
   after a newer one was tracked no longer clears it.
   HEAD and OPTIONS routes index, chain through
   `router.route(...)`, and wire from `fetch` method options
   and `api.head`/`api.options` client calls.
5. **Redaction provider shapes.** GitLab `glpat-`, npm `npm_`,
   Stripe `sk_live_`/`rk_test_` (publishable `pk_live_` stays),
   SendGrid `SG.…`, Google `AIza…` and `ya29.…`, Discord/Slack
   and generic `/webhook/<token>` URLs, `otp`/`pin`/`cvv`
   names with word boundaries (`userPin` and `pin_code` hit,
   `shipping` and `opinion` stay readable), `connect.sid`
   cookies, `--pass`/`--otp` style flags, and `password0`-style
   names with trailing digits.

## Deferred and honest limits

Consolidated from every round; items a later round fixed are
not repeated here.

- **Wasm memory with no maximum** is charged its initial size;
  `memory.grow` inside the module beyond that has no JS hook
  to intercept. A declared maximum is reserved up front,
  JS-side grow of exported memory is capped, and streaming
  compile is refused rather than charged. Repeated compiling
  of the same bytes is not charged for compiled-code space;
  the module bytes themselves already exist in the sandbox.
- **Redaction bound.** Text past 16384 chars is dropped with
  an ellipsis. A provider token cut by the bound can leave a
  prefix shorter than its pattern's minimum; credential shapes
  that span the bound (quoted values, URL userinfo) fail
  closed. Timeline values scan a 1024-char prefix, so a
  credential shape that only completes past that prefix is
  judged on the prefix.
- **Probe allocation model** is cumulative charging against
  64 MB of external memory; heap allocation is bounded by the
  worker's old-generation limit and deadline, not the budget.
  A sparse array-like with a huge length still costs copy time
  inside those limits. An `Array` subclass's custom iterator
  is ignored by typed-array construction (index copy), and
  element getters run during materialization, as they would
  in the constructor.
- **Indexer heuristics stay heuristics.** Callback refs passed
  to arbitrary user functions (`register(handler)`) do not
  wire; only known containers do. `memo(ExistingComponent)`
  creates no alias node. Assignment arrows
  (`api.save = () => {}`) are not nodes. Calls in a nested
  block's parameter defaults wire from neither node. Interface
  method-shorthand props are lost when `defineProps<Props>()`
  expands through collected declarations (the inline form
  keeps them). A unicode generic name with an object type
  argument can still produce a false method. HEAD/OPTIONS
  routes are recognized on the same known receivers as the
  other methods (`app`, `router`, `server`, `fastify`,
  `hono`, `instance`).
- **Stripper.** Runtime `namespace` transformation still does
  not parse after stripping; namespaces need their own
  transform. The JSX transform is a probe aid, not a compiler:
  exotic shapes fall back to verbatim and an honest parse
  error.
- **Mocks.** Constructor mocking guesses arguments from
  declared types; a constructor needing real config fails with
  the construction error named. Probing a factory function is
  the escape hatch.
- **Compose reader is not a YAML parser.** It reads services,
  image, command/entrypoint, build fields, and `NODE_OPTIONS`
  in list, map, flow, and quoted forms at any consistent
  indent. A pass-through `NODE_OPTIONS` entry with no value in
  the file has no readable existing value to merge.
- **Live host halves without a VS Code harness** (browser
  `startDebugging` stop handling, the stale-browser-session
  guard, picker flow) are typechecked and built, and their
  session-manager halves are unit-tested; the GUI behaviour
  itself is Semy's live test.
- **Incremental index refresh** is deferred: saving re-reads
  and re-indexes the workspace (debounced). Whole-index
  correctness is simple; per-file caching must invalidate
  dependents through imports, routes, and type declarations.
  Deferred until index time on a real workspace hurts.
- **Probe worker is one-shot** on purpose: a pooled worker
  would be faster and would reintroduce poisoned-state
  questions that termination answers by construction.
