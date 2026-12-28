# pi-shiko

Multi-stage patch review inside [pi](https://github.com/badlogic/pi-mono),
ported from the review routines of
[Sashiko](https://github.com/sashiko-dev/sashiko). No sashiko binary is used;
the pipeline, stage prompts, verification protocol, and severity calibration
run entirely on pi models.

## What it does

`/shiko HEAD~3..HEAD` (a prompt template) makes the model call the
`shiko_review` tool, so the review appears in history as a streaming tool
call and esc cancels it natively. It runs Sashiko's local review protocol
against commits in the current repository:

1. **Extract** commits from git without touching the working tree
   (baseline = parent of the first commit).
2. **Parallel analysis stages**, each a fresh headless `pi -p` subprocess with
   read and bash only: goal, implementation, execution_flow, resources,
   concurrency/locking, security, performance, hardware (kernel profile).
   Every stage emits `concerns` / `dismissed_concerns` JSON with cited code.
3. **Verification stage**: a separate fresh run deduplicates concerns and
   classifies each into proven `findings`, code-disproven dismissals, or
   contested inconclusive items. A dismissal must hold across *all* callers;
   one happy-path caller never disproves a race or a missing cleanup.
4. **Post-verification**: one dedicated deep pass per contested item.
5. **Report**: severity-calibrated markdown, findings introduced by the patch
   separated from pre-existing bugs, written to
   `.shiko-review/<stamp>/SHIKO-REVIEW.md` in the repo (git-excluded).

## Options

| Option | Effect |
|---|---|
| `range` | commit or range, default `HEAD` |
| `profile` | `generic` (default) or `linux` |
| `cheap` | fold all analysis stages into a single pass (`--cheap` equivalent) |
| `stages` | run a subset of analysis stages |
| `model` | model pattern for stage subprocesses |
| `SHIKO_PARALLEL` | how many stages run at once (default 3) |
| `SHIKO_MAX_CHILDREN` | global cap on live child processes across all runs (default 3) |
| `SHIKO_STAGE_TIMEOUT_MIN` | wall clock per stage child in minutes (default 45) |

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
