# pi-shiko

Multi-stage patch review inside [pi](https://github.com/badlogic/pi-mono),
ported from the review routines of
[Sashiko](https://github.com/sashiko-dev/sashiko). No sashiko binary is used;
the pipeline, stage prompts, verification protocol, and severity calibration
run entirely on pi models.

## What it does

`/shiko HEAD~3..HEAD` (a prompt template) makes the model run the review as
`shiko_review` tool calls: one `analyze` prep, then one `stage` call per
analysis stage issued in a single turn so pi executes them in parallel, then
`verify`, then `report`. Every stage and phase is its own native tool block,
streaming live, click-to-expand for that stage's full thinking and tool
trace, ctrl+o expands all of them at once. The transcript grows, it never
overwrites, so the whole review stays auditable by scrolling back. Esc
cancels the call that is running. It runs
Sashiko's local review protocol against commits in the current repository:

1. **Extract** commits from git without touching the working tree
   (baseline = parent of the first commit).
2. **Analyze prep** (`action=analyze`): extracts the patch and writes every
   stage's prompt files into the run directory. Returns the stage list.
3. **Stage calls** (`action=stage`, one per stage, issued together in a
   single turn): each stage is a fresh headless pi run with read and bash
   only: goal, implementation, execution_flow, resources,
   concurrency/locking, security, performance, hardware (kernel profile).
   When the [slice-of-pi](https://github.com/pastaq/slice-of-pi) plugin is
   loaded, stages are dispatched through its `fleet_subagent` tool. Each stage pins one idle box read from
   `fleet_status`, a box that already holds a live stage is never pinned
   twice, and a finished box takes the next queued stage. At most one local
   child runs at a time so a single-slot llama.cpp server never thrashes,
   and a stage whose worker dies rejoins the queue for another box. Without
   the plugin every stage falls back to a local `pi -p` child. Stage runs are
   compatible with the [context-mode](https://github.com/mksglu/context-mode)
   plugin.
   Each call streams its own live feed, emits `concerns` /
   `dismissed_concerns` JSON with cited code into `OUT-<stage>.txt`, and
   returns a compact concern table to the model.
4. **Verify phase** (`action=verify`): a separate fresh run reads the stage
   outputs from the run directory, deduplicates concerns, and classifies each into
   proven `findings`, code-disproven dismissals, or contested inconclusive
   items, followed by one dedicated deep pass per contested item. A dismissal
   must hold across *all* callers; one happy-path caller never disproves a
   race or a missing cleanup.
5. **Report phase** (`action=report`): severity-calibrated markdown, findings
   introduced by the patch separated from pre-existing bugs, written to
   `.shiko-review/<stamp>/SHIKO-REVIEW.md` in the repo (git-excluded).

## Options

| Option | Effect |
|---|---|
| `action` | pipeline phase: `analyze` (default), `stage`, `verify`, `report`. Run them in that order. |
| `run` | run directory returned by `analyze`, required for `stage`, `verify` and `report` |
| `stage` | stage name to run, from the analyze stage list (`action=stage` only) |
| `range` | commit or range, default `HEAD` |
| `profile` | `generic` (default) or `linux` |
| `cheap` | fold all analysis stages into a single pass (`--cheap` equivalent) |
| `stages` | run a subset of analysis stages |
| `model` | model pattern for stage subprocesses |
| `thinking` | thinking level for every stage child, one of `off minimal low medium high xhigh max` |
| `SHIKO_PARALLEL` | how many deep-verify passes run at once inside `verify` (default 3). Stage calls fan out through pi's own parallel tool execution and the fleet queue. |
| `SHIKO_LOCAL_STAGES` | set to skip fleet dispatch and run every stage as a local child, one at a time. |
| `SHIKO_MAX_CHILDREN` | global cap on live child processes across all runs (default 8) |
| `SHIKO_STAGE_TIMEOUT_MIN` | idle minutes per stage child, a child is killed on silence rather than on elapsed time (default 15) |
| `SHIKO_NE_CHILDREN` | set it and stage children load zero extensions (unattended runs, see below) |
| `SHIKO_THINKING` | thinking level for every stage child, same values as the `thinking` option, the option wins |

An unset level passes no flag and leaves pi's own default in charge. The JSON repair
child always runs at thinking `off`. Each stage block names the level that actually
ran after pi clamps the ask to the model, or says `not available` when this side
cannot confirm it. A slice-of-pi `/lease thinking` cap bounds a fleet stage.

When a child's JSON envelope comes back malformed or cut off, shiko resumes that
child's own session once and asks for a clean re-emit, which prefills almost free
on a warm slot. If no session can be found, the envelope is closed at the cut point
as a last resort and the stage line says the tail is gone.

Stage children inherit the session's extensions. When a permission system is
installed, each child names its parent session through
`PI_SUBAGENT_PARENT_SESSION` at spawn, so a blocked command forwards its
permission ask to this session and your UI answers it. An unattended run has
nobody to answer, so set `SHIKO_NE_CHILDREN=1` there and the children skip
extensions and never ask.

## Languages

The generic profile is language-neutral. Rust gets extra review notes out of
the box (`prompts/profiles/generic/languages/rust.md`, applied when the diff
touches `.rs`). Slots for python, javascript, typescript, cpp, and gdscript
already exist in the extension's `LANGUAGE_OVERLAYS` map; drop an overlay
file named after the map value (for example `javascript.md`, not `js.md`)
next to `rust.md` and it is picked up automatically.

## Install

```bash
pi install npm:pi-shiko      # from the npm registry, tracked by pi list
```

Thereafter `pi update --extensions` reconciles it, `pi list` shows what is
installed, and `pi remove npm:pi-shiko` takes it out again. Run `/reload` or
start a new session on any pi that was already open. For a one-off trial
without installing, run `pi -e ./pi-shiko` from a clone of this repo.

## What is not ported

Sashiko's mailing-list and forge ingestion, database, code-notes corpus,
maintainer-note selection, kernel threat-model loading, `--resume` replay,
response cache, and LKML email report templates are out of scope. The vendored
kernel prompts occasionally reference those context blocks; the stage preamble
tells each run to ignore blocks it was not given and verify with git tools
instead.

## License

Code is MIT. Vendored prompt files keep their upstream MIT license, see
`prompts/LICENSE.review-prompts` (Chris Mason / Sashiko authors). The extracted
stage instructions are derived from Sashiko's Apache-2.0 licensed source, so
`prompts/LICENSE.stage-instructions.apache` ships the full license text with
them.
